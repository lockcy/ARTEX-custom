package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"golang.org/x/crypto/bcrypt"

	"github.com/Autumn-27/artex/db"
)

// builtinUsername 是内置管理员。它的密码存在 settings（authPassKey），账号 id 固定为
// 0，不能停用、降级、删除，也不能被其他管理员重置密码——忘记时用 reset-password.sh。
const builtinUsername = "ARTEX"

// accountStore is the part of *db.DB the login accounts need.
type accountStore interface {
	GetSetting(key string) (string, bool, error)
	ReplaceSetting(ctx context.Context, key, old, value string) (bool, error)
	ListUsers(ctx context.Context) ([]*db.User, error)
	UserByID(ctx context.Context, id int64) (*db.User, error)
	UserByName(ctx context.Context, name string) (*db.User, error)
	CreateUser(ctx context.Context, username, role, passwordHash, createdBy string) (*db.User, error)
	UpdateUserAccess(ctx context.Context, id int64, role *string, disabled *bool) (*db.User, error)
	ResetUserPassword(ctx context.Context, id int64, passwordHash string) (*db.User, error)
	ChangeUserPassword(ctx context.Context, id int64, oldHash, newHash string) (*db.User, error)
	TouchUserLogin(ctx context.Context, id int64) error
	DeleteUser(ctx context.Context, id int64) error
	InsertAccountAudit(ctx context.Context, e db.AccountAuditEntry) error
	ListAccountAudit(ctx context.Context, username string, before int64, limit int) ([]db.AccountAuditEntry, error)
}

var errNoAccountStore = errors.New("account store unavailable")

func (s *Server) accounts() (accountStore, error) {
	if s.accountsOverride != nil {
		return s.accountsOverride, nil
	}
	if s.m == nil || s.m.pg == nil {
		return nil, errNoAccountStore
	}
	return s.m.pg, nil
}

// account is the identity behind one request.
type account struct {
	ID         int64
	Username   string
	Role       string
	MustChange bool

	hash    string
	version int64
}

func builtinAccount(hash string) *account {
	return &account{Username: builtinUsername, Role: db.RoleAdmin, hash: hash}
}

func userAccount(u *db.User) *account {
	return &account{ID: u.ID, Username: u.Username, Role: u.Role, MustChange: u.MustChangePassword, hash: u.PasswordHash, version: u.SessionVersion}
}

// ---------- 登录凭证 ----------

type sessionClaims struct {
	UID   int64  `json:"uid"`
	Stamp string `json:"stamp"`
	jwt.RegisteredClaims
}

// sessionKey 和 jwt.key 直接签名的旧凭证用不同的密钥。旧版本不认角色，凭证有效就
// 当管理员；共用密钥的话，回滚后只读账号的凭证会变成管理员凭证。
func (s *Server) sessionKey() []byte {
	m := hmac.New(sha256.New, s.jwtKey)
	m.Write([]byte("artex/account-session/v1"))
	return m.Sum(nil)
}

// sessionStamp ties a session to the account state it was issued for. Any
// change to the password (reset-password.sh included), the role or the session
// version makes the older sessions invalid.
func (s *Server) sessionStamp(a *account) string {
	m := hmac.New(sha256.New, s.sessionKey())
	fmt.Fprintf(m, "%d\x00%s\x00%d\x00%s", a.ID, a.Role, a.version, a.hash)
	return hex.EncodeToString(m.Sum(nil)[:16])
}

func (s *Server) signSession(a *account) (string, error) {
	now := time.Now()
	return jwt.NewWithClaims(jwt.SigningMethodHS256, sessionClaims{
		UID: a.ID, Stamp: s.sessionStamp(a),
		RegisteredClaims: jwt.RegisteredClaims{
			Subject: a.Username, IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(now.Add(jwtTTL)),
		},
	}).SignedString(s.sessionKey())
}

