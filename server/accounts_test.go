package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"golang.org/x/crypto/bcrypt"

	"github.com/Autumn-27/artex/db"
)

// testAdminAccount is the built-in administrator as the server currently sees it.
func testAdminAccount(t *testing.T, s *Server) *account {
	t.Helper()
	store, err := s.accounts()
	if err != nil {
		t.Fatal(err)
	}
	hash, _, err := store.GetSetting(authPassKey)
	if err != nil {
		t.Fatal(err)
	}
	return builtinAccount(hash)
}

func testSessionValid(s *Server, tok string) bool {
	acc, err := s.sessionAccount(context.Background(), tok)
	return err == nil && acc != nil
}

// memoryAccounts is an accountStore without PostgreSQL.
type memoryAccounts struct {
	mu    sync.Mutex
	hash  string
	users map[int64]*db.User
	next  int64
	audit []db.AccountAuditEntry
	err   error
}

func newMemoryAccounts() *memoryAccounts { return &memoryAccounts{users: map[int64]*db.User{}} }

func (m *memoryAccounts) GetSetting(string) (string, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.hash, m.hash != "", m.err
}
func (m *memoryAccounts) ReplaceSetting(_ context.Context, _, old, value string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.hash != old {
		return false, nil
	}
	m.hash = value
	return true, nil
}
func (m *memoryAccounts) ListUsers(context.Context) ([]*db.User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []*db.User{}
	for id := int64(1); id <= m.next; id++ {
		if u := m.users[id]; u != nil {
			c := *u
			out = append(out, &c)
		}
	}
	return out, nil
}
func (m *memoryAccounts) with(id int64, f func(*db.User)) (*db.User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return nil, m.err
	}
	u := m.users[id]
	if u == nil {
		return nil, db.ErrUserNotFound
	}
	f(u)
	c := *u
	return &c, nil
}
func (m *memoryAccounts) UserByID(_ context.Context, id int64) (*db.User, error) {
	return m.with(id, func(*db.User) {})
}
func (m *memoryAccounts) UserByName(_ context.Context, name string) (*db.User, error) {
	users, _ := m.ListUsers(nil) //nolint:staticcheck
	for _, u := range users {
		if strings.EqualFold(u.Username, name) {
			return u, nil
		}
	}
	return nil, db.ErrUserNotFound
}
func (m *memoryAccounts) CreateUser(ctx context.Context, name, role, hash, by string) (*db.User, error) {
	if _, err := m.UserByName(ctx, name); err == nil {
		return nil, db.ErrUserExists
	}
	m.mu.Lock()
	m.next++
	id := m.next
	m.users[id] = &db.User{ID: id, Username: name, Role: role, PasswordHash: hash, MustChangePassword: true, SessionVersion: 1, CreatedBy: by}
	m.mu.Unlock()
	return m.UserByID(ctx, id)
}
func (m *memoryAccounts) UpdateUserAccess(_ context.Context, id int64, role *string, disabled *bool) (*db.User, error) {
	return m.with(id, func(u *db.User) {
		if role != nil {
			u.Role = *role
		}
		if disabled != nil {
			u.Disabled = *disabled
		}
		u.SessionVersion++
	})
}
func (m *memoryAccounts) ResetUserPassword(_ context.Context, id int64, hash string) (*db.User, error) {
	return m.with(id, func(u *db.User) { u.PasswordHash, u.MustChangePassword = hash, true; u.SessionVersion++ })
}
func (m *memoryAccounts) ChangeUserPassword(_ context.Context, id int64, _, hash string) (*db.User, error) {
	return m.with(id, func(u *db.User) { u.PasswordHash, u.MustChangePassword = hash, false; u.SessionVersion++ })
}
func (m *memoryAccounts) TouchUserLogin(context.Context, int64) error { return nil }
func (m *memoryAccounts) DeleteUser(_ context.Context, id int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.users[id] == nil {
		return db.ErrUserNotFound
	}
	delete(m.users, id)
	return nil
}
func (m *memoryAccounts) InsertAccountAudit(_ context.Context, e db.AccountAuditEntry) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.audit = append(m.audit, e)
	return nil
}
func (m *memoryAccounts) ListAccountAudit(context.Context, string, int64, int) ([]db.AccountAuditEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]db.AccountAuditEntry{}, m.audit...), nil
}

