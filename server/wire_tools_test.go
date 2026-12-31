package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"iter"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Autumn-27/artex/agent"
	"github.com/Autumn-27/artex/db"
	"github.com/Autumn-27/artex/guard"
	"github.com/Autumn-27/norma/llm"
)

// scriptedModel 依次发出预设的工具调用，并保存每次看到的工具结果。
type scriptedModel struct {
	calls   []func(results []string) (string, any)
	step    int
	results []string
	tools   map[string]bool
	system  string
}

func (m *scriptedModel) Stream(context.Context, llm.CompletionRequest) iter.Seq2[llm.StreamEvent, error] {
	return func(yield func(llm.StreamEvent, error) bool) {
		yield(llm.StreamEvent{}, fmt.Errorf("streaming is off in this test"))
	}
}

func (m *scriptedModel) Complete(_ context.Context, req llm.CompletionRequest) (llm.Message, string, llm.Usage, error) {
	m.tools = map[string]bool{}
	for _, t := range req.Tools {
		m.tools[t.Name] = true
	}
	m.system = fmt.Sprint(req.System)
	if m.step > 0 {
		last := req.Messages[len(req.Messages)-1]
		for _, b := range last.Content {
			if b.Type == llm.BlockToolResult {
				text := ""
				for _, c := range b.Content {
					text += c.Text
				}
				m.results = append(m.results, text)
			}
		}
	}
	if m.step >= len(m.calls) {
		return llm.Message{Role: llm.RoleAssistant, Content: []llm.ContentBlock{llm.TextBlock("完成")}}, "end_turn", llm.Usage{}, nil
	}
	name, in := m.calls[m.step](m.results)
	m.step++
	raw, _ := json.Marshal(in)
	return llm.Message{Role: llm.RoleAssistant, Content: []llm.ContentBlock{{Type: llm.BlockToolUse, ID: fmt.Sprintf("call-%d", m.step), Name: name, Input: raw}}}, "tool_use", llm.Usage{}, nil
}

func call(name string, in any) func([]string) (string, any) {
	return func([]string) (string, any) { return name, in }
}

