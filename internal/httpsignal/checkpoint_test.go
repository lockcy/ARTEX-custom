package httpsignal

import (
	"errors"
	"io"
	"net/http"

	"strings"
	"testing"
)

func TestDetectBotCheckpoint(t *testing.T) {
	for _, code := range []int{http.StatusForbidden, http.StatusTooManyRequests, http.StatusServiceUnavailable} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			for _, tc := range []struct {
				name string
				h    http.Header
				body string
				want BotCheckpoint
			}{
				{name: "vercel challenge", h: http.Header{"X-Vercel-Mitigated": {"challenge"}}, want: BotCheckpoint{"vercel", "x-vercel-mitigated"}},
				{name: "vercel deny mixed case", h: http.Header{"x-vErCeL-mItIgAtEd": {"DeNy"}}, want: BotCheckpoint{"vercel", "x-vercel-mitigated"}},
				{name: "vercel empty header", h: http.Header{"X-Vercel-Mitigated": {""}}, want: BotCheckpoint{"vercel", "x-vercel-mitigated"}},
				{name: "cloudflare", h: http.Header{"Cf-Mitigated": {"challenge"}}, want: BotCheckpoint{"cloudflare", "cf-mitigated"}},
				{name: "cloudflare mixed case and whitespace", h: http.Header{"cF-mItIgAtEd": {" CHALLENGE "}}, want: BotCheckpoint{"cloudflare", "cf-mitigated"}},
				{name: "cloudflare multiple values", h: http.Header{"Cf-Mitigated": {"other", "challenge"}}, want: BotCheckpoint{"cloudflare", "cf-mitigated"}},
				{name: "aws waf", h: http.Header{"X-Amzn-Waf-Action": {"challenge"}}, want: BotCheckpoint{"aws-waf", "x-amzn-waf-action"}},
				{name: "aws waf mixed case and whitespace", h: http.Header{"x-amzn-waf-action": {" Challenge "}}, want: BotCheckpoint{"aws-waf", "x-amzn-waf-action"}},
				{name: "vercel title", body: "<title>VeRcEl SeCuRiTy ChEcKpOiNt</title>", want: BotCheckpoint{"vercel", "html-challenge-marker"}},
				{name: "vercel script", body: `<script src="/.well-known/vercel/security/request-challenge"></script>`, want: BotCheckpoint{"vercel", "html-challenge-marker"}},
				{name: "vercel script mixed case", body: "/.WELL-KNOWN/VERCEL/SECURITY/REQUEST-CHALLENGE", want: BotCheckpoint{"vercel", "html-challenge-marker"}},
				{name: "headers take precedence", h: http.Header{"Cf-Mitigated": {"challenge"}}, body: "Vercel Security Checkpoint", want: BotCheckpoint{"cloudflare", "cf-mitigated"}},
				{name: "plain error", body: "Forbidden"},
				{name: "ordinary rate limit", h: http.Header{"Retry-After": {"1"}}, body: "Too Many Requests"},
				{name: "cloudflare CDN only", h: http.Header{"Server": {"cloudflare"}, "Cf-Ray": {"12345"}}},
				{name: "vercel CDN only", h: http.Header{"Server": {"Vercel"}, "X-Vercel-Id": {"12345"}}},
				{name: "aws CDN only", h: http.Header{"Server": {"CloudFront"}, "X-Amzn-Requestid": {"12345"}}},
				{name: "cloudflare not challenge", h: http.Header{"Cf-Mitigated": {"deny"}}},
				{name: "cloudflare empty", h: http.Header{"Cf-Mitigated": {""}}},
				{name: "aws captcha not JS challenge", h: http.Header{"X-Amzn-Waf-Action": {"captcha"}}},
				{name: "aws substring not challenge", h: http.Header{"X-Amzn-Waf-Action": {"not-challenge"}}},
				{name: "generic JS page", body: "Please enable JavaScript to continue"},
			} {
				t.Run(tc.name, func(t *testing.T) {
					got, ok := DetectBotCheckpoint(code, tc.h, tc.body)
					if got != tc.want || ok != (tc.want.Provider != "") {
						t.Fatalf("DetectBotCheckpoint = %+v, %v; want %+v, %v", got, ok, tc.want, tc.want.Provider != "")
					}
				})
			}
		})
	}
}

func TestDetectBotCheckpointOtherStatuses(t *testing.T) {
	for _, code := range []int{http.StatusOK, http.StatusFound, http.StatusNotFound, http.StatusInternalServerError} {
		for _, h := range []http.Header{
			nil,
			{"X-Vercel-Mitigated": {"challenge"}},
			{"Cf-Mitigated": {"challenge"}},
			{"X-Amzn-Waf-Action": {"challenge"}},
		} {
			if got, ok := DetectBotCheckpoint(code, h, "Vercel Security Checkpoint"); ok || got != (BotCheckpoint{}) {
				t.Errorf("status %d, headers %v: got %+v, %v; want no checkpoint", code, h, got, ok)
			}
		}
	}
}

type checkpointTestBody struct {
	io.Reader
	reads, bytes, closes int
}

func (b *checkpointTestBody) Read(p []byte) (int, error) {
	b.reads++
	n, err := b.Reader.Read(p)
	b.bytes += n
	return n, err
}

func (b *checkpointTestBody) Close() error { b.closes++; return nil }

type checkpointTestTransport func(*http.Request) (*http.Response, error)

func (f checkpointTestTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestCheckpointPeekBoundedAndPreservesBody(t *testing.T) {
	// A marker beyond the peek limit must not trigger detection or be consumed.
	want := strings.Repeat("x", maxCheckpointBodyPrefix) + "Vercel Security Checkpoint"
	body := &checkpointTestBody{Reader: strings.NewReader(want)}
	resp := &http.Response{StatusCode: http.StatusForbidden, Body: body, ContentLength: int64(len(want))}
	if c, ok := detectResponseBotCheckpoint(resp); ok {
		t.Fatalf("marker beyond prefix detected: %+v", c)
	}
	if body.bytes != maxCheckpointBodyPrefix || body.closes != 0 || resp.ContentLength != int64(len(want)) {
		t.Fatalf("peek: bytes=%d closes=%d content-length=%d", body.bytes, body.closes, resp.ContentLength)
	}
	got, err := io.ReadAll(resp.Body)
	if err != nil || string(got) != want {
		t.Fatalf("body not preserved: len=%d, err=%v", len(got), err)
	}
	resp.Body.Close()
	if body.closes != 1 {
		t.Fatalf("body closed %d times; want 1", body.closes)
	}
}

type checkpointReadError struct{ err error }

func (r checkpointReadError) Read([]byte) (int, error) { return 0, r.err }

func TestCheckpointPeekPreservesReadError(t *testing.T) {
	wantErr := errors.New("body read failed")
	body := &checkpointTestBody{Reader: io.MultiReader(strings.NewReader("partial body"), checkpointReadError{wantErr})}
	resp := &http.Response{StatusCode: http.StatusForbidden, Body: body}
	if c, ok := detectResponseBotCheckpoint(resp); ok {
		t.Fatalf("unexpected checkpoint: %+v", c)
	}
	got, err := io.ReadAll(resp.Body)
	if string(got) != "partial body" || !errors.Is(err, wantErr) {
		t.Fatalf("body = %q, error = %v; want partial body and original read error", got, err)
	}
	resp.Body.Close()
	if body.closes != 1 {
		t.Fatalf("body closed %d times; want 1", body.closes)
	}
}
