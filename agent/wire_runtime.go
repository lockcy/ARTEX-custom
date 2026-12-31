package agent

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"strconv"
	"strings"

	"github.com/Autumn-27/artex/traffic"
	"github.com/Autumn-27/artex/wire"
	actool "github.com/Autumn-27/norma/tool"
)

// 主动探测工具在主进程内直接建立连接：畸形报文、并发同包等请求无法穿过 MITM 代理，
// 也不能交给沙箱里的 curl。为了不绕开既有控制，它们的每个目标检查、拨号和录制都
// 委托给 WireRecorder（即流量库），与录制代理共用一套出口规则和上游路由。

// WireRecorder 是主动探测工具依赖的流量库能力。
type WireRecorder interface {
	RecordWireExchange(traffic.WireExchange) (string, error)
	CheckWireTarget(rawURL string, src traffic.SourceIdentity) error
	DialWireTarget(ctx context.Context, addr, scheme string, src traffic.SourceIdentity) (net.Conn, error)
}

// wireToolsRule 与流量工具说明一起下发，只在抓包开启（工具存在）时出现。
const wireToolsRule = "\n\n**主动探测工具**（请求由平台直接发出并自动录制，结果带 exchange_id，可作 traffic 证据；若某个工具不在你的工具列表里就忽略对应条目）：" +
	"\n- 竞态（优惠券、转账、投票、先查后改的余额）：用 RaceHTTP，不要用并行 curl / xargs -P / 线程，那样会错过时间窗。" +
	"\n- 请求走私、报文边界差异、需要逐字节控制的请求：用 RawHTTP 的 desync_probe 或 raw_wire，不要用 nc、裸 socket。" +
	"\n- 同一请求被 WAF 反复 403/406 拦截：不要继续盲改 curl payload，用 RawHTTP 的 waf_differential {benign_baseline, blocked_probe}，它会发送一组确定的解析差异变体并给出 bypass_candidates。" +
	"\n- 疑似 SQL 注入：先用 verify_sqli；盲注、命令或模板注入的延时判断用 verify_timing，它会用对照组排除网络抖动，不要凭单次慢响应下结论。一组 payload 的差异对比用 batch_probe。" +
	"\n- JWT / OIDC 问题用 verify_jwt_oidc；GraphQL 的内省、批量、深度和字段越权用 verify_graphql。" +
	"\n- 找隐藏参数用 param_mine；弄清 JSON 接口的必填、类型和可识别字段用 probe_body_contract。" +
	"\n- 越权（IDOR、BOLA、提权）：录到带登录态的请求后用 AuthMatrix，不要用 curl 循环。它的 access_gap 只是线索，报漏洞前要确认对象归属和谁本应有权限，并引用对应 exchange_id。" +
	"\n- 这些工具给出的结论是线索或单项验证，报漏洞仍需说明实际影响。会改变目标状态的请求要显式设置 allow_mutations，只用在你自己的测试对象上。"

type wireRecorderKey struct{}

// WithWireRecorder 把流量库挂到一次工具调用的 ctx 上。
func WithWireRecorder(ctx context.Context, r func() WireRecorder) context.Context {
	return context.WithValue(ctx, wireRecorderKey{}, r)
}

// WireRecorderFrom 每次都重新取值，因此运行中关闭抓包会立刻停用这些工具。
func WireRecorderFrom(ctx context.Context) WireRecorder {
	if f, ok := ctx.Value(wireRecorderKey{}).(func() WireRecorder); ok && f != nil {
		return f()
	}
	return nil
}

var errWireRecordingOff = errors.New("traffic recording is off: nothing was sent")

// wireStillAllowed 在每个请求真正写出之前调用。
func wireStillAllowed(ctx context.Context) error {
	if WireRecorderFrom(ctx) == nil {
		return errWireRecordingOff
	}
	return ctx.Err()
}

func wireTaskID(ctx context.Context) string {
	if ri := RunInfoFrom(ctx); ri.TaskID > 0 {
		return strconv.FormatInt(ri.TaskID, 10)
	}
	return ""
}

func wireSource(ctx context.Context) traffic.SourceIdentity {
	ri := RunInfoFrom(ctx)
	src := traffic.SourceIdentity{SessionID: ri.SessionID, IntentID: ri.IntentID}
	switch {
	case ri.TaskID > 0:
		src.Scope, src.OwnerID = "task", strconv.FormatInt(ri.TaskID, 10)
	case ri.SessionID != "":
		src.Scope, src.OwnerID = "session", ri.SessionID
	}
	return src
}

func validateWireRequests(ctx context.Context, toolName string, reqs []wire.RawHTTPRequest) error {
	rec := WireRecorderFrom(ctx)
	if rec == nil {
		return errors.New(toolName + ": " + errWireRecordingOff.Error())
	}
	src := wireSource(ctx)
	for _, req := range reqs {
		if err := rec.CheckWireTarget(req.URL, src); err != nil {
			return errors.New(toolName + " blocked: " + err.Error())
		}
	}
	return nil
}

