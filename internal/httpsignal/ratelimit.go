// Package httpsignal 识别响应里的限速与人机校验信号（移植自 BaaRai/ARTEX egress）。
package httpsignal

import (
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// RetryAfter reads a Retry-After header: seconds or an HTTP date. The value is as
// the target wrote it, so a caller sets its own bound.
func RetryAfter(h http.Header, now time.Time) (time.Duration, bool) {
	v := strings.TrimSpace(h.Get("Retry-After"))
	if v == "" {
		return 0, false
	}
	if strings.Trim(v, "0123456789") == "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n > int64(math.MaxInt64/time.Second) {
			return math.MaxInt64, true
		}
		return time.Duration(n) * time.Second, true
	}
	if t, err := http.ParseTime(v); err == nil {
		return max(t.Sub(now), 0), true
	}
	return 0, false
}

var rateLimitTextRe = regexp.MustCompile(`(?i)\b(?:too many requests|rate[ -]?limit(?:ed|ing)?|request limit exceeded)\b`)

// RateLimited reports whether an answer is a rate limit: a 429, a 503 with a
// Retry-After, a JS bot checkpoint, or a 403/503 whose text says so. A plain 403
// is not one: it is also how a WAF answers one payload and how an application
// answers a missing right.
func RateLimited(status int, header http.Header, body []byte) bool {
	if status == http.StatusTooManyRequests {
		return true
	}
	if status != http.StatusForbidden && status != http.StatusServiceUnavailable {
		return false
	}
	if status == http.StatusServiceUnavailable && strings.TrimSpace(header.Get("Retry-After")) != "" {
		return true
	}
	if len(body) > maxCheckpointBodyPrefix {
		body = body[:maxCheckpointBodyPrefix]
	}
	if _, ok := DetectBotCheckpoint(status, header, string(body)); ok {
		return true
	}
	return rateLimitTextRe.Match(body)
}
