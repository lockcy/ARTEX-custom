//go:build !windows

package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/Autumn-27/artex/internal/sandbox"
	"github.com/Autumn-27/artex/internal/toolguard"
	actool "github.com/Autumn-27/norma/tool"
)

// realPythonRunner stands for the runner: it runs the argv of a request on this
// host, with the environment the runner builds and nothing of the test's own, and
// reads the output to its end as the runner does.
type realPythonRunner struct {
	t    *testing.T
	root string // /workspace
	mu   sync.Mutex
	reqs []sandbox.ExecSpec
}

var pyFixtureSeq atomic.Int64

// pySandboxDispatcher routes sandbox exec calls by taskID to per-fixture
// realPythonRunners so subtests inside a non-parallel parent test can run in
// parallel without mutating the process-wide sandbox executor concurrently.
type pySandboxDispatcher struct {
	mu      sync.RWMutex
	runners map[string]*realPythonRunner
}

func (d *pySandboxDispatcher) register(taskID string, r *realPythonRunner) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.runners == nil {
		d.runners = map[string]*realPythonRunner{}
	}
	d.runners[taskID] = r
}

func (d *pySandboxDispatcher) unregister(taskID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.runners, taskID)
}

func (d *pySandboxDispatcher) Exec(ctx context.Context, workDir string, spec sandbox.ExecSpec) (sandbox.ExecResult, error) {
	taskID := pyExecTaskID(ctx)
	d.mu.RLock()
	r := d.runners[taskID]
	d.mu.RUnlock()
	if r == nil {
		return sandbox.ExecResult{}, fmt.Errorf("unexpected task %q in pySandboxDispatcher", taskID)
	}
	return r.Exec(ctx, workDir, spec)
}

func (r *realPythonRunner) Exec(ctx context.Context, workDir string, spec sandbox.ExecSpec) (sandbox.ExecResult, error) {
	cmd := exec.Command(spec.Cmd[0], spec.Cmd[1:]...)
	cmd.Dir = workDir
	cmd.Env = append([]string{"PATH=" + os.Getenv("PATH"), "HOME=" + r.root, "NO_PROXY=127.0.0.99"}, spec.Env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	cmd.WaitDelay = 3 * time.Second // an inherited pipe fails the test, it does not hang it
	if err := cmd.Start(); err != nil {
		return sandbox.ExecResult{ExitCode: -1}, err
	}
	r.mu.Lock()
	r.reqs = append(r.reqs, spec)
	r.mu.Unlock()
	timer := time.AfterFunc(spec.Timeout, func() {
		r.t.Error("the timeout of the sandbox was reached")
		_ = cmd.Process.Kill()
	})
	defer timer.Stop()
	stop := context.AfterFunc(ctx, func() { _ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM) })
	defer stop()
	err := cmd.Wait()
	if errors.Is(err, exec.ErrWaitDelay) {
		r.t.Error("a process that outlives the command holds its output open")
	}
	return sandbox.ExecResult{Output: out.String(), ExitCode: cmd.ProcessState.ExitCode(), Err: err}, nil
}

// pyFixture is a task whose workers call py_exec.
type pyFixture struct {
	t          *testing.T
	sandbox    bool
	id         string
	dir        string // the task directory
	life       context.Context
	end        context.CancelFunc
	runner     *realPythonRunner
	dispatcher *pySandboxDispatcher
	env        []string
}

func (f *pyFixture) newPeer() *pyFixture {
	f.t.Helper()
	if f.dispatcher != nil || !f.sandbox {
		return newPyFixtureIsolated(f.t, f.sandbox, false, f.dispatcher)
	}
	return newPyFixture(f.t, f.sandbox)
}

func newPyFixture(t *testing.T, inSandbox bool) *pyFixture {
	t.Helper()
	return newPyFixtureIsolated(t, inSandbox, true, nil)
}

