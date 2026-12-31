package agent

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"sync"
	"testing"

	"github.com/Autumn-27/artex/traffic"
)

// fakeWireRecorder 用网段白名单代替真实出口规则，并保存收到的交换。
type fakeWireRecorder struct {
	mu        sync.Mutex
	exchanges []traffic.WireExchange
	ids       []string
	cidrs     []string
}

func (f *fakeWireRecorder) RecordWireExchange(e traffic.WireExchange) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := fmt.Sprintf("1700000000-%04d", len(f.ids)+1)
	f.ids = append(f.ids, id)
	f.exchanges = append(f.exchanges, e)
	return id, nil
}

func (f *fakeWireRecorder) allowed(host string) error {
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return errors.New("resolve target: no address")
	}
	for _, c := range f.cidrs {
		if p, err := netip.ParsePrefix(c); err == nil && p.Contains(ip) {
			return nil
		}
	}
	return fmt.Errorf("%w: outside the test networks", traffic.ErrWireBlocked)
}

func (f *fakeWireRecorder) CheckWireTarget(rawURL string, _ traffic.SourceIdentity) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return err
	}
	return f.allowed(u.Hostname())
}

func (f *fakeWireRecorder) DialWireTarget(ctx context.Context, addr, _ string, _ traffic.SourceIdentity) (net.Conn, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if err := f.allowed(host); err != nil {
		return nil, err
	}
	return (&net.Dialer{}).DialContext(ctx, "tcp", addr)
}

func withRec(ctx context.Context, rec WireRecorder) context.Context {
	return WithWireRecorder(ctx, func() WireRecorder { return rec })
}

// wireTestContext 模拟一次任务内的工具调用；cidrs 是测试桩放行的网段。
func wireTestContext(taskID string, cidrs []string, rec WireRecorder) context.Context {
	id, _ := strconv.ParseInt(taskID, 10, 64)
	ctx := WithRunInfo(context.Background(), RunInfo{TaskID: id})
	if s, ok := rec.(interface{ scope([]string) }); ok {
		s.scope(cidrs)
	}
	return withRec(ctx, rec)
}

func (f *fakeWireRecorder) scope(cidrs []string) { f.cidrs = cidrs }

func openTestTraffic(t *testing.T, dir, addr string) (*traffic.Traffic, error) {
	t.Helper()
	return traffic.Open(dir, addr)
}

// deniedStore 是同一个流量库，但所有目标都被出口策略拒绝。
type deniedStore struct {
	WireRecorder
	accessExchangeReader
}

func (deniedStore) CheckWireTarget(string, traffic.SourceIdentity) error {
	return traffic.ErrWireBlocked
}

func (deniedStore) DialWireTarget(context.Context, string, string, traffic.SourceIdentity) (net.Conn, error) {
	return nil, traffic.ErrWireBlocked
}

func outsideScope(ctx context.Context) context.Context {
	rec := WireRecorderFrom(ctx)
	reader, _ := rec.(accessExchangeReader)
	return withRec(ctx, deniedStore{WireRecorder: rec, accessExchangeReader: reader})
}

func testJWT(alg, claims, signature string) string {
	enc := base64.RawURLEncoding.EncodeToString
	return enc([]byte(`{"alg":"`+alg+`","typ":"JWT"}`)) + "." + enc([]byte(claims)) + "." + signature
}

// scope 通过流量库真实的任务拦截检查来限制测试网段。
func (s *matrixStore) scope(cidrs []string) {
	allow := fakeWireRecorder{cidrs: cidrs}
	s.Traffic.SetTaskBlacklistChecker(func(_, hostport, _ string) (string, string) {
		host, _, err := net.SplitHostPort(hostport)
		if err != nil {
			host = hostport
		}
		if allow.allowed(host) != nil {
			return "outside the test networks", hostport
		}
		return "", ""
	})
}
