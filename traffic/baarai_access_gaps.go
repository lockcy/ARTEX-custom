package traffic

// 本文件抽取自 BaaRai/ARTEX（AGPL-3.0）的 traffic/access_gaps.go，只保留移植功能用到的声明。

import (
	"encoding/base64"
	"encoding/json"
	"strconv"
	"strings"
)

func hasAccessWord(s string, words []string) bool {
	for _, w := range words {
		if strings.Contains(s, w) {
			return true
		}
	}
	return false
}

var (
	accessLogoutWords = []string{"logout", "logoff", "signout", "sign-out", "sign_out"}
)

var (
	// A login answered by a redirect whose query holds one of these was refused.
	accessErrorWords = []string{"error", "fail", "invalid", "incorrect", "denied", "wrong"}
)

var (
	// Path words of a login form and of a logout. A redirect to a login form
	// is a refusal.
	accessLoginWords = []string{"login", "logon", "signin", "sign-in", "sign_in"}
)

// isObjectTemplate reports whether a URL template addresses one object by an
// identifier (a segment TemplatePath collapsed).
func isObjectTemplate(tmpl string) bool {
	for _, marker := range []string{"{id}", "{uuid}", "{hex}", "{token}"} {
		if strings.Contains(tmpl, marker) {
			return true
		}
	}
	return false
}

// jwtSubject returns the subject claim of a JWT, "" for anything else. It is
// read without checking the signature: a forged token is filed under the
// subject it claims.
func jwtSubject(token string) string {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var claims struct {
		Sub any `json:"sub"`
	}
	if json.Unmarshal(payload, &claims) != nil {
		return ""
	}
	switch sub := claims.Sub.(type) {
	case string:
		return strings.TrimSpace(sub)
	case float64:
		return strconv.FormatFloat(sub, 'f', -1, 64)
	}
	return ""
}