// newPyFixtureIsolated creates a pyFixture. When setGlobals is false (for
// parallel subtests under a non-parallel parent that already installed the
// process-wide sandbox executor or local python command), sandbox fixtures
// register with dispatcher instead of mutating process-wide globals.
func newPyFixtureIsolated(t *testing.T, inSandbox, setGlobals bool, dispatcher *pySandboxDispatcher) *pyFixture {
	t.Helper()
	if inSandbox && runtime.GOOS != "linux" {
		t.Skip("sandbox py_exec fixture requires Linux /proc and SO_PEERCRED")
	}
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	seq := pyFixtureSeq.Add(1)
	f := &pyFixture{
		t:          t,
		sandbox:    inSandbox,
		id:         strconv.FormatInt(1_000_000_000+seq*1_000_000+rand.Int64N(1_000_000), 10),
		dispatcher: dispatcher,
	}
	f.dir = filepath.Join(t.TempDir(), "tasks", f.id)
	for _, d := range []string{"i1", "i2", "shared"} {
		if err := os.MkdirAll(filepath.Join(f.dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if setGlobals {
		restorePySandbox(t)
	}
	if inSandbox {
		f.runner = &realPythonRunner{t: t, root: f.dir}
		if dispatcher != nil {
			dispatcher.register(f.id, f.runner)
			t.Cleanup(func() { dispatcher.unregister(f.id) })
		} else {
			usePySandbox(f.runner.Exec)
		}
		t.Cleanup(func() {
			for _, pid := range f.servers() {
				_ = syscall.Kill(-pid, syscall.SIGKILL)
			}
			_ = os.RemoveAll("/tmp/artex-py-" + f.id)
		})
	} else if setGlobals {
		usePySandbox(nil)
	}
	f.newLife()
	t.Cleanup(func() { f.end(); ClosePyExecSessions(f.id) })
	return f
}

func (f *pyFixture) newLife() { f.life, f.end = context.WithCancel(context.Background()) }

// servers lists the interpreters of the task in the "container".
func (f *pyFixture) servers() []int {
	var pids []int
	files, _ := filepath.Glob("/proc/[0-9]*/cmdline")
	for _, file := range files {
		if b, _ := os.ReadFile(file); bytes.Contains(b, []byte("\x00serve\x00/tmp/artex-py-"+f.id+"/")) {
			pid, _ := strconv.Atoi(filepath.Base(filepath.Dir(file)))
			pids = append(pids, pid)
		}
	}
	return pids
}

// ctx is the context of a worker of the task that works on the intent.
func (f *pyFixture) ctx(intent int64) context.Context {
	id, _ := strconv.ParseInt(f.id, 10, 64)
	ctx := WithRunInfo(WithTaskLifetime(f.life, f.life), RunInfo{TaskID: id, IntentID: intent})
	return ctx
}

func restorePySandbox(t *testing.T) {
	in, run, python := pyInSandbox, pySandboxExec, pyExecPython
	t.Cleanup(func() { pyInSandbox, pySandboxExec, pyExecPython = in, run, python })
}

// usePySandbox makes run the container; nil runs the interpreters on the host.
func usePySandbox(run func(context.Context, string, sandbox.ExecSpec) (sandbox.ExecResult, error)) {
	pyInSandbox = func() bool { return run != nil }
	pySandboxExec = run
}

// deadDaemon is a process that has ended, so that a kill hits nothing.
func deadDaemon(t *testing.T) *toolguard.Daemon {
	t.Helper()
	d, err := toolguard.StartDaemon(toolguard.Config{}, exec.Command("true"))
	if err != nil {
		t.Fatal(err)
	}
	<-d.Done()
	return d
}

type pyArgs map[string]any

func (f *pyFixture) callCtx(ctx context.Context, intent int64, args pyArgs) actool.Result {
	f.t.Helper()
	in, err := json.Marshal(args)
	if err != nil {
		f.t.Fatal(err)
	}
	tc := &actool.ToolContext{WorkingDir: filepath.Join(f.dir, "i"+strconv.FormatInt(intent, 10)), Env: f.env}
	res, err := PyExecTool().Call(ctx, in, tc)
	if err != nil {
		f.t.Fatal(err)
	}
	return res
}

func (f *pyFixture) call(intent int64, args pyArgs) actool.Result {
	f.t.Helper()
	return f.callCtx(f.ctx(intent), intent, args)
}

// ok runs code that must succeed and returns the output.
func (f *pyFixture) ok(code string) string {
	f.t.Helper()
	res := f.call(1, pyArgs{"code": code})
	if res.IsError {
		f.t.Fatalf("%s\nfailed: %s", code, res.Flatten())
	}
	return res.Flatten()
}

func (f *pyFixture) pid(session string) int {
	f.t.Helper()
	res := f.call(1, pyArgs{"code": "import os; print(os.getpid())", "session": session})
	pid, err := strconv.Atoi(strings.TrimSpace(strings.SplitN(res.Flatten(), "\n", 2)[0]))
	if err != nil {
		f.t.Fatalf("no pid in %q", res.Flatten())
	}
	return pid
}

// newPyNote ends the first output of an interpreter.
func newPyNote(session string) string {
	return "\n\n[new interpreter: session \"" + session + "\" holds nothing of earlier calls]"
}

func wantIn(t *testing.T, what, got string, parts ...string) {
	t.Helper()
	for _, p := range parts {
		if !strings.Contains(got, p) {
			t.Fatalf("%s: want %q in:\n%s", what, p, got)
		}
	}
}

// pidErr starts or queries session without calling t.Fatal so it is safe to
// invoke from worker goroutines inside a test.
func (f *pyFixture) pidErr(session string) (int, error) {
	in, err := json.Marshal(pyArgs{"code": "import os; print(os.getpid())", "session": session})
	if err != nil {
		return 0, err
	}
	tc := &actool.ToolContext{WorkingDir: filepath.Join(f.dir, "i1"), Env: f.env}
	res, err := PyExecTool().Call(f.ctx(1), in, tc)
	if err != nil {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(strings.SplitN(res.Flatten(), "\n", 2)[0]))
	if err != nil {
		return 0, fmt.Errorf("no pid in %q", res.Flatten())
	}
	return pid, nil
}

func waitGone(t *testing.T, pid int) {
	t.Helper()
	for range 500 {
		stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if err != nil || bytes.Contains(stat, []byte(") Z ")) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("process %d is still there", pid)
}

// The two transports run the same interpreter, so they are held to the same table.
func bothPyTransports(t *testing.T, run func(t *testing.T, f *pyFixture)) {
	for _, inSandbox := range []bool{false, true} {
		name := map[bool]string{false: "local", true: "sandbox"}[inSandbox]
		t.Run(name, func(t *testing.T) { run(t, newPyFixture(t, inSandbox)) })
	}
}

type pyTransportCase struct {
	name string
	run  func(t *testing.T, f *pyFixture)
}

// pyTransportCases lists all dual-transport py_exec tests that need no custom
// process-wide globals beyond the standard local python3 command or sandbox
// dispatcher, ordered roughly longest-first so parallel runs minimize tail time.
var pyTransportCases = []pyTransportCase{
	{"HostileStreams", pyExecTestHostileStreams},
	{"ForgedStatus", pyExecTestForgedStatus},
	{"TimeoutStopsTheInterpreterAndTheNextCallIsClean", pyExecTestTimeoutStopsTheInterpreterAndTheNextCallIsClean},
	{"InterpreterStaysInItsGroup", pyExecTestInterpreterStaysInItsGroup},
	{"InterpreterEndsItself", pyExecTestInterpreterEndsItself},
	{"ErrorsKeepTheInterpreter", pyExecTestErrorsKeepTheInterpreter},
	{"SessionCap", pyExecTestSessionCap},
	{"ForkedChild", pyExecTestForkedChild},
	{"OutputBelongsToItsCall", pyExecTestOutputBelongsToItsCall},
	{"KeepsState", pyExecTestKeepsState},
	{"Reset", pyExecTestReset},
	{"WarnsOnce", pyExecTestWarnsOnce},
	{"CompilesUnderTheLimitsOfTheSession", pyExecTestCompilesUnderTheLimitsOfTheSession},
	{"OutputIsBounded", pyExecTestOutputIsBounded},
	{"ValidatesItsInput", pyExecTestValidatesItsInput},
	{"ChildDescriptors", pyExecTestChildDescriptors},
	{"SyntaxErrorAtRunTime", pyExecTestSyntaxErrorAtRunTime},
	{"CommandLine", pyExecTestCommandLine},
}

// TestPyExecLocalSuite runs all isolated local-transport py_exec tests in
// parallel under one non-parallel parent so process-wide SetSandboxExecutor and
// SetPyExecCommand are set once with zero interference with other package tests.
func TestPyExecLocalSuite(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	restorePySandbox(t)
	usePySandbox(nil)

	t.Run("BadCode", func(t *testing.T) {
		t.Parallel()
		pyExecTestBadCode(t, false, nil)
	})
	for _, tc := range pyTransportCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			tc.run(t, newPyFixtureIsolated(t, false, false, nil))
		})
	}
	t.Run("EndsWithTheTask", func(t *testing.T) {
		t.Parallel()
		pyExecTestEndsWithTheTask(t)
	})
	t.Run("CancelledCall", func(t *testing.T) {
		t.Parallel()
		pyExecTestCancelledCall(t, newPyFixtureIsolated(t, false, false, nil))
	})
	t.Run("ResumeBeforeTheOldLifetimeIsClosed", func(t *testing.T) {
		t.Parallel()
		pyExecTestResumeBeforeTheOldLifetimeIsClosed(t, newPyFixtureIsolated(t, false, false, nil))
	})
	t.Run("StartIsRefusedOnceTheTaskIsClosed", func(t *testing.T) {
		t.Parallel()
		pyExecTestStartIsRefusedOnceTheTaskIsClosed(t, newPyFixtureIsolated(t, false, false, nil))
	})
}

// TestPyExecSandboxSuite runs all isolated sandbox-transport py_exec tests in
// parallel under one non-parallel parent using a taskID-routed dispatcher so
// process-wide SetSandboxExecutor is set once without racing other package tests.
func TestPyExecSandboxSuite(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("sandbox py_exec fixture requires Linux /proc and SO_PEERCRED")
	}
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	restorePySandbox(t)
	dispatcher := &pySandboxDispatcher{}
	usePySandbox(dispatcher.Exec)

	// Schedule the fixed 2s-socket-timeout test first so its wait overlaps all
	// CPU-bound sandbox subtests even on 4-core CI runners.
	t.Run("SandboxEmptiedTmp", func(t *testing.T) {
		t.Parallel()
		pyExecTestSandboxEmptiedTmp(t, newPyFixtureIsolated(t, true, false, dispatcher))
	})
	t.Run("BadCode", func(t *testing.T) {
		t.Parallel()
		pyExecTestBadCode(t, true, dispatcher)
	})
	for _, tc := range pyTransportCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			tc.run(t, newPyFixtureIsolated(t, true, false, dispatcher))
		})
	}
	t.Run("SandboxDeadServers", func(t *testing.T) {
		t.Parallel()
		pyExecTestSandboxDeadServers(t, newPyFixtureIsolated(t, true, false, dispatcher))
	})
	t.Run("RunnerRequest", func(t *testing.T) {
		t.Parallel()
		pyExecTestRunnerRequest(t, newPyFixtureIsolated(t, true, false, dispatcher))
	})
	t.Run("SandboxCallAfterTheEnd", func(t *testing.T) {
		t.Parallel()
		pyExecTestSandboxCallAfterTheEnd(t, newPyFixtureIsolated(t, true, false, dispatcher))
	})
}

