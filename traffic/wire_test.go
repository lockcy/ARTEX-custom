package traffic

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestDialWireTargetChecksNameAndPinnedAddress(t *testing.T) {
	tr, _ := openTraffic(t)
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	task := SourceIdentity{Scope: "task", OwnerID: "7"}
	var seen []string
	deny := ""
	tr.SetTaskBlacklistChecker(func(_, host, _ string) (string, string) {
		seen = append(seen, host)
		if deny != "" && strings.HasPrefix(host, deny) {
			return "denied by the test", deny
		}
		return "", ""
	})
	conn, err := tr.DialWireTarget(t.Context(), "localhost:"+port, "", task)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	if s := strings.Join(seen, " "); !strings.Contains(s, "localhost:"+port) || !strings.Contains(s, "127.0.0.1:"+port) {
		t.Errorf("checked %v: want the name and the address it resolves to", seen)
	}
	// 域名放行、解析结果被拒：等同于 DNS 指向受保护地址。
	deny = "127.0.0.1"
	if _, err := tr.DialWireTarget(t.Context(), "localhost:"+port, "", task); !errors.Is(err, ErrWireBlocked) {
		t.Errorf("a name that resolves to a denied address: %v", err)
	}
	// 其它任务不受该任务规则影响的前提是规则按任务区分；无归属的调用不套用任务规则。
	if conn, err := tr.DialWireTarget(t.Context(), "localhost:"+port, "", SourceIdentity{}); err != nil {
		t.Errorf("no task: %v", err)
	} else {
		conn.Close()
	}
}

func TestWireTargetObeysTheSSRFGuard(t *testing.T) {
	tr, _ := openTraffic(t)
	tr.EnableSSRFGuard(SSRFGuardConfig{Enabled: true})
	for _, u := range []string{"http://127.0.0.1:8787/", "http://169.254.169.254/latest", "http://localhost/", "http://[::1]/"} {
		if err := tr.CheckWireTarget(u, SourceIdentity{}); !errors.Is(err, ErrWireBlocked) {
			t.Errorf("%s: %v", u, err)
		}
	}
	for _, u := range []string{"", "/x", "ftp://a.test/", "file:///etc/passwd"} {
		if err := tr.CheckWireTarget(u, SourceIdentity{}); err == nil {
			t.Errorf("%q is accepted", u)
		}
	}
	if _, err := tr.DialWireTarget(t.Context(), "127.0.0.1:1", "", SourceIdentity{}); !errors.Is(err, ErrWireBlocked) {
		t.Errorf("dial: %v", err)
	}
}

func TestDialWireTargetUsesTheTaskUpstream(t *testing.T) {
	tr, _ := openTraffic(t)
	asked := make(chan string, 1)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		br := bufio.NewReader(c)
		req, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		asked <- req.Method + " " + req.Host
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
		if line, err := br.ReadString('\n'); err == nil {
			_, _ = io.WriteString(c, "echo "+line)
		}
	}()
	tr.SetUpstreamResolver(func(src SourceIdentity) (*url.URL, bool) {
		if src.OwnerID != "7" {
			return nil, true
		}
		u, _ := url.Parse("http://" + ln.Addr().String())
		return u, true
	})
	conn, err := tr.DialWireTarget(context.Background(), "192.0.2.10:80", "", SourceIdentity{Scope: "task", OwnerID: "7"})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_, _ = io.WriteString(conn, "ping\n")
	b := make([]byte, 10)
	if _, err := io.ReadFull(conn, b); err != nil || string(b) != "echo ping\n" || <-asked != "CONNECT 192.0.2.10:80" {
		t.Errorf("%q %v", b, err)
	}
}

func TestRecordWireExchangeIsSearchableAndIncompleteIsNoEvidence(t *testing.T) {
	tr, _ := openTraffic(t)
	src := SourceIdentity{Scope: "task", OwnerID: "7", IntentID: 9}
	big := strings.Repeat("A", maxInlineBody+10) + "needle-at-the-end"
	id, err := tr.RecordWireExchange(WireExchange{Source: src, Method: "GET", URL: "http://a.test/p?q=1", Status: 200,
		RequestHead: []byte("GET /p?q=1 HTTP/1.1\r\nHoSt: a.test\r\n\r\n"), ResponseHead: []byte("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n"),
		ResponseBody: []byte("4\r\nsecr\r\n8\r\net-value\r\n0\r\n\r\n")})
	if err != nil {
		t.Fatal(err)
	}
	req, resp, err := tr.Get(id)
	if err != nil || !strings.Contains(req, "HoSt: a.test") || !strings.Contains(resp, "secr") {
		t.Errorf("%q %q %v", req, resp, err)
	}
	if tr.fts {
		if rows, err := tr.query("a.test", "", "secret-value", 0, 10); err != nil || len(rows) != 1 || rows[0].ID != id {
			t.Errorf("a value split by chunk framing is not found: %v %v", rows, err)
		}
	}
	bigID, err := tr.RecordWireExchange(WireExchange{Source: src, Method: "GET", URL: "http://a.test/big", Status: 200, ResponseHead: []byte("HTTP/1.1 200 OK\r\n\r\n"), ResponseBody: []byte(big)})
	if err != nil {
		t.Fatal(err)
	}
	if err := tr.ReadEvidence(t.Context(), []string{bigID}, func(e EvidenceExchange) error {
		b, err := io.ReadAll(e.Response)
		if string(b) != big {
			t.Error("a spilled body is not read back whole")
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	cut, err := tr.RecordWireExchange(WireExchange{Source: src, Method: "GET", URL: "http://a.test/cut", Status: 200, ResponseHead: []byte("HTTP/1.1 200 OK\r\n\r\n"), Incomplete: true, Error: "unexpected\r\nEOF"})
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]bool{id: true, bigID: true, cut: false} {
		if ok, err := tr.ExchangeExistsForTask(t.Context(), 7, id); err != nil || ok != want {
			t.Errorf("%s: %v %v", id, ok, err)
		}
		if ok, _ := tr.ExchangeExistsForTask(t.Context(), 8, id); ok {
			t.Errorf("%s belongs to another task", id)
		}
	}
}