// sessionAccount resolves a session token to its current account. nil without
// an error means the session is not (or no longer) valid.
func (s *Server) sessionAccount(ctx context.Context, tok string) (*account, error) {
	var claims sessionClaims
	_, err := jwt.ParseWithClaims(tok, &claims, func(*jwt.Token) (any, error) { return s.sessionKey(), nil },
		jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired())
	if err != nil {
		return nil, nil
	}
	store, err := s.accounts()
	if err != nil {
		return nil, err
	}
	var acc *account
	if claims.UID == 0 {
		hash, _, err := store.GetSetting(authPassKey)
		if err != nil {
			return nil, err
		}
		acc = builtinAccount(hash)
	} else {
		u, err := store.UserByID(ctx, claims.UID)
		if errors.Is(err, db.ErrUserNotFound) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if u.Disabled {
			return nil, nil
		}
		acc = userAccount(u)
	}
	if !hmac.Equal([]byte(claims.Stamp), []byte(s.sessionStamp(acc))) {
		return nil, nil
	}
	return acc, nil
}

func accountView(a *account) map[string]any {
	return map[string]any{"id": a.ID, "username": a.Username, "role": a.Role, "must_change_password": a.MustChange}
}

func (s *Server) writeSession(w http.ResponseWriter, a *account) {
	tok, err := s.signSession(a)
	if err != nil {
		writeProductError(w, 500, "token_failed", "token 生成失败", nil)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"token": tok, "account": accountView(a)})
}

// ---------- 登录限制 ----------

const (
	loginWindow       = 15 * time.Minute
	loginMaxPerName   = 8  // 同一来源、同一用户名
	loginMaxPerSource = 40 // 同一来源，所有用户名合计
	loginMaxTracked   = 20000
)

// loginLimiter counts login attempts per window. An attempt is counted before
// the password is checked, so parallel guesses cannot slip past the limit; a
// successful login gives its count back.
type loginLimiter struct {
	mu      sync.Mutex
	entries map[string]*loginCount
}

type loginCount struct {
	n     int
	until time.Time
}

func (l *loginLimiter) take(now time.Time, source, name string) (retry time.Duration, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.entries == nil {
		l.entries = map[string]*loginCount{}
	}
	if len(l.entries) >= loginMaxTracked {
		for k, e := range l.entries {
			if now.After(e.until) {
				delete(l.entries, k)
			}
		}
	}
	keys := loginKeys(source, name)
	limits := [2]int{loginMaxPerName, loginMaxPerSource}
	for i, k := range keys {
		if e := l.entries[k]; e != nil && now.Before(e.until) && e.n >= limits[i] {
			return e.until.Sub(now), false
		}
	}
	for _, k := range keys {
		e := l.entries[k]
		if e == nil || !now.Before(e.until) {
			e = &loginCount{until: now.Add(loginWindow)}
			l.entries[k] = e
		}
		e.n++
	}
	return 0, true
}

func (l *loginLimiter) succeeded(source, name string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	keys := loginKeys(source, name)
	delete(l.entries, keys[0])
	if e := l.entries[keys[1]]; e != nil && e.n > 0 {
		e.n--
	}
}

func loginKeys(source, name string) [2]string {
	return [2]string{"n\x00" + source + "\x00" + strings.ToLower(name), "s\x00" + source}
}