func pyExecTestKeepsState(t *testing.T, f *pyFixture) {
	// A file of the work directory can be imported and shadows nothing.
	for name, text := range map[string]string{"mine.py": "value = 7", "json.py": "raise SystemExit('shadowed')", "queue.py": "raise SystemExit('shadowed')"} {
		if err := os.WriteFile(filepath.Join(f.dir, "i1", name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if out := f.ok("import secrets, mine, queue\nx = 41\ndef inc(n):\n    return n + mine.value\n"); out != "(the code printed nothing)"+newPyNote("default") {
		t.Fatalf("silent call: %q", out)
	}
	if out := f.ok("print(inc(x), json.dumps([1]), re.escape('.'), base64.b64encode(b'a'), hashlib.md5(b'').hexdigest()[:4], urllib.parse.quote(' '))"); out != "48 [1] \\. b'YQ==' d41d %20\n" {
		t.Fatalf("state or preload lost: %q", out)
	}
	out := f.ok("import os; print(os.getcwd()); print(SHARED_DIR); (SHARED_DIR / 'a').write_text('b'); print(__name__, open(0).read() == '')")
	wantIn(t, "directories", out, f.dir+"/i1\n"+f.dir+"/shared\n", "__main__ True")
	if b, _ := os.ReadFile(filepath.Join(f.dir, "shared", "a")); string(b) != "b" {
		t.Fatal("SHARED_DIR is not the shared directory of the task")
	}
	// Another session has its own names; pickling finds classes of the session.
	if res := f.call(1, pyArgs{"code": "print('x' in globals())", "session": "other"}); res.Flatten() != "False\n"+newPyNote("other") {
		t.Fatalf("sessions share names: %q", res.Flatten())
	}
	if out := f.ok("import pickle\nclass C: pass\nprint(type(pickle.loads(pickle.dumps(C()))) is C)"); out != "True\n" {
		t.Fatalf("pickle: %q", out)
	}
}

func pyExecTestReset(t *testing.T, f *pyFixture) {
	f.ok("x = 1")
	old := f.pid("default")
	res := f.call(1, pyArgs{"code": "print('x' in globals())", "reset": true})
	if res.Flatten() != "False\n" {
		t.Fatalf("reset kept the names or adds a notice: %q", res.Flatten())
	}
	waitGone(t, old)
}

func pyExecTestTimeoutStopsTheInterpreterAndTheNextCallIsClean(t *testing.T, f *pyFixture) {
	first := f.ok("import os; x = 1; print(os.getpid())")
	pid, err := strconv.Atoi(strings.TrimSpace(strings.SplitN(first, "\n", 2)[0]))
	if err != nil {
		t.Fatalf("no pid in %q", first)
	}
	start := time.Now()
	res := f.call(1, pyArgs{"code": "import signal, subprocess, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nb = subprocess.Popen(['sleep', '300'])\nprint('child', b.pid, end=' ')\nwhile True: time.sleep(0.01)", "timeout_ms": 400})
	if took := time.Since(start); took > 10*time.Second {
		t.Fatalf("the timeout took %s", took)
	}
	out := res.Flatten()
	wantIn(t, "timeout", out, "child ", "timed out after 400 ms", "variables are lost")
	if !res.IsError {
		t.Fatal("a timeout is no success")
	}
	waitGone(t, pid)
	child, _ := strconv.Atoi(strings.Fields(out)[1])
	waitGone(t, child)
	if out := f.ok("print('x' in globals())"); out != "False\n"+newPyNote("default") {
		t.Fatalf("after the timeout: %q", out)
	}
	if out := f.ok("print('again')"); out != "again\n" {
		t.Fatalf("the notice is repeated: %q", out)
	}
}

func pyExecTestErrorsKeepTheInterpreter(t *testing.T, f *pyFixture) {
	f.ok("x = 5\ndef fail():\n    return 1 / 0  # here")
	pid := f.pid("default")
	for _, tc := range []struct {
		code  string
		isErr bool
		want  []string
	}{
		{"print('before')\nfail()", true, []string{"before\nTraceback", "return 1 / 0  # here", "ZeroDivisionError", "[exit code 1]"}},
		{"def broken(:", true, []string{"SyntaxError", "[exit code 1]"}},
		{"import sys\nsys.exit()", false, []string{"(the code printed nothing)"}},
		{"import sys\nsys.exit(3)", true, []string{"[exit code 3]"}},
		{"import sys\nsys.exit(1 << 63)", true, []string{"[exit code 1]"}},
		{"import sys\nsys.exit(-(1 << 63) - 1)", true, []string{"[exit code 1]"}},
		{"raise SystemExit('no luck')", true, []string{"no luck", "[exit code 1]"}},
		{"raise KeyboardInterrupt", true, []string{"KeyboardInterrupt", "[exit code 1]"}},
	} {
		res := f.call(1, pyArgs{"code": tc.code})
		if res.IsError != tc.isErr {
			t.Errorf("%q: IsError = %v: %s", tc.code, res.IsError, res.Flatten())
		}
		wantIn(t, tc.code, res.Flatten(), tc.want...)
		if strings.Contains(res.Flatten(), "in interpret") {
			t.Errorf("%q shows a frame of the harness: %s", tc.code, res.Flatten())
		}
	}
	if out := f.ok("print(x)"); out != "5\n" || f.pid("default") != pid {
		t.Fatalf("an exception cost the state: %q", out)
	}
}

// Code that does not compile gives the same answer from a running interpreter, before
// the first one starts and before a reset, and costs nothing in all three.
func pyExecTestBadCode(t *testing.T, inSandbox bool, dispatcher *pySandboxDispatcher) {
	const after = "\nNothing was run; the session and its variables are unchanged.\n\n\n[exit code 1]"
	long := strings.Repeat("a", 150)
	cases := []struct{ name, code, want, tail string }{
		{"parser", "x = 0\ndef broken(:", "SyntaxError at line 2, column 12: invalid syntax\n    def broken(:\n               ^", ""},
		{"only the compiler refuses it", "x = 0\nif x:\n  return", "SyntaxError at line 3, column 3: 'return' outside function\n      return\n      ^", ""},
		{"its column counts bytes", "\u00e9 = '\u00e9\u00e9'; return 1", "SyntaxError at line 1, column 11: 'return' outside function\n    \u00e9 = '\u00e9\u00e9'; return 1\n              ^", ""},
		{"every line end counts", "a = 1\r\nb = '\x0c\u2028'\rreturn", "SyntaxError at line 3, column 1: 'return' outside function\n    return\n    ^", ""},
		// Python 3.9 reports "expected an indented block"; 3.10+ adds "after 'if' statement on line 1".
		{"indentation", "if 1:\nx = 0", "IndentationError at line 2, column 1: expected an indented block", "\n    x = 0\n    ^"},
		{"tab", "if 1:\n        x = 0\n\tb = 2", "TabError at line 3, column ", ""},
		{"control character", "x = 0 \x1b[2J", "SyntaxError at line 1, column 7: invalid non-printable character U+001B\n    x = 0 \\x1b[2J\n          ^", ""},
		{"long line", long + " = " + long + " 1 " + long, "SyntaxError at line 1, column ", ""},
		{"long reason", "def f():\n    " + strings.Repeat("b", 1000) + " = 1\n    global " + strings.Repeat("b", 1000), "SyntaxError at line 3, column 5: name 'bbb", ""},
		{"no line", strings.Repeat("-", 60000) + "1", "MemoryError: ", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := newPyFixtureIsolated(t, inSandbox, false, dispatcher)
			first := f.ok("import os; x = 5; print(os.getpid())")
			pid, err := strconv.Atoi(strings.TrimSpace(strings.SplitN(first, "\n", 2)[0]))
			if err != nil {
				t.Fatalf("no pid in %q", first)
			}
			for how, args := range map[string]pyArgs{"running": {}, "first": {"session": "new"}, "reset": {"reset": true}} {
				args["code"] = tc.code
				res := f.call(1, args)
				out := res.Flatten()
				if !res.IsError || !strings.HasPrefix(out, tc.want) || !strings.HasSuffix(out, tc.tail+after) || len(out) > 700 || strings.Contains(out, ": \n") {
					t.Errorf("%s, %s: IsError %v, %d bytes: %q", tc.name, how, res.IsError, len(out), out)
				}
				if strings.HasSuffix(tc.want, "^") && out != tc.want+after {
					t.Errorf("%s, %s: %q", tc.name, how, out)
				}
			}
			if out := f.ok("print(x, os.getpid())"); out != fmt.Sprintf("5 %d\n", pid) {
				t.Fatalf("%s cost the state: %q (want pid %d)", tc.name, out, pid)
			}
			if f.sandbox && len(f.servers()) != 1 {
				t.Fatalf("%s: %d interpreters", tc.name, len(f.servers()))
			}
		})
	}
	t.Run("names_not_reserved", func(t *testing.T) {
		t.Parallel()
		f := newPyFixtureIsolated(t, inSandbox, false, dispatcher)
		f.ok("x = 5")
		// Refused first call must not reserve the session name.
		if res := f.call(1, pyArgs{"code": "return", "session": "new"}); !res.IsError || !strings.HasSuffix(res.Flatten(), after) {
			t.Errorf("refused first call: %q", res.Flatten())
		}
		// Nor does it start the successor of an interpreter that has ended.
		f.call(1, pyArgs{"code": "import os; os._exit(0)", "session": "gone"})
		if out := f.call(1, pyArgs{"code": "return", "session": "gone"}).Flatten(); out != "SyntaxError at line 1, column 1: 'return' outside function\n    return\n    ^"+after {
			t.Errorf("after the end of the interpreter: %q", out)
		}
		// The refused calls have used up no name either.
		for _, sname := range []string{"a", "gone", "new"} {
			if out := f.call(1, pyArgs{"code": "print(1)", "session": sname}).Flatten(); out != "1\n"+newPyNote(sname) {
				t.Fatalf("session %s: %q", sname, out)
			}
		}
	})
	t.Run("formatting", func(t *testing.T) {
		t.Parallel()
		f := newPyFixtureIsolated(t, inSandbox, false, dispatcher)
		f.ok("x = 5")
		// A long line is cut around the column.
		out := f.call(1, pyArgs{"code": "x = [" + strings.Repeat("1, ", 100) + "2 3 " + strings.Repeat(", 4", 100) + "]"}).Flatten()
		line, caret, _ := strings.Cut(strings.SplitN(out, "\n", 2)[1], "\n")
		at := strings.Index(caret, "^")
		if !strings.HasPrefix(line, "    ...") || len(line) != 4+3+200 || at != 4+3+100 || line[at:at+3] != "2 3" {
			t.Errorf("a long line: %q", out)
		}
		// Python 3.11 counts the columns of an f-string in the part it shows.
		out = f.call(1, pyArgs{"code": "f'{a b}'"}).Flatten()
		_, out, _ = strings.Cut(out, "\n")
		line, caret, _ = strings.Cut(out, "\n")
		if at := strings.Index(caret, "^"); at < 0 || !strings.HasPrefix(line[at:], "a b") {
			t.Errorf("an f-string: %q", out)
		}
		// Whether this is too deep depends on the version.
		if res := f.call(1, pyArgs{"code": "if 0: a" + strings.Repeat(".b", 20000)}); res.IsError && !strings.HasPrefix(res.Flatten(), "RecursionError: ") {
			t.Errorf("deep code: %.300q", res.Flatten())
		}
	})
}

// What only the running code can find out stays an exception of that code.
func pyExecTestSyntaxErrorAtRunTime(t *testing.T, f *pyFixture) {
	res := f.call(1, pyArgs{"code": "print('ran')\neval('1 +')"})
	wantIn(t, "eval", res.Flatten(), "ran\nTraceback", "SyntaxError: ", "[exit code 1]")
	if !res.IsError || strings.Contains(res.Flatten(), "Nothing was run") {
		t.Fatalf("IsError %v: %q", res.IsError, res.Flatten())
	}
}

// A check before the start must not double the warnings.
func pyExecTestWarnsOnce(t *testing.T, f *pyFixture) {
	// Newer Pythons show the same warning only once per interpreter.
	for i, args := range []pyArgs{{}, {}, {"reset": true}} {
		args["code"] = "print(1 is 1)"
		n := 0
		res := f.call(1, args)
		if n = strings.Count(res.Flatten(), "SyntaxWarning"); res.IsError || n > 1 || n == 0 && i != 1 {
			t.Errorf("%v: %q", args, res.Flatten())
		}
	}
}

// A session can raise the limits of the compiler, so its own interpreter decides
// what is too much for it. A reset takes the limits back.
func pyExecTestCompilesUnderTheLimitsOfTheSession(t *testing.T, f *pyFixture) {
	code := "n = " + strings.Repeat("7", 5000) + "\nprint(n % 10)"
	f.ok("import sys\nsys.set_int_max_str_digits(0)")
	if out := f.ok(code); out != "7\n" {
		t.Fatalf("%q", out)
	}
	res := f.call(1, pyArgs{"code": code, "reset": true})
	if !res.IsError {
		t.Fatalf("a clean interpreter accepts it: %q", res.Flatten())
	}
	// Python gives no column here.
	wantIn(t, "reset", res.Flatten(), "SyntaxError at line 1: Exceeds the limit", "777\nNothing was run")
	if out := f.ok("print(n % 10)"); out != "7\n" {
		t.Fatalf("the refused reset cost the state: %q", out)
	}
}

// The local check is a help. When it does not work the interpreter decides.
func TestPyExecLocalCheck(t *testing.T) {
	f := newPyFixture(t, false)
	var checker []string
	var seen [][]string
	command := localPyExecCommand
	t.Cleanup(func() { localPyExecCommand = command })
	localPyExecCommand = func(args ...string) ([]string, error) {
		seen = append(seen, args)
		if args[len(args)-1] == "check" && checker != nil {
			return checker, nil
		}
		return command(args...)
	}
	// Python 3.9 reports "unexpected EOF while parsing"; 3.10+ reports "'(' was never closed".
	res := f.call(1, pyArgs{"code": "secret_word = ("})
	out := res.Flatten()
	if len(seen) != 2 || !res.IsError || !strings.HasPrefix(out, "SyntaxError at line 1") ||
		(!strings.Contains(out, "was never closed") && !strings.Contains(out, "unexpected EOF")) ||
		!strings.Contains(out, "Nothing was run") {
		t.Fatalf("%d commands: %q", len(seen), out)
	}
	for _, arg := range slices.Concat(seen...) {
		if strings.Contains(arg, "secret_word") || len(arg) >= 128*1024 {
			t.Errorf("an argument of %d bytes: %.100q", len(arg), arg)
		}
	}
	pyExecMu.Lock()
	opened := pyTasks[f.id]
	pyExecMu.Unlock()
	if opened != nil {
		t.Error("bad code opened a session")
	}
	for _, checker = range [][]string{{"false"}, {"/nowhere/python3"}, {"echo", "no JSON"}} {
		if out := f.call(1, pyArgs{"code": "print(1)", "reset": true}).Flatten(); out != "1\n" {
			t.Errorf("%v: %q", checker, out)
		}
		if out := f.call(1, pyArgs{"code": "def broken(:", "reset": true}).Flatten(); !strings.HasPrefix(out, "SyntaxError at line 1, column 12: ") {
			t.Errorf("%v: %q", checker, out)
		}
	}
	// An error of the whole code, which has no line.
	checker = nil
	if out := checkPyExecCode(f.ctx(1), "a\x00"); !strings.Contains(out, "Error: source code string cannot contain null bytes\nNothing was run") {
		t.Errorf("%q", out)
	}
	// A check that hangs ends with the call.
	checker = []string{"sleep", "60"}
	ctx, cancel := context.WithCancel(f.ctx(1))
	time.AfterFunc(150*time.Millisecond, cancel)
	start := time.Now()
	res = f.callCtx(ctx, 1, pyArgs{"code": "print(1)", "session": "other"})
	if took := time.Since(start); took > 5*time.Second || !res.IsError || !strings.Contains(res.Flatten(), "the task has stopped") {
		t.Errorf("after %s: %q", took, res.Flatten())
	}
	// A running interpreter needs none.
	seen = nil
	if out := f.ok("print(2)"); out != "2\n" || len(seen) != 1 {
		t.Errorf("%d commands: %q", len(seen), out)
	}
}

func pyExecTestInterpreterEndsItself(t *testing.T, f *pyFixture) {
	// The first child keeps the output open after the interpreter is dead.
	start := time.Now()
	res := f.call(1, pyArgs{"code": "import os, subprocess\nsubprocess.Popen(['sleep', '5'], start_new_session=True)\nprint(subprocess.Popen(['sleep', '60']).pid, 'last words')\nos._exit(0)"})
	if took := time.Since(start); took > 15*time.Second {
		t.Fatalf("the end was seen after %s", took)
	}
	wantIn(t, "os._exit", res.Flatten(), "last words", "the interpreter ended")
	if !res.IsError {
		t.Fatal("the end of the interpreter is no success")
	}
	child, _ := strconv.Atoi(strings.Fields(res.Flatten())[0])
	waitGone(t, child)
	// It can also end between two calls.
	out := f.ok("import os, threading\nprint(os.getpid())\nthreading.Timer(0.1, os._exit, [0]).start()")
	if !strings.HasSuffix(out, "\n"+newPyNote("default")) {
		t.Fatalf("no recovery: %q", out)
	}
	exitPID, err := strconv.Atoi(strings.TrimSuffix(out, "\n"+newPyNote("default")))
	if err != nil {
		t.Fatalf("no pid in %q", out)
	}
	waitGone(t, exitPID)
	if out := f.ok("print(2)"); out != "2\n"+newPyNote("default") {
		t.Fatalf("no recovery between two calls: %q", out)
	}
}

func pyExecTestOutputIsBounded(t *testing.T, f *pyFixture) {
	spill := t.TempDir()
	in, _ := json.Marshal(pyArgs{"code": "import sys\nfor i in range(40): print('y' * 49999)\nprint('end', file=sys.stderr)"})
	res, err := PyExecTool().Call(f.ctx(1), in, &actool.ToolContext{WorkingDir: filepath.Join(f.dir, "i1"), OutputDir: spill})
	if err != nil || res.IsError {
		t.Fatalf("%v %.300s", err, res.Flatten())
	}
	wantIn(t, "large output", res.Flatten(), "persisted-output", "[output cut at 512 KiB]")
	if n := len(res.Flatten()); n > 32000 {
		t.Fatalf("%d bytes reach the model", n)
	}
	files, _ := os.ReadDir(spill)
	if len(files) != 1 {
		t.Fatalf("%d spill files", len(files))
	}
	if fi, _ := files[0].Info(); fi.Size() != pyExecMaxOutput {
		t.Fatalf("the spill file has %d bytes", fi.Size())
	}
	if out := f.ok("print('\u00e9' * 3)"); out != "\u00e9\u00e9\u00e9\n" {
		t.Fatalf("the next call reads the rest: %q", out)
	}
}

// User code can do anything to the standard streams and leave processes behind.
func pyExecTestHostileStreams(t *testing.T, f *pyFixture) {
	f.ok("import os, subprocess, sys, time\nx = 9")
	pid := f.pid("default")
	for _, code := range []string{
		"sys.stdout.close(); sys.stderr = None",
		"os.close(1); os.close(2); os.close(0)",
		"n = os.open('/dev/null', os.O_WRONLY); os.dup2(n, 1); os.dup2(n, 2); print('lost')",
		"import io; sys.stdout = io.StringIO()",
		"sys.stdout.close(); 1 / 0",
		// Keeps the output of this call open and writes to it later.
		"bg = subprocess.Popen(['sh', '-c', 'sleep 1; echo late; sleep 60'])",
		"import socket; socket.setdefaulttimeout(0)",
	} {
		start := time.Now()
		f.call(1, pyArgs{"code": code})
		if took := time.Since(start); took > 8*time.Second {
			t.Fatalf("%q took %s", code, took)
		}
		if out := f.ok("print(x)"); out != "9\n" {
			t.Fatalf("after %q: %q", code, out)
		}
	}
	if f.pid("default") != pid {
		t.Fatal("the interpreter was replaced")
	}
	res := f.call(1, pyArgs{"code": "sys.stdout.close(); sys.stderr = None; 1 / 0"})
	wantIn(t, "a traceback needs no open stream", res.Flatten(), "ZeroDivisionError")
}

// A forked child that runs off the end of the code must not become a second
// interpreter on the same channel, nor answer for a dead one.
func pyExecTestForkedChild(t *testing.T, f *pyFixture) {
	out := f.ok("import os\nchild = os.fork()\nif child:\n    print('status', os.waitpid(child, 0)[1])\nelse:\n    print('child')")
	wantIn(t, "fork", out, "child\n", "status 0")
	pid := f.pid("default")
	for range 3 {
		if got := f.pid("default"); got != pid {
			t.Fatalf("pid %d answers, want %d", got, pid)
		}
	}
	// A daemon that forked off the interpreter, which then ends.
	res := f.call(1, pyArgs{"code": "import time\nr, w = os.pipe()\nif os.fork() == 0:\n    os.close(r)\n    os.setsid()\n    os.write(w, b'1')\n    os.close(w)\n    time.sleep(3)\n    os._exit(0)\nos.close(w)\nos.read(r, 1)\nos.close(r)\nos._exit(1)"})
	wantIn(t, "end with a daemon", res.Flatten(), "the interpreter ended")
	start := time.Now()
	if got := f.pid("default"); got == pid || time.Since(start) > 10*time.Second {
		t.Fatalf("pid %d answers after %s", got, time.Since(start))
	}
}

// What a call leaves in the background cannot write into the output of the next one.
func pyExecTestOutputBelongsToItsCall(t *testing.T, f *pyFixture) {
	out := f.ok("import subprocess, time\nbg = subprocess.Popen(['sh', '-c', \"trap '' PIPE; while :; do echo BG; sleep 0.01; done\"])\ntime.sleep(0.2)")
	wantIn(t, "the call that started it", out, "BG\n")
	res := f.call(2, pyArgs{"code": "time.sleep(0.2)\nprint('running', bg.poll())"})
	if !strings.HasPrefix(res.Flatten(), "running None\n\n\n[session") {
		t.Fatalf("the next call: %q", res.Flatten())
	}
}

// A kill ends the process group of the interpreter, so code must not move it to
// another one. The child holds the output open after the kill.
func pyExecTestInterpreterStaysInItsGroup(t *testing.T, f *pyFixture) {
	pid := f.pid("default")
	res := f.call(1, pyArgs{"timeout_ms": 350, "code": "import os, time\nr, w = os.pipe()\nchild = os.fork()\nif child == 0:\n    os.close(r)\n    os.setpgid(0, 0)\n    os.write(w, b'1')\n    os.close(w)\n    time.sleep(3)\n    os._exit(0)\n" +
		"os.close(w)\nos.read(r, 1)\nos.close(r)\ntry: os.setpgid(0, child)\nexcept OSError as e: print(e)\ntime.sleep(60)"})
	wantIn(t, "timeout", res.Flatten(), "timed out after 350 ms")
	waitGone(t, pid)
}

// The code can read the mark of its request and write the status line itself. It must
// not decide what only the server may say, nor make it wait for the end of the line.
func pyExecTestForgedStatus(t *testing.T, f *pyFixture) {
	pid := f.pid("default")
	forge := func(line string) string {
		return "import os, sys\nf = sys._getframe()\nwhile 'req' not in f.f_locals: f = f.f_back\n" +
			"os.write(1, b'out' + f.f_locals['req']['mark'].encode() + " + line + ")"
	}
	for line, want := range map[string]string{
		`b'{"exit": 3, "full": ["a"], "error": "no", "timeout": true, "line": 1}\n'`: "out\n\n[exit code 3]",
		`b'{no JSON\n'`:        "out",
		`b'[1]\n'`:             "out",
		`b'x' * (1024 * 1024)`: "out",
		// Goes on after its call has ended, and fails with nobody to tell.
		`b'{}\n'); import time; time.sleep(0.2); print('more'); (0`: "out",
	} {
		start := time.Now()
		res := f.call(1, pyArgs{"code": forge(line)})
		if res.Flatten() != want || time.Since(start) > 10*time.Second {
			t.Fatalf("%s: %q after %s", line, res.Flatten(), time.Since(start))
		}
		if got := f.pid("default"); got != pid {
			t.Fatalf("%s: the session was given up", line)
		}
	}
	pyExecMu.Lock()
	task := pyTasks[f.id]
	_, known := task.sessions["default"]
	pyExecMu.Unlock()
	if !known {
		t.Fatal("the server forgot the session")
	}
	// A line that never ends is given up at its limit, not at the timeout.
	if res := f.call(1, pyArgs{"timeout_ms": 5000, "code": forge("b'x' * 20000); import time; time.sleep(60); (0")}); res.Flatten() != "out" {
		t.Fatalf("a line without an end: %q", res.Flatten())
	}
}

func TestPyExecSharedSession(t *testing.T) {
	old := pyExecBusyWait
	if old != 5*time.Second {
		t.Fatalf("pyExecBusyWait production default = %s, want 5s", old)
	}
	pyExecBusyWait = 150 * time.Millisecond
	t.Cleanup(func() { pyExecBusyWait = old })
	bothPyTransports(t, func(t *testing.T, f *pyFixture) {
		res := f.call(1, pyArgs{"code": "import time\ntoken = 'abc'\n_private = 1\ndef login(): pass"})
		if strings.Contains(res.Flatten(), "last used") {
			t.Fatalf("own names are announced: %s", res.Flatten())
		}
		res = f.call(2, pyArgs{"code": "print(token); import os; print(os.getcwd())"})
		wantIn(t, "second intent", res.Flatten(), "abc\n"+f.dir+"/i2\n", "last used by intent #1", "names: login, token]")
		if out := f.call(2, pyArgs{"code": "print(1)"}).Flatten(); out != "1\n" {
			t.Fatalf("the notice is repeated: %q", out)
		}
		f.call(1, pyArgs{"session": "long", "code": "for i in range(20): globals()['v%02d' % i + 'x' * 500] = i"})
		res = f.call(2, pyArgs{"session": "long", "code": "1 / 0"})
		wantIn(t, "long names", res.Flatten(), "names: i, v00xxx", "xxx, ...]", "[exit code 1]")
		if n := len(res.Flatten()); n > 1000 {
			t.Fatalf("a notice of %d bytes", n)
		}

		flag := filepath.Join(f.dir, "shared", "running")
		release := filepath.Join(f.dir, "shared", "release")
		type bgCallResult struct {
			res actool.Result
			err error
		}
		done := make(chan bgCallResult, 1)
		bgIn, err := json.Marshal(pyArgs{"code": "(SHARED_DIR / 'running').write_text('')\nimport time\ndeadline = time.monotonic() + 10\nwhile not (SHARED_DIR / 'release').exists() and time.monotonic() < deadline:\n    time.sleep(0.01)\nprint('finished')"})
		if err != nil {
			t.Fatal(err)
		}
		bgCtx := f.ctx(1)
		bgTC := &actool.ToolContext{WorkingDir: filepath.Join(f.dir, "i1"), Env: f.env}
		go func() {
			r, callErr := PyExecTool().Call(bgCtx, bgIn, bgTC)
			done <- bgCallResult{res: r, err: callErr}
		}()
		var drainOnce sync.Once
		var bgOut bgCallResult
		waitBG := func() bgCallResult {
			drainOnce.Do(func() {
				_ = os.WriteFile(release, nil, 0o644)
				bgOut = <-done
			})
			return bgOut
		}
		t.Cleanup(func() { waitBG() })
		for range 400 {
			if _, err := os.Stat(flag); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		res = f.call(2, pyArgs{"code": "print(1)"})
		wantIn(t, "busy session", res.Flatten(), "still running code of intent #1", "another session name")
		if !res.IsError {
			t.Fatal("a busy session is no success")
		}
		if other := f.call(2, pyArgs{"code": "print(1)", "session": "mine"}).Flatten(); other != "1\n"+newPyNote("mine") {
			t.Fatalf("another session has to wait: %q", other)
		}
		bg := waitBG()
		if bg.err != nil {
			t.Fatal(bg.err)
		}
		wantIn(t, "the running call", bg.res.Flatten(), "finished")
	})
}

func pyExecTestSessionCap(t *testing.T, f *pyFixture) {
	names := []string{"a", "b", "c", "d"}
	pids := map[int]bool{}
	startRes := make([]struct {
		pid int
		err error
	}, len(names))
	var wg sync.WaitGroup
	for i, name := range names {
		wg.Add(1)
		go func(idx int, sname string) {
			defer wg.Done()
			startRes[idx].pid, startRes[idx].err = f.pidErr(sname)
		}(i, name)
	}
	wg.Wait()
	for i, r := range startRes {
		if r.err != nil {
			t.Fatalf("session %s: %v", names[i], r.err)
		}
		pids[r.pid] = true
	}
	full := func(when string) {
		t.Helper()
		res := f.call(1, pyArgs{"code": "print(1)", "session": "e"})
		if !res.IsError {
			t.Fatalf("%s: a fifth session started", when)
		}
		wantIn(t, when, res.Flatten(), "a, b, c, d", "reset: true")
	}
	full("cap")
	// Another task has its own sessions.
	other := f.newPeer()
	if out := other.ok("print(1)"); out != "1\n"+newPyNote("default") {
		t.Fatalf("the cap counts another task: %q", out)
	}
	if f.sandbox {
		// The panel forgot the task (a new run of a finished one), the container did not.
		ClosePyExecSessions(f.id)
		full("cap in the container")
		if n := len(f.servers()); n != 4 {
			t.Fatalf("%d interpreters", n)
		}
	}
	checkNames := []string{"d", "c", "b", "a"}
	checkRes := make([]struct {
		pid int
		err error
	}, len(checkNames))
	for i, name := range checkNames {
		wg.Add(1)
		go func(idx int, sname string) {
			defer wg.Done()
			checkRes[idx].pid, checkRes[idx].err = f.pidErr(sname)
		}(i, name)
	}
	wg.Wait()
	for i, r := range checkRes {
		if r.err != nil {
			t.Fatalf("session %s: %v", checkNames[i], r.err)
		}
		if !pids[r.pid] {
			t.Fatalf("session %s was replaced", checkNames[i])
		}
	}
}

// An interpreter killed from outside (pause, a new container) leaves its socket.
func pyExecTestSandboxDeadServers(t *testing.T, f *pyFixture) {
	names := []string{"a", "b", "c", "d"}
	startRes := make([]struct {
		pid int
		err error
	}, len(names))
	var wg sync.WaitGroup
	for i, name := range names {
		wg.Add(1)
		go func(idx int, sname string) {
			defer wg.Done()
			startRes[idx].pid, startRes[idx].err = f.pidErr(sname)
		}(i, name)
	}
	wg.Wait()
	for i, r := range startRes {
		if r.err != nil {
			t.Fatalf("session %s: %v", names[i], r.err)
		}
		_ = syscall.Kill(r.pid, syscall.SIGKILL)
	}
	for _, r := range startRes {
		waitGone(t, r.pid)
	}
	if out := f.call(1, pyArgs{"code": "print(1)", "session": "e"}).Flatten(); out != "1\n"+newPyNote("e") {
		t.Fatalf("dead sessions count: %q", out)
	}
	left, _ := filepath.Glob("/tmp/artex-py-" + f.id + "/*.s")
	if !slices.Equal(left, []string{"/tmp/artex-py-" + f.id + "/e.s"}) {
		t.Fatalf("sockets left: %v", left)
	}
	if fi, err := os.Stat("/tmp/artex-py-" + f.id); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("socket directory: %v %v", fi, err)
	}
}

// A worker that empties /tmp takes the sockets away. The interpreters must end then,
// with what their code started: nobody can reach, count or stop them any more.
func pyExecTestSandboxEmptiedTmp(t *testing.T, f *pyFixture) {
	old, idle := f.pid("a"), f.pid("b")
	child, err := strconv.Atoi(strings.TrimSpace(f.call(1, pyArgs{"code": "import subprocess; print(subprocess.Popen(['sleep', '60']).pid)", "session": "b"}).Flatten()))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll("/tmp/artex-py-" + f.id); err != nil {
		t.Fatal(err)
	}
	// A new interpreter takes the name of the first one before that one looks.
	next := f.pid("a")
	// The interpreter looks at its socket whatever the code did to the module.
	f.call(1, pyArgs{"code": "import socket; socket.timeout = 5", "session": "a"})
	armedAt := time.Now()
	for _, pid := range []int{old, idle, child} {
		waitGone(t, pid)
	}
	if remaining := time.Until(armedAt.Add(2400 * time.Millisecond)); remaining > 0 {
		time.Sleep(remaining)
	}
	if pid := f.pid("a"); pid != next {
		t.Fatalf("the interpreter with a socket was replaced: %d, then %d", next, pid)
	}
}

// Threads and processes that the code leaves must not use up those of the container.
func TestPyExecSandboxCrowdedContainer(t *testing.T) {
	f := newPyFixture(t, true)
	prev := pyExecPids
	if prev != "/sys/fs/cgroup/pids." {
		t.Fatalf("pyExecPids production default = %q, want %q", prev, "/sys/fs/cgroup/pids.")
	}
	pyExecPids = filepath.Join(t.TempDir(), "pids.")
	t.Cleanup(func() { pyExecPids = prev })
	const (
		threads   = "import threading\ngo = threading.Event()\nfor _ in range(%d): threading.Thread(target=go.wait, daemon=True).start()\nprint('done')"
		processes = "import subprocess\nleft = [subprocess.Popen(['sleep', '10']) for _ in range(%d)]\nprint('done')"
	)
	pid := f.pid("s")
	for _, tc := range []struct {
		name, code, most, now string
		left                  int // besides the interpreter
		stopped               bool
	}{
		{"threads", threads, "512", "449", 63, true},
		{"processes", processes, "512", "449", 63, true},
		{"a name that is not UTF-8", "open('/proc/self/comm', 'wb').write(b'\\xe7')\n" + threads, "512", "449", 63, true},
		{"room for other commands", threads, "512", "448", 63, false},
		{"others use them", threads, "512", "511", 62, false},
		{"no limit", threads, "max", "511", 63, false},
		{"no limit to read", threads, "", "", 63, false},
	} {
		for file, text := range map[string]string{"max": tc.most, "current": tc.now} {
			_ = os.Remove(pyExecPids + file)
			if text == "" {
				continue
			}
			if err := os.WriteFile(pyExecPids+file, []byte(text+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		res := f.call(1, pyArgs{"code": fmt.Sprintf(tc.code, tc.left), "session": "s"})
		if !strings.HasPrefix(res.Flatten(), "done\n") || res.IsError != tc.stopped || strings.Contains(res.Flatten(), "too few are free for other commands") != tc.stopped {
			t.Errorf("%s: IsError %v, %q", tc.name, res.IsError, res.Flatten())
		}
		if tc.stopped {
			waitGone(t, pid)
		}
		out := f.call(1, pyArgs{"code": "import os; print(1, os.getpid())", "session": "s", "reset": true}).Flatten()
		fields := strings.Fields(out)
		nextPID, err := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(out, "1 ")))
		if !strings.HasPrefix(out, "1 ") || strings.Contains(out, "\n\n[") || err != nil || len(fields) != 2 {
			t.Fatalf("%s: the next call: %q", tc.name, out)
		}
		if !tc.stopped && nextPID == pid {
			t.Fatalf("%s: reset kept pid %d", tc.name, pid)
		}
		pid = nextPID
	}
}

// A list of the processes stays readable, and a worker that stops its own python3 -c
// or its own listener does not hit the interpreters. Its own python3 -c does not hit the
// client of a running call either, which has the program in its command line.
func pyExecTestCommandLine(t *testing.T, f *pyFixture) {
	if strings.Contains(pyExecSource, "python3 -c") {
		t.Error("the program contains python3 -c")
	}
	line, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", f.pid("s")))
	if err != nil {
		t.Skip(err)
	}
	effectiveLen := len(line)
	if effectiveLen > 200 || bytes.Contains(line, []byte("-c")) {
		t.Fatalf("%d bytes (%d with worker pycache_prefix): %q", len(line), effectiveLen, line)
	}
}

// The channel of the requests is no descriptor of the programs that the code starts.
func pyExecTestChildDescriptors(t *testing.T, f *pyFixture) {
	if _, err := os.Stat("/proc/self/fd"); err != nil {
		t.Skip(err)
	}
	if out := f.ok("import os\n_ = os.system('ls -l /proc/self/fd')"); !strings.Contains(out, "0 -> /dev/null") || strings.Contains(out, "socket:") {
		t.Fatal(out)
	}
}

func pyExecTestValidatesItsInput(t *testing.T, f *pyFixture) {
	for _, name := range []string{"../x", "a/b", "", " ", "a b", "a.s", "\u00e9", "x\n", strings.Repeat("a", 33), "a\x00b"} {
		res := f.call(1, pyArgs{"code": "print(1)", "session": name})
		if !res.IsError || !strings.Contains(res.Flatten(), "session must be") {
			t.Errorf("session %q: %s", name, res.Flatten())
		}
	}
	for code, want := range map[string]string{"": "code is required", " \n": "code is required", "a\x00": "NUL"} {
		if res := f.call(1, pyArgs{"code": code}); !res.IsError || !strings.Contains(res.Flatten(), want) {
			t.Errorf("code %q: %s", code, res.Flatten())
		}
	}
	fits := "print(1)\n#" + strings.Repeat("\"", pyExecMaxCode-10)
	if res := f.call(1, pyArgs{"code": fits + "x"}); !res.IsError || !strings.Contains(res.Flatten(), "65537 bytes") {
		t.Errorf("one byte too many: %.200s", res.Flatten())
	}
	pyExecMu.Lock()
	open := pyTasks[f.id]
	pyExecMu.Unlock()
	if open != nil {
		t.Error("a refused call opened a session")
	}
	if res := f.call(1, pyArgs{"code": fits, "session": strings.Repeat("Z", 32)}); res.Flatten() != "1\n"+newPyNote(strings.Repeat("Z", 32)) {
		t.Errorf("64 KiB of code: %.200s", res.Flatten())
	}
	for in, want := range map[int]int{0: 60000, -5: 60000, 1: 1, 300000: 300000, 300001: 300000} {
		call, err := parsePyExecInput(json.RawMessage(fmt.Sprintf(`{"code":"x","timeout_ms":%d}`, in)))
		if err != nil || call.timeoutMS != want || call.session != "default" {
			t.Errorf("timeout_ms %d: %+v %v, want %d", in, call, err, want)
		}
	}
}

// The sessions of a task end with it, and nothing starts one afterwards. The worker
// goes on with its old transcript, so the resumed task has to say what is gone.
func pyExecTestEndsWithTheTask(t *testing.T) {
	for _, how := range []string{"lifetime", "terminal"} {
		t.Run(how, func(t *testing.T) {
			t.Parallel()
			f := newPyFixtureIsolated(t, false, false, nil)
			f.ok("import subprocess\nb = subprocess.Popen(['sleep', '300'])")
			child, _ := strconv.Atoi(strings.TrimSpace(f.ok("print(b.pid)")))
			pids := []int{f.pid("default"), f.pid("b"), child}
			ctx := f.ctx(1)
			if how == "terminal" {
				ClosePyExecSessions(f.id)
			} else {
				f.end()
			}
			for _, pid := range pids {
				waitGone(t, pid)
			}
			if how == "lifetime" {
				// Even with a context of its own that is still live.
				live := WithTaskLifetime(WithRunInfo(context.Background(), RunInfoFrom(ctx)), f.life)
				for _, c := range []context.Context{ctx, live} {
					if res := f.callCtx(c, 1, pyArgs{"code": "print(1)"}); !res.IsError || !strings.Contains(res.Flatten(), "the task has stopped") {
						t.Fatalf("a call after the end: %q", res.Flatten())
					}
				}
				f.newLife()
			}
			if out := f.ok("print('b' in globals())"); out != "False\n"+newPyNote("default") {
				t.Fatalf("the resumed task: %q", out)
			}
		})
	}
}

// In the sandbox the container stops the processes, but no call may start one.
func pyExecTestSandboxCallAfterTheEnd(t *testing.T, f *pyFixture) {
	f.end()
	live := f.ctx(1)
	live = WithTaskLifetime(WithRunInfo(context.Background(), RunInfoFrom(live)), f.life)
	if res := f.callCtx(live, 1, pyArgs{"code": "print(1)"}); !res.IsError || !strings.Contains(res.Flatten(), "the task has stopped") || len(f.runner.reqs) != 0 {
		t.Fatalf("a call after the end: %q, %d runs", res.Flatten(), len(f.runner.reqs))
	}
}

// A resumed task can call before the AfterFunc of the old lifetime has run.
func pyExecTestResumeBeforeTheOldLifetimeIsClosed(t *testing.T, f *pyFixture) {
	old := f.pid("default")
	pyExecMu.Lock()
	pyTasks[f.id].stop() // it has not run yet
	pyExecMu.Unlock()
	f.end()
	f.newLife()
	pid := f.pid("default")
	if pid == old {
		t.Fatal("the resumed task got the interpreter of the old run")
	}
	waitGone(t, old)
}

func pyExecTestStartIsRefusedOnceTheTaskIsClosed(t *testing.T, f *pyFixture) {
	s, err := openPySession(f.ctx(1), f.life, f.id, pyExecCall{session: "default"})
	if err != nil {
		t.Fatal(err)
	}
	ClosePyExecSessions(f.id)
	if err := s.startProc(f.ctx(1), []string{"sleep", "60"}, f.dir, nil, nil); err == nil {
		s.proc.kill()
		t.Fatal("a closed session started a process nobody would stop")
	}
}

// The next call must not reach an interpreter that was killed and is not dead yet.
func TestPyExecKilledInterpreterIsNotUsed(t *testing.T) {
	t.Parallel()
	p := &pyProc{daemon: deadDaemon(t), dead: make(chan struct{})}
	if p.ended() {
		t.Fatal("a running interpreter is reported as ended")
	}
	p.kill()
	if !p.ended() {
		t.Fatal("a killed interpreter is used again")
	}
}

func pyExecTestCancelledCall(t *testing.T, f *pyFixture) {
	pid := f.pid("default")
	started := filepath.Join(f.dir, "shared", "started")
	ctx, cancel := context.WithCancel(f.ctx(1))
	defer cancel()
	stopWatch := make(chan struct{})
	var stopOnce sync.Once
	endWatch := func() { stopOnce.Do(func() { close(stopWatch) }) }
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		deadline := time.NewTimer(2 * time.Second)
		defer deadline.Stop()
		ticker := time.NewTicker(10 * time.Millisecond)
		defer ticker.Stop()
		for {
			if _, err := os.Stat(started); err == nil {
				settle := time.NewTimer(150 * time.Millisecond)
				select {
				case <-settle.C:
					cancel()
				case <-stopWatch:
					settle.Stop()
				}
				return
			}
			select {
			case <-stopWatch:
				return
			case <-deadline.C:
				cancel()
				return
			case <-ticker.C:
			}
		}
	}()
	defer func() {
		endWatch()
		wg.Wait()
	}()
	start := time.Now()
	res := f.callCtx(ctx, 1, pyArgs{"code": "import time\nprint('part')\n(SHARED_DIR / 'started').write_text('')\nwhile True: time.sleep(0.01)"})
	endWatch()
	wg.Wait()
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("the stop took %s", took)
	}
	if !res.IsError {
		t.Fatal("a cancelled call is no success")
	}
	wantIn(t, "cancel", res.Flatten(), "part\n", "cancelled")
	waitGone(t, pid)
}

// The list of variables exists in both languages.
func TestPyExecEnvNamesMatch(t *testing.T) {
	t.Parallel()
	block := regexp.MustCompile(`(?s)` + "\nENV = " + `\((.*?)\)`).FindStringSubmatch(pyExecSource)[1]
	names := strings.FieldsFunc(block, func(r rune) bool { return strings.ContainsRune("\", \n", r) })
	if !slices.Equal(names, pyExecRequestEnv) {
		t.Errorf("py_exec.py has %q, py_exec.go %q", names, pyExecRequestEnv)
	}
}

// When FIONREAD fails at deadline expiry, the buffered byte count is unknown, so
// client() must stop draining immediately instead of accepting a late completion marker.
func TestPyExecFIONREADFailureBreaksDrainAtDeadline(t *testing.T) {
	t.Parallel()
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not installed")
	}
	scriptPath := filepath.Join(t.TempDir(), "py_exec.py")
	if err := os.WriteFile(scriptPath, []byte(pyExecSource), 0o600); err != nil {
		t.Fatal(err)
	}
	driver := `
import ast, fcntl, io, json, os, select, signal, socket, struct, sys, tempfile, time, types
from unittest import mock

path = sys.argv[1]
src = open(path, encoding="utf-8").read()
tree = ast.parse(src)
keep = [
    n for n in tree.body
    if isinstance(n, (ast.Import, ast.ImportFrom, ast.Assign, ast.ClassDef, ast.FunctionDef))
    and not (isinstance(n, ast.Assign) and any(getattr(t, "id", None) == "role" for t in n.targets))
]
mod = types.ModuleType("py_exec_test")
exec(compile(ast.Module(body=keep, type_ignores=[]), path, "exec"), mod.__dict__)

with tempfile.TemporaryDirectory() as td:
    killed = []
    exit_codes = []
    buf = io.BytesIO()
    stdout = types.SimpleNamespace(buffer=buf, flush=lambda: None)
    r, w = os.pipe()
    child_w = os.dup(w)
    s_client, s_server = socket.socketpair()
    mark_holder = {}

    def fake_sendall(data):
        payload = json.loads(data.decode())
        mark_holder["mark"] = payload["mark"]
        # Emit a completion marker that would be readable if the drain loop continued.
        os.write(child_w, f"{payload['mark']}{{\"exit\": 0}}\n".encode())
        os.close(child_w)
        s_server.close()

    class FakeConn:
        def settimeout(self, t): pass
        def sendall(self, data): fake_sendall(data)
        def close(self): s_client.close()
        def fileno(self): return s_client.fileno()
        def connect(self, addr): pass
        def recv(self, n): return b""
        def getsockopt(self, lvl, opt, buflen): return struct.pack("3i", 12345, 0, 0)

    fc = FakeConn()
    t_seq = [100.0, 100.0, 101.0, 101.0]
    def fake_mono():
        return t_seq.pop(0) if t_seq else 102.0

    with mock.patch.object(os, "pipe", return_value=(r, w)), \
         mock.patch.object(socket, "send_fds", side_effect=lambda conn, bufs, fds: None), \
         mock.patch.object(socket, "socket", return_value=fc), \
         mock.patch.object(socket, "SO_PEERCRED", 17, create=True), \
         mock.patch.object(fcntl, "ioctl", side_effect=OSError("ENOTTY")), \
         mock.patch.object(time, "monotonic", side_effect=fake_mono), \
         mock.patch.object(os, "kill", side_effect=lambda pid, sig: killed.append((pid, int(sig)))), \
         mock.patch.object(os, "killpg", side_effect=lambda pid, sig: killed.append((pid, int(sig))), create=True), \
         mock.patch.object(select, "select", side_effect=lambda rs, ws, xs, timeout: ([r], [], [])), \
         mock.patch.object(sys, "stdout", stdout), \
         mock.patch.object(sys, "exit", side_effect=lambda code: exit_codes.append(code)):
        mod.client({"dir": td, "session": "s", "who": "u", "cap": 4, "reset": False, "pids": td + "/", "timeout_ms": 500, "max_output": 65536, "max_status": 4096}, "print('late')")

    for fd in (r, child_w):
        try:
            os.close(fd)
        except OSError:
            pass

    out = buf.getvalue()
    assert b'"timeout": true' in out, f"expected timeout, got {out!r}"
    assert b'"line":' not in out, f"late completion status leaked: {out!r}"
    assert killed == [(12345, int(signal.SIGKILL))], f"expected SIGKILL on 12345, got {killed!r}"
`
	cmd := exec.CommandContext(t.Context(), py, "-c", driver, scriptPath)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("FIONREAD failure regression test failed: %v\n%s", err, out)
	}
}