// wirePolicyDial 只负责把连接交给流量库。被策略拒绝的错误标成本地错误，
// 上层据此区分“没有发出”和“目标不通”。
func wirePolicyDial(ctx context.Context, toolName string) wire.DialContext {
	src := wireSource(ctx)
	return func(dctx context.Context, _, addr string) (net.Conn, error) {
		rec := WireRecorderFrom(ctx)
		if rec == nil {
			return nil, wire.WrapLocalError(errWireRecordingOff)
		}
		conn, err := rec.DialWireTarget(dctx, addr, "", src)
		if errors.Is(err, traffic.ErrWireBlocked) {
			return nil, wire.WrapLocalError(errors.New(toolName + " " + err.Error()))
		}
		return conn, err
	}
}

func wireRequestMethod(req wire.RawHTTPRequest) string {
	if m := rawWireMethodFromHead(req.RawWire); m != "" {
		return m
	}
	if m := strings.TrimSpace(req.Method); m != "" {
		return m
	}
	return "GET"
}

func recordWireExchange(ctx context.Context, req wire.RawHTTPRequest, res wire.RawHTTPResult, failure string) (string, error) {
	rec := WireRecorderFrom(ctx)
	if rec == nil {
		return "", errWireRecordingOff
	}
	head, body := res.RequestHead, res.RequestBody
	if len(head) == 0 {
		h, b, _, err := req.BuildRequest()
		if err != nil {
			return "", err
		}
		head, body = h, b
	}
	method := rawWireMethodFromHead(head)
	if method == "" {
		method = wireRequestMethod(req)
	}
	wireErr := strings.TrimSpace(res.Error)
	if wireErr == "" {
		wireErr = strings.TrimSpace(failure)
	}
	if wireErr == "" && res.Truncated {
		wireErr = "response truncated"
	}
	return rec.RecordWireExchange(traffic.WireExchange{
		Source: wireSource(ctx), Method: method, URL: recordingWireURL(req, head), Status: res.StatusCode,
		RequestHead: head, RequestBody: body, ResponseHead: res.ResponseHead, ResponseBody: res.ResponseBody,
		Incomplete: res.Truncated || wireErr != "", Error: wireErr,
	})
}

// recordingWireURL 让记录里的路径与实际请求行一致；scheme 和主机仍取自已检查的 URL。
func recordingWireURL(req wire.RawHTTPRequest, head []byte) string {
	if len(req.RawWire) == 0 {
		return req.URL
	}
	line, _, _ := strings.Cut(string(head), "\n")
	fields := strings.Fields(line)
	base, err := url.Parse(req.URL)
	if err != nil || len(fields) < 2 {
		return req.URL
	}
	ref, err := url.ParseRequestURI(fields[1])
	if err != nil || (!strings.HasPrefix(fields[1], "/") && ref.Host == "") {
		return req.URL
	}
	base.Path, base.RawPath, base.RawQuery, base.Fragment = ref.Path, ref.RawPath, ref.RawQuery, ""
	return base.String()
}

// wireTool 在调用时注入流量库，工具本身不持有任何全局状态。
type wireTool struct {
	actool.CoreTool
	recorder func() WireRecorder
}

func (w wireTool) Call(ctx context.Context, in json.RawMessage, tc *actool.ToolContext) (actool.Result, error) {
	return w.CoreTool.Call(WithWireRecorder(ctx, w.recorder), in, tc)
}

// WireTools 返回全部主动探测工具。recorder 返回 nil 表示抓包已关闭。
func WireTools(recorder func() WireRecorder) []actool.CoreTool {
	ts := &ToolSet{}
	base := []actool.CoreTool{
		ts.rawHTTPTool(), ts.raceHTTPTool(),
		ts.verifySQLiTool(), ts.verifyTimingTool(), ts.batchProbeTool(),
		ts.verifyJWTTool(), ts.verifyGraphQLTool(),
		ts.probeBodyContractTool(), ts.paramMineTool(),
		ts.authMatrixTool(),
	}
	out := make([]actool.CoreTool, 0, len(base))
	for _, t := range base {
		out = append(out, wireTool{CoreTool: t, recorder: recorder})
	}
	return out
}

func runRawHTTPSingle(ctx context.Context, req wire.RawHTTPRequest) actool.Result {
	res, err := wire.DoRawHTTP(ctx, req, wirePolicyDial(ctx, "RawHTTP"))
	if err != nil && len(res.ResponseHead) == 0 && !res.MaybeSent {
		return actool.Errorf(rawHTTPHostMismatchHint(err))
	}
	id, recErr := "", error(nil)
	if len(res.ResponseHead) > 0 && res.StatusCode > 0 {
		id, recErr = recordWireExchange(ctx, req, res, wireErrString(err))
	}
	out := rawHTTPResponseSummary(res, id)
	if msg := strings.TrimSpace(wireErrString(err)); msg != "" {
		out["error"] = msg
	} else if res.Error != "" {
		out["error"] = res.Error
	}
	if recErr != nil {
		out["recording_error"] = recErr.Error()
	}
	return wireJSONResult(out, err != nil || res.Truncated || res.Error != "")
}

func clipRunes(s string, limit int) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > limit {
		return string(r[:limit])
	}
	return s
}

// WireToolNames 是主动探测工具的名字，供拦截规则默认启用。
func WireToolNames() []string {
	tools := WireTools(nil)
	names := make([]string, len(tools))
	for i, t := range tools {
		names[i] = t.Name()
	}
	return names
}