func remoteHost(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

// 用户名不存在时也比对一次，避免用响应时间判断账号是否存在。
var dummyPasswordHash = sync.OnceValue(func() []byte {
	h, _ := bcrypt.GenerateFromPassword([]byte("artex-no-such-account"), bcrypt.DefaultCost)
	return h
})

// ---------- handlers ----------

// POST /api/auth/login — validates username/password and returns a session.
func (s *Server) authLogin(w http.ResponseWriter, r *http.Request) {
	store, err := s.accounts()
	if err != nil {
		writeProductError(w, 503, "data_unavailable", errDataSourceUnavailable, nil)
		return
	}
	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := decodeSmall(w, r, &req); err != nil {
		writeProductError(w, 400, "invalid_request", "请求格式错误", nil)
		return
	}
	name := strings.TrimSpace(req.Username)
	source := remoteHost(r)
	if retry, ok := s.loginLimit.take(time.Now(), source, name); !ok {
		minutes := int(retry/time.Minute) + 1
		w.Header().Set("Retry-After", strconv.Itoa(int(retry/time.Second)+1))
		writeProductError(w, 429, "login_throttled", fmt.Sprintf("登录失败次数过多，请 %d 分钟后再试", minutes), map[string]any{"minutes": minutes})
		return
	}

	acc, hash := (*account)(nil), dummyPasswordHash()
	if strings.EqualFold(name, builtinUsername) {
		stored, _, err := store.GetSetting(authPassKey)
		if err != nil {
			writeProductError(w, 503, "data_unavailable", errDataSourceUnavailable, nil)
			return
		}
		if stored == "" {
			writeProductError(w, 403, "password_not_initialized", "密码未初始化，请先设置密码", nil)
			return
		}
		acc, hash = builtinAccount(stored), []byte(stored)
	} else {
		u, err := store.UserByName(r.Context(), name)
		if err != nil && !errors.Is(err, db.ErrUserNotFound) {
			writeProductError(w, 503, "data_unavailable", errDataSourceUnavailable, nil)
			return
		}
		if err == nil && !u.Disabled {
			acc, hash = userAccount(u), []byte(u.PasswordHash)
		}
	}
	match := bcrypt.CompareHashAndPassword(hash, []byte(req.Password)) == nil
	if acc == nil || !match {
		// 不记录猜错的用户名原文以外的内容；长度截断，避免有人拿它灌日志。
		s.auditRequest(&account{Username: clip(name, maxUsernameLen)}, r, 401)
		writeProductError(w, 401, "invalid_credentials", "用户名或密码错误", nil)
		return
	}
	s.loginLimit.succeeded(source, name)
	if acc.ID > 0 {
		if err := store.TouchUserLogin(r.Context(), acc.ID); err != nil {
			log.Printf("[auth] 更新 %s 的登录时间失败: %v", acc.Username, err)
		}
	}
	s.auditRequest(acc, r, 200)
	s.writeSession(w, acc)
}

// GET /api/auth/me — the account behind the current session.
func (s *Server) authMe(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, accountView(accountFrom(r)))
}

// POST /api/auth/change-password — the caller changes their own password. Every
// other session of the account ends; the response carries a fresh one.
func (s *Server) authChangePassword(w http.ResponseWriter, r *http.Request) {
	acc := accountFrom(r)
	store, err := s.accounts()
	if err != nil || acc == nil {
		writeProductError(w, 503, "data_unavailable", errDataSourceUnavailable, nil)
		return
	}
	var req struct {
		OldPassword string `json:"old_password"`
		NewPassword string `json:"new_password"`
	}
	if err := decodeSmall(w, r, &req); err != nil {
		writeProductError(w, 400, "invalid_request", "请求格式错误", nil)
		return
	}
	if req.NewPassword == "" {
		writeProductError(w, 400, "new_password_required", "新密码不能为空", nil)
		return
	}
	if acc.hash == "" {
		writeProductError(w, 403, "password_not_initialized", "密码未初始化，请先设置密码", nil)
		return
	}
	// 登录状态被盗用时，这里不能成为绕过登录限制去猜密码的入口。
	source := remoteHost(r)
	if retry, ok := s.loginLimit.take(time.Now(), source, acc.Username); !ok {
		minutes := int(retry/time.Minute) + 1
		writeProductError(w, 429, "login_throttled", fmt.Sprintf("密码错误次数过多，请 %d 分钟后再试", minutes), map[string]any{"minutes": minutes})
		return
	}
	if bcrypt.CompareHashAndPassword([]byte(acc.hash), []byte(req.OldPassword)) != nil {
		writeProductError(w, 401, "current_password_incorrect", "当前密码错误", nil)
		return
	}
	s.loginLimit.succeeded(source, acc.Username)
	if req.NewPassword == req.OldPassword {
		writeProductError(w, 400, "password_unchanged", "新密码不能与当前密码相同", nil)
		return
	}
	hash, ok := hashPassword(w, req.NewPassword)
	if !ok {
		return
	}
	if acc.ID == 0 {
		replaced, err := store.ReplaceSetting(r.Context(), authPassKey, acc.hash, hash)
		if err != nil {
			writeProductError(w, 500, "save_failed", "保存失败: "+err.Error(), nil)
			return
		}
		if !replaced {
			writeProductError(w, 409, "account_changed", "账号刚刚被修改，请重新登录后再试", nil)
			return
		}
		acc = builtinAccount(hash)
	} else {
		u, err := store.ChangeUserPassword(r.Context(), acc.ID, acc.hash, hash)
		if errors.Is(err, db.ErrUserChanged) {
			writeProductError(w, 409, "account_changed", "账号刚刚被修改，请重新登录后再试", nil)
			return
		}
		if err != nil {
			writeProductError(w, 500, "save_failed", "保存失败: "+err.Error(), nil)
			return
		}
		acc = userAccount(u)
	}
	s.writeSession(w, acc)
}