// When the child has already buffered output and its completion marker in the pipe
// before the deadline expires, real FIONREAD must allow draining those exact bytes
// and completing cleanly without timing out or killing the interpreter.
func TestPyExecBufferedMarkerCompletesAtDeadline(t *testing.T) {
	t.Parallel()
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not installed")
	}
	scriptPath := filepath.Join(t.TempDir(), "py_exec.py")
	if err := os.WriteFile(scriptPath, []byte(pyExecSource), 0o600); err != nil {
		t.Fatal(err)
	}
	driver := `
import ast, io, json, os, select, socket, struct, sys, tempfile, time, types
from unittest import mock

path = sys.argv[1]
src = open(path, encoding="utf-8").read()
tree = ast.parse(src)
keep = [
    n for n in tree.body
    if isinstance(n, (ast.Import, ast.ImportFrom, ast.Assign, ast.ClassDef, ast.FunctionDef))
    and not (isinstance(n, ast.Assign) and any(getattr(t, "id", None) == "role" for t in n.targets))
]
mod = types.ModuleType("py_exec_test")
exec(compile(ast.Module(body=keep, type_ignores=[]), path, "exec"), mod.__dict__)

with tempfile.TemporaryDirectory() as td:
    killed = []
    exit_codes = []
    buf = io.BytesIO()
    stdout = types.SimpleNamespace(buffer=buf, flush=lambda: None)
    r, w = os.pipe()
    child_w = os.dup(w)
    s_client, s_server = socket.socketpair()

    def fake_sendall(data):
        payload = json.loads(data.decode())
        # Buffer both stdout and the completion marker before the simulated deadline expires.
        os.write(child_w, f"hello\n{payload['mark']}{{\"exit\": 0}}\n".encode())
        os.close(child_w)
        s_server.close()

    class FakeConn:
        def settimeout(self, t): pass
        def sendall(self, data): fake_sendall(data)
        def close(self): s_client.close()
        def fileno(self): return s_client.fileno()
        def connect(self, addr): pass
        def recv(self, n): return b""
        def getsockopt(self, lvl, opt, buflen): return struct.pack("3i", 12345, 0, 0)

    fc = FakeConn()
    t_seq = [100.0, 100.0, 101.0, 101.0]
    def fake_mono():
        return t_seq.pop(0) if t_seq else 102.0

    with mock.patch.object(os, "pipe", return_value=(r, w)), \
         mock.patch.object(socket, "send_fds", side_effect=lambda conn, bufs, fds: None), \
         mock.patch.object(socket, "socket", return_value=fc), \
         mock.patch.object(socket, "SO_PEERCRED", 17, create=True), \
         mock.patch.object(time, "monotonic", side_effect=fake_mono), \
         mock.patch.object(os, "kill", side_effect=lambda pid, sig: killed.append((pid, int(sig)))), \
         mock.patch.object(os, "killpg", side_effect=lambda pid, sig: killed.append((pid, int(sig))), create=True), \
         mock.patch.object(select, "select", side_effect=lambda rs, ws, xs, timeout: ([r, fc] if fc in rs else [r], [], [])), \
         mock.patch.object(sys, "stdout", stdout), \
         mock.patch.object(sys, "exit", side_effect=lambda code: exit_codes.append(code)):
        mod.client({"dir": td, "session": "s", "who": "u", "cap": 4, "reset": False, "pids": td + "/", "timeout_ms": 500, "max_output": 65536, "max_status": 4096}, "print('hello')")

    for fd in (r, child_w):
        try:
            os.close(fd)
        except OSError:
            pass

    out = buf.getvalue()
    assert b'"timeout": true' not in out, f"unexpected timeout: {out!r}"
    assert b'"died": true' not in out, f"unexpected died: {out!r}"
    assert b'"line": "{\\"exit\\": 0}"' in out, f"missing completion status: {out!r}"
    assert b"hello\n" in out, f"missing buffered output: {out!r}"
    assert killed == [], f"expected no kill, got {killed!r}"
    assert exit_codes == [False], f"expected exit code [False], got {exit_codes!r}"
`
	cmd := exec.CommandContext(t.Context(), py, "-c", driver, scriptPath)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("buffered-marker completion regression test failed: %v\n%s", err, out)
	}
}