// runScripted 用真实 Worker 执行脚本，返回模型和意图 id。
func runScripted(t *testing.T, s *Server, taskID int64, calls ...func([]string) (string, any)) (*scriptedModel, int64) {
	t.Helper()
	task, ok := s.m.Task(strconv.FormatInt(taskID, 10))
	if !ok {
		t.Fatal("task not found")
	}
	intentID, err := task.Store.AddNode("intent", map[string]any{"summary": "主动探测自测"}, 0, "running", "planner", nil)
	if err != nil {
		t.Fatal(err)
	}
	m := &scriptedModel{calls: calls}
	w := agent.NewWorker(m, "test-model", t.TempDir(), nil, 0, len(calls)+2)
	w.SetNonStreaming(func() bool { return true })
	w.SetProxy("", s.m.traffic.CACertPath())
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	ctx = agent.WithTaskLifetime(ctx, t.Context())
	if _, _, err := w.Execute(ctx, "test-worker", taskID, s.m.assets, task.Store, &db.Node{ID: intentID, Payload: json.RawMessage(`{"summary":"主动探测自测"}`)}, guard.NewWithInterceptor(s.m.interceptor).Hooks(), nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if len(m.results) != len(calls) {
		t.Fatalf("%d calls, %d results: %q", len(calls), len(m.results), m.results)
	}
	return m, intentID
}

func field(t *testing.T, text, key string) string {
	t.Helper()
	i := strings.Index(text, `"`+key+`":"`)
	if i < 0 {
		t.Fatalf("no %s in %s", key, text)
	}
	rest := text[i+len(key)+4:]
	return rest[:strings.Index(rest, `"`)]
}

// wireLab 是带真实缺陷的本地靶场：先查后改的优惠券、报错注入、缺少归属校验的订单。
func wireLab(t *testing.T) (*httptest.Server, *atomic.Int64, *atomic.Int64) {
	t.Helper()
	var hits, redeemed atomic.Int64
	var used atomic.Bool
	mux := http.NewServeMux()
	mux.HandleFunc("/redeem", func(w http.ResponseWriter, _ *http.Request) {
		if used.Load() {
			http.Error(w, "used", http.StatusConflict)
			return
		}
		time.Sleep(40 * time.Millisecond) // 检查与修改之间的时间窗
		used.Store(true)
		redeemed.Add(1)
		fmt.Fprint(w, "redeemed")
	})
	mux.HandleFunc("/item", func(w http.ResponseWriter, r *http.Request) {
		if strings.Count(r.URL.Query().Get("id"), "'")%2 == 1 {
			w.WriteHeader(http.StatusInternalServerError)
			fmt.Fprint(w, "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version near ''1'''")
			return
		}
		fmt.Fprint(w, "<html><body><h1>Item one</h1><p>A product page with a stable text.</p></body></html>")
	})
	mux.HandleFunc("/orders/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") == "" {
			http.Error(w, "login required", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"id":"%s","owner":"alice","address":"1 Mill Lane","total":4210}`, strings.TrimPrefix(r.URL.Path, "/orders/"))
	})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.Copy(io.Discard, r.Body)
		mux.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv, &hits, &redeemed
}

func wireServer(t *testing.T) (*Server, int64) {
	t.Helper()
	s, f, _ := trafficEvidenceServer(t)
	var taskID int64
	if err := s.m.pg.QueryRow(`SELECT task_id FROM findings WHERE id=$1`, f.FindingID).Scan(&taskID); err != nil {
		t.Fatal(err)
	}
	s.m.traffic.SetTaskBlacklistChecker(s.checkTaskEgressBlacklist)
	if err := s.m.SetTrafficEnabled(true); err != nil {
		t.Fatal(err)
	}
	return s, taskID
}

func TestWireToolsThroughARealWorker(t *testing.T) {
	s, taskID := wireServer(t)
	lab, _, redeemed := wireLab(t)
	alice := []map[string]string{{"name": "Cookie", "value": "sid=alice-session-000000000001"}}
	bob := []map[string]string{{"name": "Cookie", "value": "sid=bob-session-000000000002"}}
	m, intentID := runScripted(t, s, taskID,
		call("RawHTTP", map[string]any{"url": lab.URL + "/orders/1001", "headers": alice}),
		call("RaceHTTP", map[string]any{"single": map[string]any{"method": "POST", "url": lab.URL + "/redeem", "headers": []map[string]string{{"name": "Content-Length", "value": "0"}}}, "count": 8}),
		call("verify_sqli", map[string]any{"request": map[string]any{"url": lab.URL + "/item?id=1"}, "param": "id"}),
		func(r []string) (string, any) {
			return "AuthMatrix", map[string]any{"endpoints": []string{field(t, r[0], "exchange_id")}, "identities": []any{map[string]any{"label": "bob", "headers": bob}}}
		},
	)
	for _, name := range agent.WireToolNames() {
		if !m.tools[name] {
			t.Errorf("worker does not see %s", name)
		}
	}
	if !strings.Contains(m.system, "RaceHTTP") {
		t.Error("the worker prompt does not mention the probe tools")
	}
	if !strings.Contains(m.results[0], "Mill Lane") {
		t.Errorf("RawHTTP: %s", m.results[0])
	}
	if redeemed.Load() < 2 {
		t.Errorf("RaceHTTP hit the window %d times: %s", redeemed.Load(), m.results[1])
	}
	if !strings.Contains(m.results[2], `"verdict":"confirmed"`) {
		t.Errorf("verify_sqli: %s", m.results[2])
	}
	if !strings.Contains(m.results[3], `"access_gap":1`) || strings.Contains(m.results[3], "bob-session") {
		t.Errorf("AuthMatrix: %s", m.results[3])
	}
	var total, mine int
	if err := s.m.traffic.DB().QueryRow(`SELECT count(*), sum(CASE WHEN sandbox_scope='task' AND sandbox_owner_id=? AND intent_id=? THEN 1 ELSE 0 END) FROM exchanges`, strconv.FormatInt(taskID, 10), intentID).Scan(&total, &mine); err != nil {
		t.Fatal(err)
	}
	if total < 15 || mine != total {
		t.Errorf("%d of %d exchanges belong to the task and intent", mine, total)
	}
}

func TestWireToolsObeyEveryControl(t *testing.T) {
	s, taskID := wireServer(t)
	lab, hits, _ := wireLab(t)
	raw := call("RawHTTP", map[string]any{"url": lab.URL + "/item?id=1"})

	t.Run("intercept rule", func(t *testing.T) {
		rule, err := s.m.pg.CreateInterceptRule("wire fixture", "tool_name", "string", "RawHTTP", "deny", "fixture-deny", 1, true, false, 0, "deny")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = s.m.pg.DeleteInterceptRule(rule.ID); s.m.interceptor.Invalidate() }()
		s.m.interceptor.Invalidate()
		if m, _ := runScripted(t, s, taskID, raw); !strings.Contains(m.results[0], "fixture-deny") || hits.Load() != 0 {
			t.Errorf("%d requests: %s", hits.Load(), m.results[0])
		}
	})
	t.Run("task egress rule", func(t *testing.T) {
		rule, err := s.m.assets.CreateTaskInterceptRule(taskID, "block", "exact_ip", "127.0.0.1", "fixture", true)
		if err != nil {
			t.Fatal(err)
		}
		taskEgressRulesCache.Delete(taskID)
		defer func() {
			_, _ = s.m.pg.Exec(`DELETE FROM task_intercept_rules WHERE id=$1`, rule.ID)
			taskEgressRulesCache.Delete(taskID)
		}()
		for _, c := range []func([]string) (string, any){raw,
			call("RaceHTTP", map[string]any{"single": map[string]any{"url": lab.URL + "/item"}, "count": 2}),
			call("verify_timing", map[string]any{"request": map[string]any{"url": lab.URL + "/item?id=1"}, "param": "id", "payload": "SLEEP({delay})"}),
		} {
			if m, _ := runScripted(t, s, taskID, c); !strings.Contains(m.results[0], "egress policy") || hits.Load() != 0 {
				t.Errorf("%d requests: %s", hits.Load(), m.results[0])
			}
		}
	})
	t.Run("capture off", func(t *testing.T) {
		if err := s.m.SetTrafficEnabled(false); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = s.m.SetTrafficEnabled(true) }()
		m, _ := runScripted(t, s, taskID, raw)
		if m.tools["RawHTTP"] || hits.Load() != 0 {
			t.Errorf("RawHTTP is offered while nothing is recorded: %s", m.results[0])
		}
	})
	t.Run("unbound", func(t *testing.T) {
		if _, err := s.m.pg.Exec(`UPDATE tools SET agents='[]' WHERE key='RawHTTP'`); err != nil {
			t.Fatal(err)
		}
		defer func() { _, _ = s.m.pg.Exec(`UPDATE tools SET agents='["worker"]' WHERE key='RawHTTP'`) }()
		if m, _ := runScripted(t, s, taskID, raw); m.tools["RawHTTP"] || hits.Load() != 0 {
			t.Errorf("an unbound tool ran: %s", m.results[0])
		}
	})
}

func TestPyExecThroughARealWorker(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	s, taskID := wireServer(t)
	t.Cleanup(func() { agent.ClosePyExecSessions(strconv.FormatInt(taskID, 10)) })
	py := func(code string) func([]string) (string, any) { return call("py_exec", map[string]any{"code": code}) }
	m, _ := runScripted(t, s, taskID,
		py("import os\ntoken = 'kept'\nprint(os.getpid())"),
		py("print(token, os.getpid())"),
		py("import os\nos.system('cd /tmp\\nrm -rf /tmp/no-such-dir')"), // 换行转义后面的命令也要拦住
		py("http.delete('http://127.0.0.1:1/item')"),
	)
	if !m.tools["py_exec"] || !strings.Contains(m.results[1], "kept "+strings.Fields(m.results[0])[0]) {
		t.Errorf("state is lost between calls: %q", m.results)
	}
	if !strings.Contains(m.results[2], "平台管控") {
		t.Errorf("the built-in rule let the code run: %s", m.results[2])
	}
	if !strings.Contains(m.results[3], "平台管控") {
		t.Errorf("the HTTP DELETE rule let the code run: %s", m.results[3])
	}
	// 另一条意图还能接着用；任务结束后解释器随之退出。
	m, _ = runScripted(t, s, taskID, py("print(token)"))
	if !strings.Contains(m.results[0], "kept") || !strings.Contains(m.results[0], "last used by intent") {
		t.Errorf("another intent: %q", m.results[0])
	}
	if err := s.m.SetTaskStatus(strconv.FormatInt(taskID, 10), "done"); err != nil {
		t.Fatal(err)
	}
	m, _ = runScripted(t, s, taskID, py("print('token' in globals())"))
	if !strings.Contains(m.results[0], "False") {
		t.Errorf("the interpreter outlived the task: %q", m.results[0])
	}
	t.Setenv(agent.PyExecEnv, "off")
	if m, _ = runScripted(t, s, taskID, py("print(1)")); m.tools["py_exec"] {
		t.Error("py_exec is offered while it is switched off")
	}
}

func TestPortedToolsAreInterceptedOnceByDefault(t *testing.T) {
	s, _ := wireServer(t)
	// 测试共用一个库：从没有保存过设置的状态开始，结束后也还原成这样。
	reset := func() {
		_, _ = s.m.pg.Exec(`DELETE FROM settings WHERE key IN ('intercept_enabled_tools','ported_tools_intercepted')`)
		s.m.interceptor.Invalidate()
	}
	reset()
	t.Cleanup(reset)
	s.seedPortedTools()
	if !s.m.interceptor.IsToolEnabled("py_exec") || !s.m.interceptor.IsToolEnabled("RawHTTP") {
		t.Fatal("a new tool is outside of the intercept rules")
	}
	if err := s.m.interceptor.SetEnabledTools([]string{"Bash"}); err != nil {
		t.Fatal(err)
	}
	s.seedPortedTools()
	if s.m.interceptor.IsToolEnabled("RawHTTP") {
		t.Error("a restart takes back the choice of the administrator")
	}
}