func hashPassword(w http.ResponseWriter, password string) (string, bool) {
	if msg := validatePassword(password); msg != "" {
		code, params := passwordValidationCode(password)
		writeProductError(w, 400, code, msg, params)
		return "", false
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		writeProductError(w, 500, "password_hash_failed", "密码加密失败", nil)
		return "", false
	}
	return string(hash), true
}

const maxUsernameLen = 32

var usernameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$`)

func clip(s string, n int) string {
	if rs := []rune(s); len(rs) > n {
		return string(rs[:n])
	}
	return s
}

func validRole(role string) bool { return role == db.RoleAdmin || role == db.RoleViewer }

func (s *Server) accountsOr503(w http.ResponseWriter) accountStore {
	store, err := s.accounts()
	if err != nil {
		writeProductError(w, 503, "data_unavailable", errDataSourceUnavailable, nil)
		return nil
	}
	return store
}

// GET /api/users
func (s *Server) listUsers(w http.ResponseWriter, r *http.Request) {
	store := s.accountsOr503(w)
	if store == nil {
		return
	}
	users, err := store.ListUsers(r.Context())
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"builtin": builtinUsername, "users": users})
}

// POST /api/users
func (s *Server) createUser(w http.ResponseWriter, r *http.Request) {
	store := s.accountsOr503(w)
	if store == nil {
		return
	}
	var req struct {
		Username string `json:"username"`
		Role     string `json:"role"`
		Password string `json:"password"`
	}
	if err := decodeSmall(w, r, &req); err != nil {
		writeProductError(w, 400, "invalid_request", "请求格式错误", nil)
		return
	}
	req.Username = strings.TrimSpace(req.Username)
	if !usernameRe.MatchString(req.Username) {
		writeProductError(w, 400, "username_invalid", "用户名需为 2-32 位字母、数字、点、下划线或短横线，且以字母或数字开头", nil)
		return
	}
	if strings.EqualFold(req.Username, builtinUsername) {
		writeProductError(w, 409, "username_taken", "用户名已存在", nil)
		return
	}
	if !validRole(req.Role) {
		writeProductError(w, 400, "role_invalid", "角色无效", nil)
		return
	}
	hash, ok := hashPassword(w, req.Password)
	if !ok {
		return
	}
	creator := ""
	if a := accountFrom(r); a != nil {
		creator = a.Username
	}
	u, err := store.CreateUser(r.Context(), req.Username, req.Role, hash, creator)
	if errors.Is(err, db.ErrUserExists) {
		writeProductError(w, 409, "username_taken", "用户名已存在", nil)
		return
	}
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 201, u)
}

// targetUser reads {id} and refuses to let an administrator lock themselves out
// through the account page.
func targetUser(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, ok := pathInt(r, "id")
	if !ok || id <= 0 {
		writeProductError(w, 404, "user_not_found", "账号不存在", nil)
		return 0, false
	}
	if a := accountFrom(r); a != nil && a.ID == id {
		writeProductError(w, 400, "self_change_forbidden", "不能在这里修改自己的账号", nil)
		return 0, false
	}
	return id, true
}

func writeUserResult(w http.ResponseWriter, u *db.User, err error) {
	if errors.Is(err, db.ErrUserNotFound) {
		writeProductError(w, 404, "user_not_found", "账号不存在", nil)
		return
	}
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if u == nil {
		w.WriteHeader(204)
		return
	}
	writeJSON(w, 200, u)
}

// PATCH /api/users/{id} — role and/or disabled.
func (s *Server) updateUser(w http.ResponseWriter, r *http.Request) {
	store := s.accountsOr503(w)
	if store == nil {
		return
	}
	id, ok := targetUser(w, r)
	if !ok {
		return
	}
	var req struct {
		Role     *string `json:"role"`
		Disabled *bool   `json:"disabled"`
	}
	if err := decodeSmall(w, r, &req); err != nil || (req.Role == nil && req.Disabled == nil) {
		writeProductError(w, 400, "invalid_request", "请求格式错误", nil)
		return
	}
	if req.Role != nil && !validRole(*req.Role) {
		writeProductError(w, 400, "role_invalid", "角色无效", nil)
		return
	}
	u, err := store.UpdateUserAccess(r.Context(), id, req.Role, req.Disabled)
	writeUserResult(w, u, err)
}

// POST /api/users/{id}/password — sets a temporary password.
func (s *Server) resetUserPassword(w http.ResponseWriter, r *http.Request) {
	store := s.accountsOr503(w)
	if store == nil {
		return
	}
	id, ok := targetUser(w, r)
	if !ok {
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := decodeSmall(w, r, &req); err != nil {
		writeProductError(w, 400, "invalid_request", "请求格式错误", nil)
		return
	}
	hash, ok := hashPassword(w, req.Password)
	if !ok {
		return
	}
	u, err := store.ResetUserPassword(r.Context(), id, hash)
	writeUserResult(w, u, err)
}

// DELETE /api/users/{id}
func (s *Server) deleteUser(w http.ResponseWriter, r *http.Request) {
	store := s.accountsOr503(w)
	if store == nil {
		return
	}
	id, ok := targetUser(w, r)
	if !ok {
		return
	}
	writeUserResult(w, nil, store.DeleteUser(r.Context(), id))
}

// GET /api/account-audit?username=&before=&limit=
func (s *Server) listAccountAudit(w http.ResponseWriter, r *http.Request) {
	store := s.accountsOr503(w)
	if store == nil {
		return
	}
	q := r.URL.Query()
	limit := min(max(atoiDefault(q.Get("limit"), 50), 1), 200)
	entries, err := store.ListAccountAudit(r.Context(), strings.TrimSpace(q.Get("username")), int64(atoiDefault(q.Get("before"), 0)), limit)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"entries": entries, "has_more": len(entries) == limit})
}

// auditRequest records who did what. The body and the query string are never
// stored. A failed write is logged, not returned: the request already ran.
func (s *Server) auditRequest(a *account, r *http.Request, status int) {
	store, err := s.accounts()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 3*time.Second)
	defer cancel()
	if err := store.InsertAccountAudit(ctx, db.AccountAuditEntry{
		UserID: a.ID, Username: a.Username, Role: a.Role, Method: r.Method,
		Path: clip(r.URL.Path, 500), Status: status, RemoteAddr: remoteHost(r),
	}); err != nil {
		log.Printf("[auth] 操作记录写入失败 %s %s %s: %v", a.Username, r.Method, r.URL.Path, err)
	}
}

// decodeSmall bounds the body: login is reachable without a session.
func decodeSmall(w http.ResponseWriter, r *http.Request, v any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	return decode(r, v)
}
