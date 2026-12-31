package server

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Autumn-27/artex/agent"
	"github.com/Autumn-27/artex/db"
	"github.com/Autumn-27/artex/internal/sandbox"
)

func shodanRow() *db.MCPServer {
	return &db.MCPServer{Name: shodanMCPName, Transport: "stdio", Command: "python3",
		Args: json.RawMessage(`["-B","` + shodanMCPScript + `"]`), Env: json.RawMessage(`{"SHODAN_API_KEY":""}`)}
}

// The task target is set on purpose: the server must still start in the control
// plane, from the embedded script, with its state under the data directory.
func TestShodanMCPRunsInControlPlane(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("requires python3")
	}
	dataDir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	ctx = sandbox.WithTarget(ctx, sandbox.Target{Scope: sandbox.ScopeTask, OwnerID: "t1"})
	cl, err := connectMCP(ctx, shodanRow(), "/nonexistent/workspace", dataDir)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer cl.Close()
	tools, err := cl.Tools(ctx)
	if err != nil {
		t.Fatalf("tools: %v", err)
	}
	var names []string
	for _, tool := range tools {
		names = append(names, tool.Name())
	}
	if !contains(names, "mcp__shodan-lookup__lookup_domain") {
		t.Fatalf("tools = %v", names)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "shodan-lookup")); err != nil {
		t.Fatalf("state dir: %v", err)
	}
}

func TestIsBuiltinShodanMCP(t *testing.T) {
	if !isBuiltinShodanMCP(shodanMCPName, []string{"-B", shodanMCPScript}) {
		t.Fatal("shipped row not recognised")
	}
	if isBuiltinShodanMCP(shodanMCPName, []string{"/opt/mine.py"}) || isBuiltinShodanMCP("other", []string{shodanMCPScript}) {
		t.Fatal("custom row must not run in the control plane")
	}
}

func TestShodanMCPEnvFiltersRow(t *testing.T) {
	got := shodanMCPEnv([]string{"PATH=/bin", "ARTEX_PG_DSN=secret"}, map[string]string{
		"SHODAN_API_KEY": "k", "SHODAN_STATE_DIR": "/etc", "LD_PRELOAD": "/x.so",
	}, "/data/shodan-lookup")
	joined := strings.Join(got, "\n")
	for _, bad := range []string{"LD_PRELOAD", "ARTEX_PG_DSN", "SHODAN_STATE_DIR=/etc"} {
		if strings.Contains(joined, bad) {
			t.Errorf("env leaks %s: %v", bad, got)
		}
	}
	for _, want := range []string{"PATH=/bin", "SHODAN_API_KEY=k", "SHODAN_STATE_DIR=/data/shodan-lookup"} {
		if !contains(got, want) {
			t.Errorf("env lacks %s: %v", want, got)
		}
	}
}

func TestAddBrowserCtlEnv(t *testing.T) {
	row := map[string]string{"X": "1"}
	got := addBrowserCtlEnv(row, "http://172.30.0.1:8788")
	if got["ARTEX_BROWSER_PROXY"] != "http://172.30.0.1:8788" || got["NO_PROXY"] != "127.0.0.1,localhost" || got["X"] != "1" {
		t.Fatalf("env = %v", got)
	}
	if len(row) != 1 {
		t.Fatal("input map was modified")
	}
	if got := addBrowserCtlEnv(map[string]string{"ARTEX_BROWSER_PROXY": "http://mine"}, "http://p"); got["ARTEX_BROWSER_PROXY"] != "http://mine" {
		t.Fatalf("operator proxy overwritten: %v", got)
	}
}

func openPromptTestDB(t *testing.T) *db.DB {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("ARTEX_PG_DSN"))
	if dsn == "" {
		t.Skip("requires isolated ARTEX_PG_DSN")
	}
	pg, err := db.Open(dsn)
	if err != nil {
		t.Fatalf("open pg: %v", err)
	}
	t.Cleanup(func() { _ = pg.Close() })
	return pg
}

func TestSyncDefaultPrompt(t *testing.T) {
	pg := openPromptTestDB(t)
	s := &Server{m: &Manager{pg: pg}}
	const setting = "worker_prompt_default_sha256"
	tmpl := agent.BuiltinPromptSeeds()["worker"]
	a, err := pg.GetAgentByKey("worker")
	if err != nil || a == nil {
		t.Fatalf("worker agent: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pg.ResetPromptToDefault(a.ID, tmpl)
		_ = pg.SetSetting(setting, promptHash(tmpl))
	})
	for _, tc := range []struct{ name, last, current, want string }{
		{"legacy db stuck behind the old flag", "", "old default", tmpl},
		{"untouched previous default", promptHash("previous default"), "previous default", tmpl},
		{"hand-edited prompt", promptHash("previous default"), "my own prompt", "my own prompt"},
		{"already synced, later edited", promptHash(tmpl), "my own prompt", "my own prompt"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := pg.SetSetting("worker_prompt_attack_orchestration_v1", "true"); err != nil {
				t.Fatal(err)
			}
			if err := pg.SetSetting(setting, tc.last); err != nil {
				t.Fatal(err)
			}
			before, err := pg.SavePrompt(a.ID, tc.current, "test", "test")
			if err != nil {
				t.Fatal(err)
			}
			s.syncDefaultPrompt("worker")
			s.syncDefaultPrompt("worker") // a restart must not add another version
			got, err := pg.CurrentPrompt(a.ID)
			if err != nil || got != tc.want {
				t.Fatalf("current prompt = %.40q (err %v), want %.40q", got, err, tc.want)
			}
			if stored, _, _ := pg.GetSetting(setting); stored != promptHash(tmpl) {
				t.Fatalf("stored hash = %q", stored)
			}
			next, err := pg.SavePrompt(a.ID, "probe", "test", "test")
			if err != nil {
				t.Fatal(err)
			}
			wantNext := before + 1
			if tc.want != tc.current {
				wantNext++
			}
			if next != wantNext {
				t.Fatalf("next version = %d, want %d", next, wantNext)
			}
		})
	}
}

func TestBrowserCtlSeeded(t *testing.T) {
	pg := openPromptTestDB(t)
	servers, err := pg.ListMCP()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, m := range servers {
		if m.Name == browserCtlMCPName {
			found = m.Enabled && contains(jsonStrSlice(m.Args), browserCtlScript)
		}
	}
	if !found {
		t.Fatal("browser-ctl MCP is not seeded and enabled")
	}
	a, err := pg.GetAgentByKey("worker")
	if err != nil || a == nil {
		t.Fatalf("worker agent: %v", err)
	}
	names, err := pg.AgentSkillNames(a.ID)
	if err != nil || !contains(names, "browser-ctl") {
		t.Fatalf("worker skills = %v (err %v)", names, err)
	}
}