// When the peer interpreter exits between calls before cmd.Wait() closes
// p.dead, WriteMsgUnix fails on the closed socket and run marks sendFailed
// so runLocal can start a fresh interpreter instead of reporting a crash.
func TestPyProcRunReportsSendFailedOnClosedPeer(t *testing.T) {
	ends, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	_ = syscall.Close(ends[1])
	own := os.NewFile(uintptr(ends[0]), "py-exec-test")
	defer own.Close()
	fc, err := net.FileConn(own)
	if err != nil {
		t.Fatal(err)
	}
	defer fc.Close()

	p := &pyProc{
		daemon:  deadDaemon(t),
		channel: fc.(*net.UnixConn),
		dead:    make(chan struct{}),
	}
	if p.ended() {
		t.Fatal("expected proc to appear alive before send")
	}
	out, err := newPyOutput()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := out.w.WriteString("no python\n"); err != nil {
		t.Fatal(err)
	}
	text, st := p.run(context.Background(), pyExecRequest{Code: "print(1)"}, out, time.Second)
	if text != "no python\n" {
		t.Fatalf("got output %q, want %q", text, "no python\n")
	}
	if !st.Died || !st.sendFailed {
		t.Fatalf("got status %+v, want Died=true sendFailed=true", st)
	}
	if !p.ended() {
		t.Fatal("expected proc to be marked ended after send failure")
	}
}

