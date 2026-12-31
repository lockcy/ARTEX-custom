package agent

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"

	"testing"
	"time"

	"github.com/Autumn-27/artex/traffic"
	actool "github.com/Autumn-27/norma/tool"
)

func TestRawHTTPToolRecordsExchangeWithTaskID(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("X-Test", "yes")
		_, _ = w.Write([]byte("hello-" + r.URL.Path))
	}))
	defer srv.Close()

	rec := &fakeWireRecorder{}
	ctx := wireTestContext("7", []string{"127.0.0.1/32"}, rec)
	ts := NewToolSet(nil, "worker")
	tool := ts.rawHTTPTool()
	in, _ := json.Marshal(map[string]any{
		"method":  "POST",
		"url":     srv.URL + "/raw",
		"headers": []map[string]string{{"name": "X-Case", "value": "Keep"}, {"name": "Content-Type", "value": "text/plain"}, {"name": "Content-Length", "value": "4"}},
		"body":    "ping",
	})
	res, err := tool.Call(ctx, in, &actool.ToolContext{})
	if err != nil || res.IsError {
		t.Fatalf("RawHTTP failed: err=%v res=%s", err, res.Flatten())
	}
	var out map[string]any
	if err := json.Unmarshal([]byte(res.Flatten()), &out); err != nil {
		t.Fatalf("tool output is not JSON: %q (%v)", res.Flatten(), err)
	}
	id, _ := out["exchange_id"].(string)
	if id == "" || len(rec.exchanges) != 1 || rec.exchanges[0].Source.OwnerID != "7" || rec.exchanges[0].Status != 200 {
		t.Fatalf("recorded = %+v out=%v", rec.exchanges, out)
	}
	if got := string(rec.exchanges[0].ResponseBody); got != "hello-/raw" {
		t.Fatalf("recorded body = %q", got)
	}
	if !strings.Contains(string(rec.exchanges[0].RequestHead), "X-Case: Keep\r\n") {
		t.Fatalf("request head casing lost: %q", rec.exchanges[0].RequestHead)
	}
}

func TestRawHTTPToolRefusesOutOfScopeCIDR(t *testing.T) {
	t.Parallel()
	var hits int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.WriteHeader(200)
	}))
	defer srv.Close()

	rec := &fakeWireRecorder{}
	ctx := wireTestContext("7", []string{"10.0.0.0/8"}, rec)
	tool := NewToolSet(nil, "worker").rawHTTPTool()
	in, _ := json.Marshal(map[string]any{"url": srv.URL + "/blocked"})
	res, err := tool.Call(ctx, in, &actool.ToolContext{})
	if err != nil {
		t.Fatalf("unexpected call error: %v", err)
	}
	if !res.IsError || !strings.Contains(res.Flatten(), "RawHTTP blocked") || !strings.Contains(res.Flatten(), "egress policy") {
		t.Fatalf("out-of-scope result = isError=%v %q", res.IsError, res.Flatten())
	}
	if hits != 0 || len(rec.exchanges) != 0 {
		t.Fatalf("blocked request reached target (%d hits) or recorder (%d)", hits, len(rec.exchanges))
	}
}

func TestRaceHTTPToolMixedRequestsAndSummary(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("X-Test", "yes")
		w.Header().Set("Content-Type", "text/plain")
		fmt.Fprintf(w, "%s:%s", r.URL.Path, body)
	}))
	defer srv.Close()

	rec := &fakeWireRecorder{}
	ctx := wireTestContext("11", []string{"127.0.0.1/32"}, rec)
	tool := NewToolSet(nil, "worker").raceHTTPTool()
	in, _ := json.Marshal(map[string]any{
		"mode": "last_byte_h1",
		"requests": []map[string]any{
			{"method": "POST", "url": srv.URL + "/post", "headers": []map[string]string{{"name": "Cookie", "value": "sid=1"}, {"name": "Content-Length", "value": "4"}}, "body": "data"},
			{"method": "GET", "url": srv.URL + "/get", "headers": []map[string]string{{"name": "Cookie", "value": "sid=1"}}},
		},
	})
	res, err := tool.Call(ctx, in, &actool.ToolContext{})
	if err != nil || res.IsError {
		t.Fatalf("RaceHTTP failed: err=%v res=%s", err, res.Flatten())
	}
	var out struct {
		Mode         string         `json:"mode"`
		Count        int            `json:"count"`
		StatusDist   map[string]int `json:"status_distribution"`
		HeaderSigs   []string       `json:"header_signatures"`
		TimeWindowMS int64          `json:"time_window_ms"`
		ExchangeIDs  []string       `json:"exchange_ids"`
		Attempts     []struct {
			Status     int    `json:"status"`
			ExchangeID string `json:"exchange_id"`
		} `json:"attempts"`
	}
	if err := json.Unmarshal([]byte(res.Flatten()), &out); err != nil {
		t.Fatalf("output not JSON: %q (%v)", res.Flatten(), err)
	}
	if out.Mode != "last_byte_h1" || out.Count != 2 || out.StatusDist["200"] != 2 || len(out.ExchangeIDs) != 2 || len(rec.exchanges) != 2 {
		t.Fatalf("summary = %+v rec=%d", out, len(rec.exchanges))
	}
	for _, id := range out.ExchangeIDs {
		if id == "" {
			t.Fatal("empty exchange_id in summary")
		}
	}
	for i := range rec.exchanges {
		if rec.exchanges[i].Source.OwnerID != "11" || rec.exchanges[i].Status != 200 {
			t.Fatalf("recorded[%d] = %+v", i, rec.exchanges[i])
		}
	}
	if len(out.HeaderSigs) != 1 || !strings.Contains(out.HeaderSigs[0], "200|") {
		t.Fatalf("header signatures = %v", out.HeaderSigs)
	}
}

