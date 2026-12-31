package server

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/Autumn-27/artex/db"
)

// viewerRoutes 是只读账号能调用的全部接口，名单外一律 403——新增接口默认对只读
// 账号关闭。只读账号看得到结果（任务、漏洞、资产、报告），看不到原始流量、凭据、
// 文件和系统配置；下列接口里夹带的那部分由本文件的 hide* 函数去掉。
//
// 往这里加接口前先确认三件事：不改数据、不触发执行、响应里没有流量或凭据。
var viewerRoutes = map[string]bool{
	"GET /api/auth/me":               true,
	"POST /api/auth/change-password": true,
	"GET /api/version":               true,
	"GET /api/stats":                 true,

	"GET /api/tasks":                              true,
	"GET /api/tasks/{id}":                         true,
	"GET /api/task-categories":                    true,
	"GET /api/task-archives":                      true,
	"GET /api/task-archives/{id}":                 true,
	"GET /api/tasks/{id}/coverage":                true,
	"GET /api/tasks/{id}/coverage-graph":          true,
	"GET /api/tasks/{id}/topology-mapping/status": true,
	"GET /api/tasks/{id}/asset-mapping/status":    true,
	"GET /api/tasks/{id}/asset-refs":              true,
	"GET /api/tasks/{id}/intent-assets":           true,
	"GET /api/tasks/{id}/scope":                   true,
	"GET /api/tasks/{id}/goals":                   true,
	"GET /api/tasks/{id}/constraints":             true,

	"GET /api/assets":         true,
	"GET /api/assets/counts":  true,
	"GET /api/companies":      true,
	"GET /api/companies/{id}": true,

	"GET /api/exploration/findings":                   true,
	"GET /api/exploration/findings/groups":            true,
	"GET /api/exploration/findings/asset-tree":        true,
	"GET /api/exploration/findings/stats":             true,
	"GET /api/exploration/findings/export":            true,
	"GET /api/exploration/findings/retests/active":    true,
	"GET /api/exploration/findings/{id}":              true,
	"GET /api/exploration/findings/{id}/lineage":      true,
	"GET /api/exploration/findings/{id}/retests":      true,
	"GET /api/exploration/finding-cases":              true,
	"GET /api/exploration/finding-cases/{id}":         true,
	"GET /api/exploration/finding-cases/{id}/members": true,
	"GET /api/report":                                 true,

	"GET /api/exploration/frontier":         true,
	"GET /api/exploration/intents":          true,
	"GET /api/exploration/graph":            true,
	"GET /api/exploration/nodes":            true,
	"GET /api/exploration/activity":         true,
	"GET /api/exploration/activity/history": true,
	"GET /api/exploration/activity/stream":  true,
	"GET /api/exploration/activity/{seq}":   true,
	"GET /api/exploration/main-sessions":    true,
	"GET /api/exploration/tokens":           true,
	"GET /api/tokens/daily":                 true,
	"GET /api/tokens/conversations":         true,
	"GET /api/tokens/usage":                 true,
}

// passwordChangeRoutes 是「必须先改密码」的账号仅有的入口。
var passwordChangeRoutes = map[string]bool{
	"GET /api/auth/me":               true,
	"POST /api/auth/change-password": true,
}

// auditedReads 是会带走大量数据的读接口，和写操作一样记进操作记录。
var auditedReads = map[string]bool{
	"GET /api/system/backup/export":        true,
	"GET /api/exploration/findings/export": true,
}

const streamRecheckInterval = 3 * time.Second

type accountCtxKey struct{}

func accountFrom(r *http.Request) *account {
	a, _ := r.Context().Value(accountCtxKey{}).(*account)
	return a
}

// isViewer reports whether the response must be stripped for a read-only
// account. Requests that never passed requireAuth (internal callers, tests) are
// not viewers.
func isViewer(r *http.Request) bool {
	a := accountFrom(r)
	return a != nil && a.Role != db.RoleAdmin
}

func writeForbidden(w http.ResponseWriter) {
	writeProductError(w, 403, "permission_denied", "当前账号没有此操作的权限", nil)
}

