package traffic

// 本文件抽取自 BaaRai/ARTEX（AGPL-3.0）的 traffic/impact_facts.go，只保留移植功能用到的声明。

import (
	"regexp"
	"slices"
	"strings"
)

// RequestJWTs returns the JSON Web Tokens that a request sends.
func RequestJWTs(x AccessExchange) []string {
	split := strings.NewReplacer("/", " ", "?", " ", "{", " ", "}", " ", "[", " ", "]", " ", "\r", " ", "\n", " ")
	tokens := accessJWTs(split.Replace(x.URL))
	for _, h := range x.Headers {
		tokens = append(tokens, accessJWTs(h.Value)...)
	}
	tokens = append(tokens, accessJWTs(split.Replace(string(x.Body)))...)
	slices.Sort(tokens)
	return slices.Compact(tokens)
}

// AlikePages reports whether two pages show the same, with two words in a
// hundred of tolerance and without the words that look like a time or a token.
// known is false when a page was too large to compare.
func AlikePages(a, b ProbePage) (alike, known bool) {
	if a.Unusable || b.Unusable {
		return false, false
	}
	if a.Status != b.Status || a.Location != b.Location {
		return false, true
	}
	left := max(len(a.words), len(b.words)) / 50
	within := func(x, y ProbePage) bool {
		for w := range x.words {
			if !y.words[w] && !volatileWordRe.MatchString(w) {
				if left--; left < 0 {
					return false
				}
			}
		}
		return true
	}
	return within(a, b) && within(b, a), true
}

// DeniesAccess reports whether a body asks for a login or refuses access.
func DeniesAccess(body []byte) bool {
	return accessDeniedRe.Match(body) || accessPasswordInputRe.Match(body)
}

// Times, identifiers and tokens, which change without a reason in the request.
var volatileWordRe = regexp.MustCompile(`\d{1,2}:\d{2}|\d{8,}|[0-9a-fA-F]{12,}|[A-Za-z0-9+_-]{24,}`)