func pyExecTestRunnerRequest(t *testing.T, f *pyFixture) {
	f.call(1, pyArgs{"code": "print(1)", "timeout_ms": 5000})
	req := f.runner.reqs[0]
	if req.Timeout != 25*time.Second || !req.KillOnAbort || req.MaxOutput <= pyExecMaxOutput {
		t.Fatalf("%+v", req)
	}
	for _, arg := range req.Cmd {
		if len(arg) >= 128*1024 {
			t.Fatalf("an argument has %d bytes", len(arg))
		}
	}
}

func TestPyExecSandboxErrors(t *testing.T) {
	f := newPyFixture(t, true)
	for _, tc := range []struct {
		name string
		resp sandbox.ExecResult
		err  error
		want string
	}{
		{"no python3", sandbox.ExecResult{ExitCode: 127, Output: "not found"}, nil, "python3 is not available in the sandbox image; use Bash"},
		{"killed with the container", sandbox.ExecResult{ExitCode: 137}, nil, "variables of the py_exec sessions of the task may be lost"},
		{"timed out", sandbox.ExecResult{ExitCode: -1, TimedOut: true}, nil, "variables of the py_exec sessions of the task may be lost"},
		{"docker", sandbox.ExecResult{ExitCode: -1, Err: errors.New("no route")}, nil, "no route"},
		{"unbound", sandbox.ExecResult{}, errors.New("no sandbox"), "no sandbox"},
		{"garbage", sandbox.ExecResult{ExitCode: 1, Output: "Traceback"}, nil, "Traceback"},
	} {
		usePySandbox(func(context.Context, string, sandbox.ExecSpec) (sandbox.ExecResult, error) { return tc.resp, tc.err })
		if res := f.call(1, pyArgs{"code": "print(1)"}); !res.IsError || !strings.Contains(res.Flatten(), tc.want) {
			t.Errorf("%s: %s", tc.name, res.Flatten())
		}
	}
}