// requireAuth resolves the session and enforces the account's role on every
// /api route. h must be the API mux: the decision is made on the pattern the
// mux will actually serve, so it cannot disagree with the routing.
func (s *Server) requireAuth(h http.Handler) http.Handler {
	mux, _ := h.(*http.ServeMux)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch p {
		case "/api/auth/status", "/api/auth/init", "/api/auth/login", "/api/health", "/api/basic-auth/check":
			h.ServeHTTP(w, r)
			return
		}
		if strings.HasPrefix(p, "/api/internal/gateway/") {
			h.ServeHTTP(w, r)
			return
		}
		tok := extractToken(r)
		if tok == "" {
			writeProductError(w, 401, "unauthorized", "未授权", nil)
			return
		}
		acc, err := s.sessionAccount(r.Context(), tok)
		if err != nil {
			// 读不到账号不等于登录失效：回 401 会让前端清掉登录状态。
			writeProductError(w, 503, "data_unavailable", errDataSourceUnavailable, nil)
			return
		}
		if acc == nil {
			writeProductError(w, 401, "token_expired", "token 无效或已过期", nil)
			return
		}
		pattern := ""
		if mux != nil {
			_, pattern = mux.Handler(r)
		}
		ctx := context.WithValue(r.Context(), accountCtxKey{}, acc)
		if strings.HasSuffix(pattern, "/stream") || strings.HasSuffix(pattern, "/events") {
			var cancel context.CancelFunc
			ctx, cancel = context.WithCancel(ctx)
			defer cancel()
			go s.watchSession(ctx, cancel, tok)
		}
		r = r.WithContext(ctx)

		rec := &statusRecorder{ResponseWriter: w}
		if (r.Method != http.MethodGet && r.Method != http.MethodHead) || auditedReads[pattern] {
			defer func() { s.auditRequest(acc, r, rec.code()) }()
		}
		switch {
		case acc.MustChange && !passwordChangeRoutes[pattern]:
			writeProductError(rec, 403, "password_change_required", "请先修改初始密码", nil)
		case acc.Role != db.RoleAdmin && !viewerRoutes[pattern]:
			writeForbidden(rec)
		default:
			h.ServeHTTP(rec, r)
		}
	})
}

// watchSession ends a long-lived stream once its session stops being valid
// (disabled, deleted, role or password changed, expired).
func (s *Server) watchSession(ctx context.Context, cancel context.CancelFunc, tok string) {
	tick := time.NewTicker(streamRecheckInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if acc, err := s.sessionAccount(ctx, tok); err == nil && acc == nil {
				cancel()
				return
			}
		}
	}
}

// statusRecorder keeps the response status for the audit trail while still
// supporting the streaming handlers (http.Flusher and ResponseController).
type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	if r.status == 0 && code >= 200 {
		r.status = code
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = 200
	}
	return r.ResponseWriter.Write(b)
}

func (r *statusRecorder) Flush() { _ = http.NewResponseController(r.ResponseWriter).Flush() }

func (r *statusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

func (r *statusRecorder) code() int {
	if r.status == 0 {
		return 200
	}
	return r.status
}

// ---------- 只读账号的响应过滤 ----------

// 工具的入参和返回里就是原始请求、响应和命令输出。只读账号能看到调用过什么工具、
// 是否成功，以及 Agent 写下的文字，看不到工具的输入输出和模型思考。result 的详情也
// 不给：运行被中断时，里面会带上正在执行的工具参数。
var (
	viewerActivityKinds       = map[string]bool{"text": true, "user": true, "result": true, "system": true, "llm_switch": true, "round": true}
	viewerActivityDetailKinds = map[string]bool{"text": true, "user": true}
)

func withoutToolIO(a db.Activity) db.Activity {
	if !viewerActivityDetailKinds[a.Kind] {
		a.Detail = ""
		a.Metadata = nil
	}
	if !viewerActivityKinds[a.Kind] {
		a.Summary = a.Tool
	}
	return a
}

func hideToolIO(r *http.Request, items []db.Activity) {
	if !isViewer(r) {
		return
	}
	for i := range items {
		items[i] = withoutToolIO(items[i])
	}
}

const hiddenValue = "***"

var secretNameRe = regexp.MustCompile(`(?i)pass|pwd|secret|token|cookie|credential|auth|session|api[-_]?key|private[-_]?key|signature`)

// hideAssetCredentials removes what an asset row can carry in the way of
// credentials: the auth list, credentials inside the URL, and the values of
// parameters or extra fields with a secret-looking name.
func hideAssetCredentials(a *db.Asset) {
	a.Auth = nil
	a.URL = maskSecrets(a.URL)
	for _, p := range a.Params {
		hideSecretValues(p)
	}
	hideSecretValues(a.Extra)
}

func hideSecretValues(m map[string]any) {
	named := false
	for _, k := range []string{"name", "key", "param"} {
		if v, ok := m[k].(string); ok && secretNameRe.MatchString(v) {
			named = true
		}
	}
	for k, v := range m {
		if secretNameRe.MatchString(k) || (named && (k == "value" || k == "example" || k == "default" || k == "sample")) {
			m[k] = hiddenValue
			continue
		}
		m[k] = hideNested(v)
	}
}

func hideNested(v any) any {
	switch t := v.(type) {
	case map[string]any:
		hideSecretValues(t)
	case []any:
		for i := range t {
			t[i] = hideNested(t[i])
		}
	case string:
		return maskSecrets(t)
	}
	return v
}