func fastHash(t *testing.T, pw string) string {
	t.Helper()
	h, err := bcrypt.GenerateFromPassword([]byte(pw), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	return string(h)
}

// accountsFixture returns a server with ARTEX (password admin-password) and one
// ready-to-use account per role.
func accountsFixture(t *testing.T, store accountStore) (s *Server, admin, viewer *db.User) {
	t.Helper()
	s = &Server{jwtKey: []byte("test-only-signing-key-32-characters"), accountsOverride: store}
	if err := s.basicAuth.load(&basicAuthMemoryStore{}); err != nil {
		t.Fatal(err)
	}
	mk := func(name, role string) *db.User {
		u, err := store.CreateUser(context.Background(), name, role, fastHash(t, "temporary-1"), "ARTEX")
		if err != nil {
			t.Fatal(err)
		}
		u, err = store.ChangeUserPassword(context.Background(), u.ID, u.PasswordHash, fastHash(t, name+"-password"))
		if err != nil {
			t.Fatal(err)
		}
		return u
	}
	return s, mk("boss", db.RoleAdmin), mk("reader", db.RoleViewer)
}

func apiCall(s *Server, method, path, tok, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if tok != "" {
		r.Header.Set("Authorization", "Bearer "+tok)
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}

func mustSession(t *testing.T, s *Server, a *account) string {
	t.Helper()
	tok, err := s.signSession(a)
	if err != nil {
		t.Fatal(err)
	}
	return tok
}

func errCode(w *httptest.ResponseRecorder) string {
	var p struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &p)
	return p.Code
}

// adminOnlyReads lists every GET route a viewer is refused. A new GET route has
// to be added here or to viewerRoutes, so nobody forgets to decide.
var adminOnlyReads = strings.Fields(`
/api/account-audit /api/agents /api/agents/{key} /api/agents/{key}/prompts /api/agents/{key}/triggers
/api/agents/{key}/variables /api/agents/{key}/visibility /api/asset-intercept/rules
/api/assets/{id}/intelligence /api/assets/{id}/intelligence/{intelID} /api/assets/{id}/intelligence/{intelID}/traffic/{trafficID}
/api/audit /api/chat/mentions /api/commands /api/commands/stats /api/conversations /api/conversations/{id}/messages
/api/conversations/{id}/messages/{seq} /api/exploration/finding-case-review /api/exploration/finding-case-suggestions
/api/intercept/history /api/intercept/history/{id} /api/intercept/history/{id}/execution /api/intercept/judge
/api/intercept/judge/usage /api/intercept/pending /api/intercept/pending/summary /api/intercept/pending/{id}
/api/intercept/rules /api/intercept/task/{taskID} /api/intercept/tool-config /api/llm /api/llm/pool /api/llm/profiles
/api/llm/records /api/llm/records/by-model /api/llm/records/tasks /api/llm/records/{id} /api/llm/retry-policy
/api/logs /api/logs/history /api/logs/stream /api/mcp /api/mcp-server/audit /api/mcp-server/settings
/api/mcp-server/tokens /api/mcp/{id}/tools /api/notify/channels /api/notify/deliveries /api/notify/meta
/api/proxy/blacklist /api/proxy/routes /api/proxy/routes/{scope}/{owner_id} /api/sandbox/containers/{scope}/{id}
/api/sandbox/status /api/schedules /api/schedules/{id} /api/settings /api/settings/basic-auth /api/settings/proxy-pool
/api/side-questions/{requestID}/events /api/skills /api/skills/missing /api/skills/{name}/files
/api/skills/{name}/files/{file...} /api/skills/{name}/usage /api/sync/scopesentry/projects /api/sync/scopesentry/status
/api/sync/scopesentry/tasks /api/system/backup/export /api/system/backup/status /api/system/metrics /api/task-templates
/api/tasks/{id}/chat/status /api/tasks/{id}/files /api/tasks/{id}/files/all /api/tasks/{id}/files/archive
/api/tasks/{id}/files/download /api/tasks/{id}/files/preview /api/tasks/{id}/files/read /api/tasks/{id}/intelligence
/api/tasks/{id}/intelligence/{intelID} /api/tasks/{id}/intelligence/{intelID}/traffic/{trafficID}
/api/tasks/{id}/intercept-rules /api/tasks/{id}/llm/resolution /api/tasks/{id}/sandbox /api/tools /api/traffic
/api/traffic/blob /api/traffic/dns /api/traffic/exchange /api/traffic/flows /api/traffic/flows/{id} /api/traffic/hosts
/api/update/check /api/update/settings /api/update/stream /api/users /api/visibility/skill/{name}
/api/visibility/{kind}/{id} /api/workspace/download /api/workspace/list /api/workspace/preview /api/workspace/read
/api/exploration/findings/{id}/traffic /api/exploration/findings/{id}/traffic/{binding_id} /api/exploration/findings/{id}/traffic/{binding_id}/body
`)

var publicRoutes = map[string]bool{
	"GET /api/auth/status": true, "POST /api/auth/init": true, "POST /api/auth/login": true,
	"GET /api/health": true, "GET /api/basic-auth/check": true,
	"GET /api/internal/gateway/policy": true, "POST /api/internal/gateway/events": true,
}

// registeredRoutes reads the route table from the source: ServeMux cannot list
// its patterns.
func registeredRoutes(t *testing.T) []string {
	t.Helper()
	files, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	literal := regexp.MustCompile(`mux\.HandleFunc\("([A-Z]+ /api/[^"]+)"`)
	findingBase := regexp.MustCompile(`mux\.HandleFunc\("([A-Z]+) "\+base(?:\+"([^"]*)")?`)
	var out []string
	for _, f := range files {
		if !strings.HasSuffix(f.Name(), ".go") || strings.HasSuffix(f.Name(), "_test.go") {
			continue
		}
		src, err := os.ReadFile(f.Name())
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range literal.FindAllStringSubmatch(string(src), -1) {
			out = append(out, m[1])
		}
		for _, m := range findingBase.FindAllStringSubmatch(string(src), -1) {
			out = append(out, m[1]+" /api/exploration/findings/{id}/traffic"+m[2])
		}
	}
	if len(out) < 340 {
		t.Fatalf("only %d routes found; the pattern above no longer matches the route table", len(out))
	}
	for _, p := range []string{"/api/conversations/{id}", "/api/tasks/{id}/chat", "/api/tasks/{id}/intents/{iid}", "/api/intercept/history/{id}"} { // side_questions.go registers these in a loop
		out = append(out, "GET "+p+"/side-questions", "POST "+p+"/side-questions", "DELETE "+p+"/side-questions")
	}
	return out
}

var pathVar = regexp.MustCompile(`\{[^}]+\}`)

func TestEveryRouteEnforcesTheRole(t *testing.T) {
	s, _, viewer := accountsFixture(t, newMemoryAccounts())
	tok := mustSession(t, s, userAccount(viewer))
	adminOnly := map[string]bool{}
	for _, p := range adminOnlyReads {
		adminOnly["GET "+p] = true
	}
	h := s.Handler()
	seen := map[string]bool{}
	for _, route := range registeredRoutes(t) {
		seen[route] = true
		method, path, _ := strings.Cut(route, " ")
		if publicRoutes[route] {
			continue
		}
		call := func(tok string) *httptest.ResponseRecorder {
			r := httptest.NewRequest(method, pathVar.ReplaceAllString(path, "1"), strings.NewReader("{}"))
			if tok != "" {
				r.Header.Set("Authorization", "Bearer "+tok)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			return w
		}
		if w := call(""); w.Code != 401 {
			t.Errorf("%s without a session: %d, want 401", route, w.Code)
		}
		if viewerRoutes[route] {
			if method != "GET" && route != "POST /api/auth/change-password" {
				t.Errorf("%s: a viewer must not get a write route", route)
			}
			continue // reaching the handler needs a database; see TestViewerResponsesPG
		}
		if method == "GET" && !adminOnly[route] && !strings.Contains(path, "side-questions") {
			t.Errorf("%s is new: add it to viewerRoutes or to adminOnlyReads", route)
		}
		if w := call(tok); w.Code != 403 || errCode(w) != "permission_denied" {
			t.Errorf("%s as viewer: %d %s, want 403", route, w.Code, errCode(w))
		}
	}
	for route := range viewerRoutes {
		if !seen[route] {
			t.Errorf("viewerRoutes has %s, which is not registered", route)
		}
	}
	// Paths no route matches, odd spellings and other methods must not slip through.
	for _, c := range [][2]string{{"GET", "/api/nope"}, {"GET", "//api/settings"}, {"GET", "/api/../api/settings"}, {"GET", "/api/tasks/1/../../settings"},
		{"HEAD", "/api/settings"}, {"PUT", "/api/tasks"}, {"GET", "/api/settings/"}} {
		w := apiCall(s, c[0], c[1], tok, "")
		if w.Code == 200 {
			t.Errorf("%s %s as viewer: 200", c[0], c[1])
		}
	}
}

func TestLoginRolesAndMustChange(t *testing.T) {
	store := newMemoryAccounts()
	store.hash = fastHash(t, "admin-password")
	s, _, _ := accountsFixture(t, store)
	login := func(user, pw string) (*httptest.ResponseRecorder, string) {
		w := apiCall(s, "POST", "/api/auth/login", "", `{"username":"`+user+`","password":"`+pw+`"}`)
		var out struct {
			Token string `json:"token"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return w, out.Token
	}
	w, admin := login("ARTEX", "admin-password")
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if w := apiCall(s, "POST", "/api/users", admin, `{"username":"new.user","role":"viewer","password":"first-password"}`); w.Code != 201 || strings.Contains(w.Body.String(), "$2a$") {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	for body, want := range map[string]string{
		`{"username":"NEW.user","role":"viewer","password":"first-password"}`: "username_taken",
		`{"username":"artex","role":"admin","password":"first-password"}`:     "username_taken",
		`{"username":"a b","role":"viewer","password":"first-password"}`:      "username_invalid",
		`{"username":"okname","role":"root","password":"first-password"}`:     "role_invalid",
		`{"username":"okname","role":"viewer","password":"short"}`:            "password_too_short",
	} {
		if w := apiCall(s, "POST", "/api/users", admin, body); errCode(w) != want {
			t.Errorf("%s: %d %s, want %s", body, w.Code, errCode(w), want)
		}
	}

	_, first := login("New.User", "first-password")
	if w := apiCall(s, "GET", "/api/version", first, ""); w.Code != 403 || errCode(w) != "password_change_required" {
		t.Fatalf("before the change: %d %s", w.Code, w.Body.String())
	}
	if w := apiCall(s, "POST", "/api/auth/change-password", first, `{"old_password":"first-password","new_password":"first-password"}`); errCode(w) != "password_unchanged" {
		t.Fatalf("same password: %s", w.Body.String())
	}
	w = apiCall(s, "POST", "/api/auth/change-password", first, `{"old_password":"first-password","new_password":"second-password"}`)
	var changed struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &changed)
	if w.Code != 200 || !testSessionValid(s, changed.Token) || testSessionValid(s, first) {
		t.Fatalf("change: %d %s", w.Code, w.Body.String())
	}
	if w := apiCall(s, "GET", "/api/version", changed.Token, ""); w.Code != 200 {
		t.Fatalf("after the change: %d", w.Code)
	}
	if w := apiCall(s, "GET", "/api/auth/me", changed.Token, ""); !strings.Contains(w.Body.String(), `"role":"viewer"`) {
		t.Fatal(w.Body.String())
	}
	if w, _ := login("new.user", "first-password"); w.Code != 401 {
		t.Fatalf("old password still works: %d", w.Code)
	}
	if w, _ := login("nobody", "first-password"); w.Code != 401 || errCode(w) != "invalid_credentials" {
		t.Fatalf("unknown user: %d %s", w.Code, errCode(w))
	}
}

func TestAccountChangesEndSessions(t *testing.T) {
	ctx := context.Background()
	store := newMemoryAccounts()
	store.hash = fastHash(t, "admin-password")
	s, _, viewer := accountsFixture(t, store)
	admin := mustSession(t, s, testAdminAccount(t, s))
	fresh := func() string {
		u, err := store.UserByID(ctx, viewer.ID)
		if err != nil {
			t.Fatal(err)
		}
		return mustSession(t, s, userAccount(u))
	}
	id := "/api/users/2"
	for _, c := range []struct{ name, method, path, body string }{
		{"role", "PATCH", id, `{"role":"admin"}`},
		{"disable", "PATCH", id, `{"disabled":true}`},
		{"enable", "PATCH", id, `{"disabled":false}`},
		{"reset", "POST", id + "/password", `{"password":"another-password"}`},
		{"delete", "DELETE", id, ""},
	} {
		tok := fresh()
		if w := apiCall(s, c.method, c.path, admin, c.body); w.Code >= 300 {
			t.Fatalf("%s: %d %s", c.name, w.Code, w.Body.String())
		}
		if testSessionValid(s, tok) {
			t.Errorf("session survived %s", c.name)
		}
	}
	// reset-password.sh writes the hash directly; that must end ARTEX's sessions too.
	store.hash = fastHash(t, "script-password")
	if testSessionValid(s, admin) {
		t.Error("ARTEX session survived a password reset by script")
	}
}

func TestAccountGuards(t *testing.T) {
	store := newMemoryAccounts()
	s, boss, viewer := accountsFixture(t, store)
	tok := mustSession(t, s, userAccount(boss))
	for _, c := range [][3]string{{"PATCH", "/api/users/1", `{"role":"viewer"}`}, {"DELETE", "/api/users/1", ""}, {"POST", "/api/users/1/password", `{"password":"another-password"}`}} {
		if w := apiCall(s, c[0], c[1], tok, c[2]); errCode(w) != "self_change_forbidden" {
			t.Errorf("%s %s on self: %d %s", c[0], c[1], w.Code, w.Body.String())
		}
	}
	if w := apiCall(s, "DELETE", "/api/users/0", tok, ""); w.Code != 404 { // the built-in account
		t.Errorf("delete builtin: %d", w.Code)
	}

	// Tokens of the previous version are signed with jwt.key itself: neither
	// version may accept the other's (a viewer must not become admin on rollback).
	old, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.RegisteredClaims{Subject: "ARTEX", ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour))}).SignedString(s.jwtKey)
	if testSessionValid(s, old) {
		t.Error("a pre-upgrade token was accepted")
	}
	viewerTok := mustSession(t, s, userAccount(viewer))
	if _, err := jwt.Parse(viewerTok, func(*jwt.Token) (any, error) { return s.jwtKey, nil }); err == nil {
		t.Error("the previous version would accept a viewer session as admin")
	}
	// Forged role or id: the stamp has to match.
	forged := userAccount(viewer)
	forged.Role = db.RoleAdmin
	if testSessionValid(s, mustSession(t, s, forged)) {
		t.Error("session with a different role accepted")
	}

	store.err = errors.New("db down")
	if w := apiCall(s, "GET", "/api/version", viewerTok, ""); w.Code != 503 {
		t.Errorf("store failure: %d, want 503 (401 would log the user out)", w.Code)
	}
}

func TestLoginThrottle(t *testing.T) {
	store := newMemoryAccounts()
	store.hash = fastHash(t, "admin-password")
	s, _, _ := accountsFixture(t, store)
	body := func(u, p string) string { return `{"username":"` + u + `","password":"` + p + `"}` }
	for i := 0; i < loginMaxPerName; i++ {
		if w := apiCall(s, "POST", "/api/auth/login", "", body("artex", "wrong")); w.Code != 401 {
			t.Fatalf("attempt %d: %d", i, w.Code)
		}
	}
	w := apiCall(s, "POST", "/api/auth/login", "", body("ARTEX", "admin-password"))
	if w.Code != 429 || w.Header().Get("Retry-After") == "" {
		t.Fatalf("over the limit: %d", w.Code)
	}
	if w := apiCall(s, "POST", "/api/auth/login", "", body("reader", "reader-password")); w.Code != 200 {
		t.Fatalf("another account from the same source: %d", w.Code)
	}
	var l loginLimiter
	now := time.Now()
	for i := 0; i < loginMaxPerName; i++ {
		l.take(now, "ip", "a")
	}
	if _, ok := l.take(now.Add(loginWindow+time.Second), "ip", "a"); !ok {
		t.Error("the limit never expires")
	}
}

func TestAccountAuditTrail(t *testing.T) {
	store := newMemoryAccounts()
	store.hash = fastHash(t, "admin-password")
	s, _, viewer := accountsFixture(t, store)
	tok := mustSession(t, s, userAccount(viewer))
	apiCall(s, "POST", "/api/auth/login", "", `{"username":"reader","password":"wrong-secret"}`)
	apiCall(s, "POST", "/api/auth/login", "", `{"username":"reader","password":"reader-password"}`)
	apiCall(s, "DELETE", "/api/traffic/all?token="+tok, tok, `{"secret":"body-secret"}`)
	apiCall(s, "GET", "/api/version", tok, "")
	got := []string{}
	for _, e := range store.audit {
		got = append(got, e.Username+" "+e.Method+" "+e.Path+" "+http.StatusText(e.Status))
	}
	want := "reader POST /api/auth/login Unauthorized|reader POST /api/auth/login OK|reader DELETE /api/traffic/all Forbidden"
	if strings.Join(got, "|") != want {
		t.Fatalf("audit:\n got %s\nwant %s", strings.Join(got, "|"), want)
	}
}

func TestStreamEndsWithTheSession(t *testing.T) {
	store := newMemoryAccounts()
	s, boss, _ := accountsFixture(t, store)
	mux := http.NewServeMux()
	ended := make(chan struct{})
	mux.HandleFunc("GET /api/logs/stream", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := w.(http.Flusher); !ok {
			t.Error("the recorder hides http.Flusher")
		}
		<-r.Context().Done()
		close(ended)
	})
	r := httptest.NewRequest("GET", "/api/logs/stream?token="+mustSession(t, s, userAccount(boss)), nil)
	go s.requireAuth(mux).ServeHTTP(httptest.NewRecorder(), r)
	time.Sleep(50 * time.Millisecond)
	off := true
	if _, err := store.UpdateUserAccess(context.Background(), boss.ID, nil, &off); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ended:
	case <-time.After(streamRecheckInterval + 2*time.Second):
		t.Fatal("the stream outlived the disabled account")
	}
}

func TestHideAssetCredentials(t *testing.T) {
	a := &db.Asset{URL: "http://admin:hunter2@t.example/x", Auth: []map[string]any{{"username": "admin", "password": "hunter2"}},
		Params: []map[string]any{{"name": "session_id", "value": "hunter2"}, {"name": "page", "value": "3"}},
		Extra:  map[string]any{"api_key": "hunter2", "note": "ok", "nested": []any{map[string]any{"Cookie": "hunter2"}}}}
	hideAssetCredentials(a)
	b, _ := json.Marshal(a)
	if strings.Contains(string(b), "hunter2") || !strings.Contains(string(b), `"value":"3"`) || !strings.Contains(string(b), `"note":"ok"`) {
		t.Fatal(string(b))
	}
}

// TestViewerResponsesPG calls every route a viewer may use against real data in
// which each place that can hold traffic or credentials carries a canary.
func TestViewerResponsesPG(t *testing.T) {
	s, _, admin := trafficEvidenceServer(t)
	pg, ctx := s.m.pg, context.Background()
	const canary = "CANARY-hunter2"
	seedServerEvidenceFlow(t, s, "viewer-flow", []byte("resp "+canary))
	if _, err := s.m.traffic.DB().Exec(`UPDATE exchange_bodies SET req_head=?, resp_head=? WHERE id='viewer-flow'`,
		"POST / HTTP/1.1\r\nCookie: "+canary, "HTTP/1.1 200 OK\r\nSet-Cookie: "+canary); err != nil {
		t.Fatal(err)
	}
	task := s.m.List()[0]
	for _, x := range s.m.List() {
		if x.Description == "traffic evidence API" {
			task = x
		}
	}
	tid, _ := parseTaskID(task.ID)
	f, err := s.evidenceStore().Record(ctx, db.RecordFindingInput{TaskID: tid, ExplorationID: task.ExpID, Worker: "test", VulnClass: "TEST",
		Summary: "visible summary", Name: "Viewer", Severity: "high"}, []db.TrafficRef{{TrafficID: "viewer-flow", Role: "proof"}})
	if err != nil {
		t.Fatal(err)
	}
	svc, err := s.m.Assets().UpsertHTTPService(db.UpsertHTTPServiceReq{URL: "http://viewer-canary.example.com/", TaskID: tid,
		Auth: []map[string]any{{"username": "admin", "password": canary}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = pg.Exec(`DELETE FROM assets WHERE id=$1`, svc) })
	seqs := map[string]int64{}
	for _, a := range []db.Activity{
		{Worker: "planner", Kind: "tool_use", Tool: "RawHTTP", ToolUseID: "u1", Summary: "RawHTTP " + canary, Detail: canary},
		{Worker: "planner", Kind: "tool_result", Tool: "RawHTTP", ToolUseID: "u1", Summary: canary, Detail: canary},
		{Worker: "planner", Kind: "thinking", Summary: canary, Detail: canary},
		{Worker: "planner", Kind: "result", Summary: "finished", Detail: canary},
		{Worker: "planner", Kind: "some_future_kind", Summary: canary, Detail: canary},
		{Worker: "planner", Kind: "text", Summary: "visible words", Detail: "visible words in full"},
	} {
		id, err := task.Store.AppendActivity(a)
		if err != nil {
			t.Fatal(err)
		}
		seqs[a.Kind] = id
	}

	u, err := pg.CreateUser(ctx, "viewer-pg", db.RoleViewer, fastHash(t, "temporary-1"), "ARTEX")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = pg.DeleteUser(ctx, u.ID)
		_, _ = pg.Exec(`DELETE FROM account_audit WHERE username='viewer-pg'`)
	})
	if u, err = pg.ChangeUserPassword(ctx, u.ID, u.PasswordHash, fastHash(t, "viewer-password")); err != nil {
		t.Fatal(err)
	}
	tok := mustSession(t, s, userAccount(u))
	view := func(path string) *httptest.ResponseRecorder { return apiCall(s, "GET", path, tok, "") }

	fid := i64s(f.FindingID)
	for route := range viewerRoutes {
		method, path, _ := strings.Cut(route, " ")
		if method != "GET" || strings.HasSuffix(path, "/stream") || strings.HasSuffix(path, "{seq}") {
			continue
		}
		if strings.Contains(path, "/findings/{id}") {
			path = strings.Replace(path, "{id}", fid, 1)
		} else if strings.HasPrefix(path, "/api/tasks/") {
			path = strings.Replace(path, "{id}", task.ID, 1)
		}
		q := "?task=" + task.ID + "&task_id=" + task.ID + "&asset_id=" + i64s(svc) + "&limit=200&session=plan&format=json&scope=all"
		w := view(pathVar.ReplaceAllString(path, "1") + q)
		if w.Code == 403 || w.Code >= 500 {
			t.Errorf("%s: %d %s", route, w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), canary) {
			t.Errorf("%s shows traffic or credentials to a viewer: %.300s", route, w.Body.String())
		}
	}
	for _, format := range []string{"json", "csv", "md-single"} {
		for _, mode := range []string{"", "&mode=consolidated&include_originals=true"} {
			w := view("/api/exploration/findings/export?scope=selected&ids=" + fid + "&format=" + format + mode)
			if w.Code != 200 || !strings.Contains(w.Body.String(), "visible summary") || strings.Contains(w.Body.String(), canary) || strings.Contains(w.Body.String(), "viewer-flow") {
				t.Errorf("export %s%s: %d %.400s", format, mode, w.Code, w.Body.String())
			}
		}
	}
	zip := "/api/exploration/findings/export?scope=selected&ids=" + fid + "&format=md-zip"
	if w := view(zip); w.Code != 403 {
		t.Errorf("zip export (holds raw traffic) as viewer: %d", w.Code)
	}
	if w := admin("GET", zip, ""); w.Code != 200 {
		t.Errorf("zip export as admin: %d", w.Code)
	}
	for kind, id := range seqs {
		want := 403
		if kind == "text" {
			want = 200
		}
		if w := view("/api/exploration/activity/" + i64s(id) + "?task=" + task.ID); w.Code != want {
			t.Errorf("detail of %s: %d, want %d", kind, w.Code, want)
		}
	}

	if w := view("/api/exploration/activity/history?session=plan&task=" + task.ID); w.Code != 200 || !strings.Contains(w.Body.String(), "visible words") {
		t.Errorf("history as viewer: %d %.300s", w.Code, w.Body.String())
	}
	// The live stream replays the same rows.
	sctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	r := httptest.NewRequest("GET", "/api/exploration/activity/stream?task="+task.ID+"&token="+tok, nil).WithContext(sctx)
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if body := w.Body.String(); !strings.Contains(body, "visible words") || strings.Contains(body, canary) {
		t.Errorf("stream as viewer: %.500s", body)
	}

	// An administrator still sees everything.
	if w := admin("GET", "/api/assets?type=service&task_id="+task.ID, ""); !strings.Contains(w.Body.String(), canary) {
		t.Errorf("admin lost the asset credentials: %.300s", w.Body.String())
	}
	if w := admin("GET", "/api/exploration/activity?task="+task.ID, ""); !strings.Contains(w.Body.String(), canary) {
		t.Errorf("admin lost the tool output: %.300s", w.Body.String())
	}
}

func TestUsersPG(t *testing.T) {
	m, err := NewManager(t.TempDir(), "")
	if err != nil {
		t.Skipf("postgres unavailable (%v)", err)
	}
	defer m.Close()
	ctx, pg := context.Background(), m.pg
	defer pg.Exec(`DELETE FROM users WHERE lower(username)='pg-user'`)        //nolint:errcheck
	defer pg.Exec(`DELETE FROM account_audit WHERE username LIKE 'pg-user%'`) //nolint:errcheck
	u, err := pg.CreateUser(ctx, "PG-User", db.RoleViewer, "h1", "ARTEX")
	if err != nil {
		t.Fatal(err)
	}
	if !u.MustChangePassword || u.Disabled || u.CreatedBy != "ARTEX" {
		t.Fatalf("%+v", u)
	}
	if _, err := pg.CreateUser(ctx, "pg-user", db.RoleAdmin, "h", ""); !errors.Is(err, db.ErrUserExists) {
		t.Fatalf("case-insensitive duplicate: %v", err)
	}
	if _, err := pg.CreateUser(ctx, "pg-user2", "root", "h", ""); err == nil {
		t.Fatal("the database accepted an unknown role")
	}
	role, same, off := db.RoleAdmin, db.RoleViewer, true
	v := u.SessionVersion
	if u, err = pg.UpdateUserAccess(ctx, u.ID, &same, nil); err != nil || u.SessionVersion != v {
		t.Fatalf("a no-op change ended the sessions: %v %+v", err, u)
	}
	if u, err = pg.UpdateUserAccess(ctx, u.ID, &role, nil); err != nil || u.Role != role || u.SessionVersion != v+1 {
		t.Fatalf("role: %v %+v", err, u)
	}
	if u, err = pg.UpdateUserAccess(ctx, u.ID, nil, &off); err != nil || !u.Disabled || u.Role != role || u.SessionVersion != v+2 {
		t.Fatalf("disable: %v %+v", err, u)
	}
	if _, err = pg.ChangeUserPassword(ctx, u.ID, "stale", "h2"); !errors.Is(err, db.ErrUserChanged) {
		t.Fatalf("stale change: %v", err)
	}
	if u, err = pg.ChangeUserPassword(ctx, u.ID, "h1", "h2"); err != nil || u.MustChangePassword || u.PasswordHash != "h2" {
		t.Fatalf("change: %v %+v", err, u)
	}
	if u, err = pg.ResetUserPassword(ctx, u.ID, "h3"); err != nil || !u.MustChangePassword {
		t.Fatalf("reset: %v %+v", err, u)
	}
	for _, p := range []string{"/a", "/b", "/c"} {
		if err := pg.InsertAccountAudit(ctx, db.AccountAuditEntry{Username: "pg-user", Method: "POST", Path: p, Status: 200}); err != nil {
			t.Fatal(err)
		}
	}
	page, err := pg.ListAccountAudit(ctx, "PG-USER", 0, 2)
	if err != nil || len(page) != 2 || page[0].Path != "/c" {
		t.Fatalf("audit page: %v %+v", err, page)
	}
	if page, err = pg.ListAccountAudit(ctx, "pg-user", page[1].ID, 2); err != nil || len(page) != 1 || page[0].Path != "/a" {
		t.Fatalf("audit next page: %v %+v", err, page)
	}
	if err := pg.DeleteUser(ctx, u.ID); err != nil {
		t.Fatal(err)
	}
	if err := pg.DeleteUser(ctx, u.ID); !errors.Is(err, db.ErrUserNotFound) {
		t.Fatalf("second delete: %v", err)
	}
}