func TestPyExecWithoutPython(t *testing.T) {
	f := newPyFixture(t, false)
	pyExecPython = "no-such-python"
	for i := range pyExecMaxSessions + 1 {
		res := f.call(1, pyArgs{"code": "print(1)", "session": strconv.Itoa(i)})
		if !res.IsError || !strings.Contains(res.Flatten(), "not installed on this server; use Bash") {
			t.Fatalf("%q", res.Flatten())
		}
	}
	pyExecPython = filepath.Join(t.TempDir(), "python3")
	if err := os.WriteFile(pyExecPython, []byte("#!/bin/sh\necho no python; exit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	res := f.call(1, pyArgs{"code": "print(1)"})
	if !res.IsError {
		t.Fatal("a broken interpreter is no success")
	}
	wantIn(t, "broken interpreter", res.Flatten(), "Python did not start: no python")
}

// A variable of an earlier call that is gone does not stay, and each call uses its own
// proxy credentials, also through an opener that an earlier call made.
func TestPyExecFollowsTheProxyOfEachCall(t *testing.T) {
	bothPyTransports(t, func(t *testing.T, f *pyFixture) {
		var mu sync.Mutex
		var auth []string
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, pass, _ := (&http.Request{Header: http.Header{"Authorization": r.Header["Proxy-Authorization"]}}).BasicAuth()
			mu.Lock()
			auth = append(auth, pass)
			mu.Unlock()
			fmt.Fprint(w, r.URL.Host)
		}))
		defer proxy.Close()
		t.Setenv("HTTP_PROXY", "")
		t.Setenv("http_proxy", "")
		for n, code := range []string{"import urllib.request\nopener = urllib.request.build_opener()\n", ""} {
			f.env = []string{fmt.Sprintf("http_proxy=http://u:token%d@%s", n, strings.TrimPrefix(proxy.URL, "http://"))}
			if out := f.ok(code + "print(opener.open('http://b.test/').read())"); !strings.Contains(out, "b.test") {
				t.Fatal(out)
			}
		}
		if !slices.Equal(auth, []string{"token0", "token1"}) {
			t.Fatalf("tokens %q", auth)
		}
		f.env = nil
		if out := f.ok("import os; print(os.environ.get('http_proxy') or None)"); out != "None\n" {
			t.Fatalf("a proxy variable stayed: %q", out)
		}
	})
}

