package traffic

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/Autumn-27/artex/db"
)

// WireExchange 是主动探测工具（RawHTTP、RaceHTTP、verify_* 等）在进程内发出的一次
// 原始 HTTP 交换。这些工具为了保留畸形报文不能走 MITM 代理，因此由它们自己把字节
// 交给流量库，得到与代理录制同样的 traffic id。
type WireExchange struct {
	Source       SourceIdentity
	Method       string
	URL          string
	Status       int
	RequestHead  []byte
	RequestBody  []byte
	ResponseHead []byte
	ResponseBody []byte
	// Incomplete 表示响应没有完整到达。它仍会入库供排查，但不归属到任务，
	// 因此不能作为任务证据引用。
	Incomplete bool
	Error      string
}

// RecordWireExchange 把一次原始交换写入与代理相同的表、blob 存储和全文索引。
func (t *Traffic) RecordWireExchange(w WireExchange) (string, error) {
	if t == nil || t.db == nil {
		return "", errors.New("流量录制存储不可用")
	}
	u, err := url.Parse(strings.TrimSpace(w.URL))
	if err != nil || u.Host == "" {
		return "", errors.New("记录原始流量失败：URL 无效")
	}
	method := strings.TrimSpace(w.Method)
	if method == "" {
		return "", errors.New("记录原始流量失败：缺少请求方法")
	}
	src := w.Source
	if w.Incomplete {
		src = SourceIdentity{}
	}
	reqHeader, respHeader := wireHeadHeader(w.RequestHead), wireHeadHeader(w.ResponseHead)
	ct := respHeader.Get("Content-Type")
	reqHead, respHead := string(w.RequestHead), string(w.ResponseHead)
	if w.Incomplete && strings.TrimSpace(w.Error) != "" {
		respHead = strings.TrimRight(respHead, "\r\n") + "\nX-Artex-Capture-Error: " + strings.Join(strings.Fields(truncateUTF8([]byte(w.Error), 512)), " ") + "\n"
	}

	t.wmu.Lock()
	defer t.wmu.Unlock()
	now := time.Now()
	id := fmt.Sprintf("%d-%04d", now.Unix(), t.seq.Add(1)%10000)
	reqB := t.spill(w.RequestBody, reqHeader.Get("Content-Type"))
	respB := t.spill(w.ResponseBody, ct)
	// chunked 响应按原始字节保存，但全文索引要用拼好的正文，否则关键字会被分块长度切断。
	if wireIsChunked(respHeader) && !isBinaryBody(ct, w.ResponseBody) {
		respB.index = string(dechunkBodyPrefix(w.ResponseBody, maxIndexBody))
	}

	tx, err := t.db.Begin()
	if err != nil {
		return "", fmt.Errorf("记录原始流量失败: %w", err)
	}
	defer tx.Rollback() //nolint:errcheck // 提交后为空操作
	res, err := tx.Exec(`INSERT INTO exchanges(id,ts,host,method,url_template,url,status,content_type,req_len,resp_len,path,sandbox_scope,sandbox_owner_id,container_id,session_id,intent_id,src_ip)
VALUES(?,?,?,?,?,?,?,?,?,?,'',?,?,?,?,?,?)`,
		id, now.Unix(), u.Hostname(), method, db.TemplatePath(u.EscapedPath()), u.String(), w.Status, ct,
		len(w.RequestBody), len(w.ResponseBody),
		src.Scope, src.OwnerID, src.ContainerID, src.SessionID, src.IntentID, src.SrcIP)
	if err != nil {
		return "", fmt.Errorf("记录原始流量失败（索引）: %w", err)
	}
	rowid, err := res.LastInsertId()
	if err != nil {
		return "", fmt.Errorf("记录原始流量失败（rowid）: %w", err)
	}
	if _, err := tx.Exec(`INSERT INTO exchange_bodies(id,req_head,req_body,req_blob,resp_head,resp_body,resp_blob) VALUES(?,?,?,?,?,?,?)`,
		id, reqHead, reqB.inline, nullIfEmpty(reqB.hash), respHead, respB.inline, nullIfEmpty(respB.hash)); err != nil {
		return "", fmt.Errorf("记录原始流量失败（正文）: %w", err)
	}
	for _, h := range []string{reqB.hash, respB.hash} {
		if h == "" {
			continue
		}
		if _, err := tx.Exec(`INSERT OR IGNORE INTO blob_refs(hash,exchange_id) VALUES(?,?)`, h, id); err != nil {
			return "", fmt.Errorf("记录原始流量失败（blob 引用）: %w", err)
		}
	}
	if t.fts {
		idx := strings.Join([]string{u.String(), reqHead, reqB.index, respHead, respB.index}, "\n")
		if _, err := tx.Exec(`INSERT INTO ex_fts(rowid,content) VALUES(?,?)`, rowid, idx); err != nil {
			return "", fmt.Errorf("记录原始流量失败（全文索引）: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return "", fmt.Errorf("记录原始流量失败（提交）: %w", err)
	}
	return id, nil
}

// ExchangeExistsForTask 只承认由录制层归属到该任务的流量，不看同名主机。
func (t *Traffic) ExchangeExistsForTask(ctx context.Context, taskID int64, id string) (bool, error) {
	if t == nil || t.db == nil {
		return false, errors.New("流量录制存储不可用")
	}
	if taskID <= 0 {
		return false, nil
	}
	var one int
	err := t.db.QueryRowContext(ctx, `SELECT 1 FROM exchanges WHERE id=? AND sandbox_scope='task' AND sandbox_owner_id=?`,
		id, strconv.FormatInt(taskID, 10)).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// ErrWireBlocked 表示目标被出口策略拒绝，请求没有发出。
var ErrWireBlocked = errors.New("blocked by ARTEX egress policy")

// CheckWireTarget 在发送前用录制代理的同一套规则检查 URL：SSRF 防护、全局出口
// 黑名单和任务拦截规则。
func (t *Traffic) CheckWireTarget(rawURL string, src SourceIdentity) error {
	if t == nil {
		return fmt.Errorf("%w: 流量录制存储不可用", ErrWireBlocked)
	}
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Hostname() == "" {
		return errors.New("url must be an absolute http:// or https:// URL")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("unsupported scheme %q: use http or https", u.Scheme)
	}
	return t.wireBlocked(wireHostPort(u), "", scheme, rawURL, src)
}

func (t *Traffic) wireBlocked(hostport, pinned, scheme, rawURL string, src SourceIdentity) error {
	m := t.checkOutboundTargets(hostport, pinned, "", scheme, src)
	if m == nil {
		return nil
	}
	h, port := splitHostAndPort(hostport)
	t.blockLog.Record(EgressBlockEvent{
		Host: h, Port: port, Method: "WIRE", URL: rawURL, SrcIP: src.SrcIP, Scope: src.Scope, OwnerID: src.OwnerID,
		Reason: m.Reason, RuleKind: m.RuleKind, RuleID: m.RuleID, Pattern: m.Pattern, Source: m.Source,
	})
	return fmt.Errorf("%w: %s", ErrWireBlocked, m.Reason)
}

// DialWireTarget 建立主动探测工具的连接。域名先解析成固定 IP，再对域名和每个 IP
// 分别检查，连接只发往检查过的 IP，避免 DNS 重绑定。上游代理沿用任务/容器路由。
func (t *Traffic) DialWireTarget(ctx context.Context, addr, scheme string, src SourceIdentity) (net.Conn, error) {
	if t == nil {
		return nil, fmt.Errorf("%w: 流量录制存储不可用", ErrWireBlocked)
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("invalid target: %w", err)
	}
	if err := t.wireBlocked(addr, "", scheme, "", src); err != nil {
		return nil, err
	}
	upstream := t.resolveUpstreamForSource(src)
	ips := []string{host}
	if net.ParseIP(host) == nil {
		resolved, rerr := net.DefaultResolver.LookupIPAddr(ctx, host)
		switch {
		case rerr == nil && len(resolved) > 0:
			ips = ips[:0]
			for _, ip := range resolved {
				ips = append(ips, ip.String())
			}
		case upstream != nil:
			// 本机解析不了、但配置了上游代理：由代理解析，域名本身已通过检查。
		case rerr != nil:
			return nil, fmt.Errorf("resolve target: %w", rerr)
		default:
			return nil, errors.New("resolve target: no address")
		}
	}
	for _, ip := range ips {
		if err := t.wireBlocked(addr, net.JoinHostPort(ip, port), scheme, "", src); err != nil {
			return nil, err
		}
	}
	var last error
	for _, ip := range ips {
		conn, derr := dialTCPThroughUpstream(ctx, upstream, net.JoinHostPort(ip, port), 15*time.Second)
		if derr == nil {
			return conn, nil
		}
		last = derr
		if ctx.Err() != nil {
			break
		}
	}
	return nil, last
}

func wireHostPort(u *url.URL) string {
	port := u.Port()
	if port == "" {
		port = "80"
		if strings.EqualFold(u.Scheme, "https") {
			port = "443"
		}
	}
	return net.JoinHostPort(u.Hostname(), port)
}

func wireHeadHeader(head []byte) http.Header {
	h := http.Header{}
	for i, line := range strings.Split(string(head), "\n") {
		if i == 0 {
			continue
		}
		if name, value, ok := strings.Cut(strings.TrimRight(line, "\r"), ":"); ok && strings.TrimSpace(name) != "" {
			h.Add(strings.TrimSpace(name), strings.TrimSpace(value))
		}
	}
	return h
}

func wireIsChunked(h http.Header) bool {
	v := strings.Split(strings.Join(h.Values("Transfer-Encoding"), ","), ",")
	return strings.EqualFold(strings.TrimSpace(v[len(v)-1]), "chunked")
}