func TestRaceHTTPToolRefusesMixedOutOfScopeRequest(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	defer srv.Close()
	rec := &fakeWireRecorder{}
	ctx := wireTestContext("11", []string{"10.0.0.0/8"}, rec)
	tool := NewToolSet(nil, "worker").raceHTTPTool()
	in, _ := json.Marshal(map[string]any{
		"requests": []map[string]any{
			{"url": srv.URL + "/one"},
			{"url": srv.URL + "/two"},
		},
	})
	res, err := tool.Call(ctx, in, &actool.ToolContext{})
	if err != nil || !res.IsError || !strings.Contains(res.Flatten(), "egress policy") || len(rec.exchanges) != 0 {
		t.Fatalf("race refusal = err=%v isError=%v res=%s rec=%d", err, res.IsError, res.Flatten(), len(rec.exchanges))
	}
}

type failingWireRecorder struct {
	fakeWireRecorder
	failAt int
	calls  int
}

func (f *failingWireRecorder) RecordWireExchange(e traffic.WireExchange) (string, error) {
	f.calls++
	if f.calls == f.failAt {
		return "", errors.New("disk full")
	}
	id := fmt.Sprintf("1700000000-%04d", f.calls)
	f.ids = append(f.ids, id)
	return id, nil
}

func TestRawHTTPToolPreservesResponseWhenRecorderFails(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("response-body"))
	}))
	defer srv.Close()
	rec := &failingWireRecorder{failAt: 1}
	ctx := wireTestContext("7", []string{"127.0.0.1/32"}, rec)
	tool := NewToolSet(nil, "worker").rawHTTPTool()
	in, _ := json.Marshal(map[string]any{"url": srv.URL + "/raw"})
	res, err := tool.Call(ctx, in, &actool.ToolContext{})
	if err != nil || res.IsError {
		t.Fatalf("RawHTTP call failed: err=%v res=%s", err, res.Flatten())
	}
	var out map[string]any
	if err := json.Unmarshal([]byte(res.Flatten()), &out); err != nil {
		t.Fatal(err)
	}
	if out["body"] != "response-body" || out["status"] != float64(200) || out["recording_error"] == nil {
		t.Fatalf("recorder failure lost response: %+v", out)
	}
	if _, has := out["exchange_id"]; has {
		t.Fatalf("failed recording exposed exchange_id: %+v", out)
	}
}