// The interpreter has the limits of the guarded Bash and none of the server's credentials.
func TestPyExecLocalLimitsAndSecrets(t *testing.T) {
	f := newPyFixture(t, false)
	t.Setenv("ARTEX_PG_DSN", "postgres://secret")
	t.Setenv(toolguard.EnvToolMemoryLimitMB, "200")
	if out := f.ok("import os; print([k for k in os.environ if k == 'ARTEX_PG_DSN'], os.environ['TMPDIR'])"); !strings.HasPrefix(out, "[] "+f.dir) {
		t.Fatalf("environment: %q", out)
	}
	res := f.call(1, pyArgs{"code": "import time\nx = bytearray(600 << 20)\nfor i in range(0, len(x), 4096): x[i] = 1\ntime.sleep(20)\nprint('survived')", "timeout_ms": 15000})
	if !res.IsError || strings.Contains(res.Flatten(), "survived") || !strings.Contains(res.Flatten(), "memory limit of 200 MiB") {
		t.Fatalf("memory: %q", res.Flatten())
	}
	if out := f.ok("print(1)"); !strings.HasPrefix(out, "1\n") {
		t.Fatalf("no recovery: %q", out)
	}
}

func TestPyExecNeedsARunningTask(t *testing.T) {
	res, err := PyExecTool().Call(t.Context(), []byte(`{"code":"print(1)"}`), nil)
	if err != nil || !res.IsError || !strings.Contains(res.Flatten(), "running task") {
		t.Errorf("a call without a task: %v %s", err, res.Flatten())
	}
	for value, want := range map[string]bool{"": true, "on": true, "off": false, " OFF ": false, "0": false, "false": false, "no": false} {
		t.Setenv(PyExecEnv, value)
		if PyExecEnabled() != want {
			t.Errorf("%s=%q: %v", PyExecEnv, value, !want)
		}
	}
}