func TestRaceHTTPToolPreservesCommittedAttemptsOnPartialRecorderFailure(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer srv.Close()
	rec := &failingWireRecorder{failAt: 1}
	ctx := wireTestContext("11", []string{"127.0.0.1/32"}, rec)
	tool := NewToolSet(nil, "worker").raceHTTPTool()
	in, _ := json.Marshal(map[string]any{
		"mode": "last_byte_h1",
		"requests": []map[string]any{
			{"url": srv.URL + "/one"},
			{"url": srv.URL + "/two"},
		},
	})
	res, err := tool.Call(ctx, in, &actool.ToolContext{})
	if err != nil || !res.IsError {
		t.Fatalf("RaceHTTP partial recorder failure should be an error result: err=%v isError=%v res=%s", err, res.IsError, res.Flatten())
	}
	var out struct {
		Count           int      `json:"count"`
		ExchangeIDs     []string `json:"exchange_ids"`
		RecordingErrors []string `json:"recording_errors"`
		Attempts        []struct {
			Status         int    `json:"status"`
			ExchangeID     string `json:"exchange_id"`
			RecordingError string `json:"recording_error"`
		} `json:"attempts"`
	}
	if err := json.Unmarshal([]byte(res.Flatten()), &out); err != nil {
		t.Fatal(err)
	}
	if out.Count != 2 || len(out.Attempts) != 2 || len(out.ExchangeIDs) != 1 || len(out.RecordingErrors) != 1 {
		t.Fatalf("partial recorder summary = %+v raw=%s", out, res.Flatten())
	}
	if out.Attempts[0].RecordingError == "" || out.Attempts[0].Status != 200 {
		t.Fatalf("failed attempt lost status/error: %+v", out.Attempts[0])
	}
	if out.Attempts[1].ExchangeID == "" {
		t.Fatalf("committed attempt lost exchange id: %+v", out.Attempts[1])
	}
}

func TestRawHTTPToolIncompleteReadReturnsErrorAndStoresIncomplete(t *testing.T) {
	t.Parallel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		readSent(conn)
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nshort")
	}()
	rec := &fakeWireRecorder{}
	ctx := wireTestContext("7", []string{"127.0.0.1/32"}, rec)
	tool := NewToolSet(nil, "worker").rawHTTPTool()
	in, _ := json.Marshal(map[string]any{"url": "http://" + ln.Addr().String() + "/partial"})
	res, err := tool.Call(ctx, in, &actool.ToolContext{})
	if err != nil || !res.IsError {
		t.Fatalf("incomplete read should be an error result: err=%v isError=%v res=%s", err, res.IsError, res.Flatten())
	}
	var out map[string]any
	if err := json.Unmarshal([]byte(res.Flatten()), &out); err != nil {
		t.Fatalf("diagnostic JSON lost: %q (%v)", res.Flatten(), err)
	}
	if out["truncated"] != true || out["body"] != "short" || out["status"] != float64(200) {
		t.Fatalf("diagnostic fields = %+v", out)
	}
	if len(rec.exchanges) != 1 || !rec.exchanges[0].Incomplete || rec.exchanges[0].Error != "response truncated" {
		t.Fatalf("recorded exchange = %+v", rec.exchanges)
	}
}

func TestRaceHTTPToolTruncatedAttemptIsErrorAndReported(t *testing.T) {
	t.Parallel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				readSent(c)
				_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nab")
			}(conn)
		}
	}()
	rec := &fakeWireRecorder{}
	ctx := wireTestContext("11", []string{"127.0.0.1/32"}, rec)
	tool := NewToolSet(nil, "worker").raceHTTPTool()
	url := "http://" + ln.Addr().String() + "/partial"
	in, _ := json.Marshal(map[string]any{
		"mode": "last_byte_h1",
		"requests": []map[string]any{
			{"url": url}, {"url": url},
		},
	})
	res, err := tool.Call(ctx, in, &actool.ToolContext{})
	if err != nil || !res.IsError {
		t.Fatalf("truncated race should be an error: err=%v isError=%v res=%s", err, res.IsError, res.Flatten())
	}
	var out struct {
		Attempts []struct {
			Status    int    `json:"status"`
			Truncated bool   `json:"truncated"`
			Error     string `json:"error"`
		} `json:"attempts"`
	}
	if err := json.Unmarshal([]byte(res.Flatten()), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Attempts) != 2 {
		t.Fatalf("attempts = %+v", out.Attempts)
	}
	for i, a := range out.Attempts {
		if a.Status != 200 || !a.Truncated {
			t.Fatalf("attempt %d = %+v, want truncated 200", i, a)
		}
	}
	if len(rec.exchanges) != 2 || !rec.exchanges[0].Incomplete || !rec.exchanges[1].Incomplete {
		t.Fatalf("recorded incomplete exchanges = %+v", rec.exchanges)
	}
}

type toggledWireRuntime struct {
	rec   WireRecorder
	proxy string
}

func (r *toggledWireRuntime) Recorder() WireRecorder { return r.rec }
func (r *toggledWireRuntime) UpstreamProxy() string  { return r.proxy }

// readSent returns what the client sent, taking 150 ms of silence as the end: the
// client keeps its write side open, so there is no EOF to wait for.
func readSent(conn net.Conn) []byte {
	var data []byte
	buf := make([]byte, 32<<10)
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		n, err := conn.Read(buf)
		data = append(data, buf[:n]...)
		if err != nil {
			return data
		}
		_ = conn.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	}
}
