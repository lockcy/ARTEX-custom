package traffic

// 本文件抽取自 BaaRai/ARTEX（AGPL-3.0）的 traffic/signals.go，只保留移植功能用到的声明。

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
)

func sanitizeSignalTemplate(tmpl string) string {
	tmpl = strings.TrimSpace(tmpl)
	if idx := strings.IndexAny(tmpl, "?#"); idx >= 0 {
		tmpl = tmpl[:idx]
	}
	if tmpl == "" {
		return "/"
	}
	return sanitizeSignalPathSegments(tmpl)
}

func cleanSignalDetail(s string) string {
	return cleanSignalDetailLimit(s, signalMaxDetailLen)
}

var passiveErrorPatterns = []errorPattern{
	{"sql_error", "mysql_syntax", true, []string{"sql syntax", "mysql"}, regexp.MustCompile(`(?i)you have an error in your sql syntax|warning:\s*mysqli?_`)},
	{"sql_error", "postgres_error", true, []string{"pg_query(", "syntax error at or near", "unterminated quoted string", "psqlexception"}, regexp.MustCompile(`(?i)pg_query\(\):|ERROR:\s+syntax error at or near|unterminated quoted string at or near|org\.postgresql\.util\.PSQLException`)},
	{"sql_error", "sqlite_error", true, []string{"sqlite", "unrecognized token:", ": syntax error"}, regexp.MustCompile(`(?i)SQLite3::|SQLITE_ERROR:|unrecognized token:|near "[^"]{1,40}": syntax error`)},
	{"sql_error", "mssql_oracle_error", true, []string{"unclosed quotation mark", "ole db provider", "ora-"}, regexp.MustCompile(`(?i)Unclosed quotation mark after the character string|Microsoft OLE DB Provider for SQL Server|ORA-\d{5}:`)},
	{"template_error", "template_engine", true, []string{"jinja2.", "templatesyntaxerror:", "twig\\error\\", "freemarker.core.", "velocity.exception."}, regexp.MustCompile(`(?i)jinja2\.exceptions\.|TemplateSyntaxError:|Twig\\Error\\|freemarker\.core\.|org\.apache\.velocity\.exception\.`)},
	{"stack_trace", "python_traceback", false, []string{"Traceback (most recent call last):"}, regexp.MustCompile(`Traceback \(most recent call last\):`)},
	{"stack_trace", "java_exception", false, []string{".java:"}, regexp.MustCompile(`(?m)^\s*at [a-zA-Z0-9_$.]+\([A-Za-z0-9_]+\.java:\d+\)`)},
	{"stack_trace", "php_fatal", true, []string{"on line "}, regexp.MustCompile(`(?i)(?:Fatal error|Parse error|Uncaught [A-Za-z0-9_\\]+):\s+.{1,120}\sin\s+/\S+\s+on line\s+\d+`)},
	{"stack_trace", "go_panic", false, []string{"goroutine "}, regexp.MustCompile(`(?m)^panic: .+\ngoroutine \d+ \[`)},
	{"stack_trace", "node_stack", false, []string{"Error: "}, regexp.MustCompile(`(?m)(?:TypeError|ReferenceError|SyntaxError|Error): .{1,100}\n\s+at .+:\d+:\d+`)},
}

func looksLikeJWTSegment(s string) bool {
	parts := strings.Split(s, ".")
	if len(parts) != 3 || len(parts[0]) < 4 || len(parts[1]) < 4 {
		return false
	}
	if !reSigBase64URL.MatchString(parts[0]) || !reSigBase64URL.MatchString(parts[1]) {
		return false
	}
	if parts[2] != "" && !reSigBase64URL.MatchString(parts[2]) {
		return false
	}
	if strings.HasPrefix(parts[0], "eyJ") {
		return true
	}
	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return false
	}
	var hdr map[string]any
	return json.Unmarshal(hdrBytes, &hdr) == nil
}

func cleanSignalDetailLimit(s string, maxLen int) string {
	s = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " "))
	if maxLen > 0 && len(s) > maxLen {
		s = truncateUTF8([]byte(s), maxLen)
	}
	return s
}

func redactSignalText(s string) string {
	if s == "" {
		return ""
	}
	// The Authorization pass runs first: the vendor-key patterns replace
	// "Bearer <value>" whole, and the header pass would then see no scheme.
	s = redactAuthorizationHeaders(s)
	for _, pat := range passiveSecretPatterns {
		if pat.name == "private_key_pem" {
			continue
		}
		if hasAnyNeedle(s, pat.needles, false) {
			s = pat.re.ReplaceAllString(s, "[REDACTED]")
		}
	}
	for _, re := range reSigExtraKeys {
		s = re.ReplaceAllString(s, "[REDACTED]")
	}
	s = redactInlineUserinfo(s)
	s = redactJSONFields(s)
	s = reSigCookieField.ReplaceAllString(s, "$1=[REDACTED]")
	s = redactInlineCookieFields(s)
	s = redactQuotedAssignments(s)
	if strings.Contains(s, "eyJ") {
		s = reSigJWTInline.ReplaceAllString(s, "[REDACTED]")
	}
	if containsASCIIFold(s, "eyj") {
		s = reSigJWTInlineCI.ReplaceAllString(s, "[REDACTED]")
	}
	if strings.ContainsAny(s, "=:") {
		s = redactKeyValueAssignments(s)
	}
	return redactEncodedAssignments(s)
}

func sanitizeSignalPathSegments(path string) string {
	segs := strings.Split(path, "/")
	prevLabel := ""
	for i, seg := range segs {
		if seg == "" || (strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}")) {
			prevLabel = ""
			continue
		}
		decoded := seg
		if u, err := url.PathUnescape(seg); err == nil {
			decoded = u
		}
		if ph := sanitizeSignalPathSegment(seg, decoded, prevLabel); ph != "" {
			segs[i] = ph
			prevLabel = ""
			continue
		}
		prevLabel = normalizeSegmentLabel(decoded)
	}
	return strings.Join(segs, "/")
}

const (
	signalMaxDetailLen = 200
)

type errorPattern struct {
	ctx     string
	name    string
	fold    bool
	needles []string // fast prefilter: at least one must match before regex runs
	re      *regexp.Regexp
}

var (
	reSigBase64URL = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

// redactAuthorizationHeaders replaces the value of an Authorization header with
// a marker and keeps its scheme, which names what the credential is. The scheme
// is only taken when a space follows it: "Authorization: abc123" is a bare
// credential, and reading "abc123" as a scheme left the rest of it readable.
func redactAuthorizationHeaders(s string) string {
	var b strings.Builder
	last := 0
	for last < len(s) {
		loc := reSigAuthStart.FindStringSubmatchIndex(s[last:])
		if loc == nil {
			break
		}
		for i := range loc {
			if loc[i] >= 0 {
				loc[i] += last
			}
		}
		valueStart := loc[1]
		if valueStart >= len(s) || s[valueStart] == '\r' || s[valueStart] == '\n' {
			if loc[6] >= 0 {
				// Nothing followed the word, so the word was the credential and not a
				// scheme: "Authorization: TOPSECRET9 " at the end of the text.
				b.WriteString(s[last:loc[0]])
				b.WriteString(s[loc[2]:loc[3]])
				b.WriteString(s[loc[4]:loc[5]])
				b.WriteString(": [REDACTED]")
				last = valueStart
				continue
			}
			// An empty field: keep it, and keep looking for the next header.
			b.WriteString(s[last:valueStart])
			last = valueStart
			continue
		}
		end := authFieldEnd(s, valueStart)
		b.WriteString(s[last:loc[0]])
		b.WriteString(s[loc[2]:loc[3]]) // the boundary that starts the field
		b.WriteString(s[loc[4]:loc[5]]) // the header name
		b.WriteString(": ")
		if loc[6] >= 0 {
			b.WriteString(s[loc[6]:loc[7]]) // the scheme, when there is one
		}
		b.WriteString("[REDACTED]")
		last = end
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

// redactJSONFields redacts the string value of a JSON field whose name names a
// credential, judged by the same component rule as every other label: clientSecret
// and client_secret are one label, and bypass is not pass.
func redactJSONFields(s string) string {
	var b strings.Builder
	last, off := 0, 0
	for off < len(s) {
		m := reSigJSONKey.FindStringSubmatchIndex(s[off:])
		if m == nil {
			break
		}
		for i := range m {
			if m[i] >= 0 {
				m[i] += off
			}
		}
		key := s[m[2]:m[3]]
		off = m[1]
		// "authorization" is a credential word for a JSON field, but not for the
		// assignment passes: a header line is the header scanner's, and it keeps the
		// scheme that names the credential.
		if (!isSecretLabel(key) && !isAuthorizationField(key)) || m[1] >= len(s) || s[m[1]] != '"' {
			continue
		}
		end := m[1] + 1
		for end < len(s) {
			if s[end] == '\\' {
				end += 2 // an escape takes the next byte with it, when there is one
				continue
			}
			if s[end] == '"' {
				end++
				break
			}
			end++
		}
		if end > len(s) {
			end = len(s) // a value truncated mid-escape ends at the buffer
		}
		b.WriteString(s[last:m[0]])
		b.WriteString(`"` + key + `":"[REDACTED]"`)
		last = end
		off = end
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

var passiveSecretPatterns = []secretPattern{
	{"aws_access_key", "high", []string{"AKIA"}, regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`)},
	{"github_token", "high", []string{"ghp_", "gho_", "ghu_", "ghs_", "github_pat_"}, regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b`)},
	{"stripe_live_key", "high", []string{"sk_live_"}, regexp.MustCompile(`\bsk_live_[0-9A-Za-z]{16,}\b`)},
	{"slack_token", "high", []string{"xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"}, regexp.MustCompile(`\bxox[baprs]-[0-9A-Za-z-]{10,}\b`)},
	{"google_api_key", "info", []string{"AIza"}, regexp.MustCompile(`\bAIza[0-9A-Za-z_\-]{35}\b`)},
	{"private_key_pem", "high", []string{"PRIVATE KEY-----"}, regexp.MustCompile(`-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----`)},
}

func hasAnyNeedle(s string, needles []string, fold bool) bool {
	for _, n := range needles {
		if fold {
			if containsASCIIFold(s, n) {
				return true
			}
		} else if strings.Contains(s, n) {
			return true
		}
	}
	return false
}

var (
	// A cookie field carries several pairs, and only the first key is one of the
	// names above, so the whole field value goes. The field starts a line or
	// follows a ';' separator: inside an object literal the rest of the line is
	// other fields, not a cookie value.
	reSigCookieField = regexp.MustCompile(`(?im)^[ \t]*(cookie|set-cookie)[ \t]*:[ \t]*[^\s][^\r\n]*`)
)

// redactInlineCookieFields redacts a cookie field that starts mid-line. The
// value ends at the line end, at '}', or at a ',' that begins another key, so an
// object literal's later fields survive while a Set-Cookie value keeps its
// "Expires=Wed, 21 Oct ..." date. A field with no value on its own line is left
// alone, so the quoted pass can redact a value on the line below.
func redactInlineCookieFields(s string) string {
	var b strings.Builder
	for {
		loc := reSigCookieInlineStart.FindStringSubmatchIndex(s)
		if loc == nil {
			b.WriteString(s)
			return b.String()
		}
		name := s[loc[2]:loc[3]]
		valueStart := loc[1] - 1
		end := cookieFieldEnd(s, valueStart)
		b.WriteString(s[:loc[0]+1])
		b.WriteString(name)
		b.WriteString("=[REDACTED]")
		s = s[end:]
	}
}

// containsASCIIFold reports whether s contains lowercase ASCII needle ignoring
// ASCII case, without allocating.
func containsASCIIFold(s, needle string) bool {
	if len(needle) == 0 || len(s) < len(needle) {
		return false
	}
	first := needle[0]
	limit := len(s) - len(needle)
	for i := 0; i <= limit; i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != first {
			continue
		}
		match := true
		for j := 1; j < len(needle); j++ {
			cj := s[i+j]
			if cj >= 'A' && cj <= 'Z' {
				cj += 'a' - 'A'
			}
			if cj != needle[j] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

var (
	reSigJWTInlineCI = regexp.MustCompile(`(?i)\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)
)

// redactKeyValueAssignments redacts "key=value" and "key: value" pairs whose key
// names a credential. The scan advances past the key, never past a value, so a
// rejected label cannot hide the assignment nested inside its value
// ("url=token=...") and a chain of rejected keys cannot make the scan quadratic.
func redactKeyValueAssignments(s string) string {
	var b strings.Builder
	last, off := 0, 0
	for off < len(s) {
		m := reSigKVKey.FindStringSubmatchIndex(s[off:])
		if m == nil {
			break
		}
		for i := range m {
			if m[i] >= 0 {
				m[i] += off
			}
		}
		key := s[m[2]:m[3]]
		off = m[1]
		if !isSecretLabel(key) {
			continue
		}
		end, ok := signalValueEnd(s, m[0], m[1])
		if !ok {
			continue
		}
		b.WriteString(s[last:m[0]])
		b.WriteString(key)
		b.WriteString("=[REDACTED]")
		last = end
		off = end
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

var (
	reSigExtraKeys = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z_-]{8,}\b`),
		regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{16,}\b`),
		regexp.MustCompile(`\bglpat-[A-Za-z0-9_-]{12,}\b`),
		regexp.MustCompile(`\bya29\.[A-Za-z0-9._-]{12,}\b`),
		regexp.MustCompile(`\bnpm_[A-Za-z0-9]{16,}\b`),
		regexp.MustCompile(`\bhf_[A-Za-z0-9]{16,}\b`),
		regexp.MustCompile(`(?i)\b(?:bearer|basic)[\s+:_-]+[A-Za-z0-9._~+/=-]{6,}`),
	}
)

// redactInlineUserinfo replaces the password of a URL authority inside a line
// of text, keeping the user name and the host so the line still names what it
// talks about. har.go's redactURLUserinfo does the same for a value that is a
// whole URL and drops the user name with it; a signal detail is prose with a
// URL in it, so the URL cannot be parsed out of the line.
func redactInlineUserinfo(s string) string {
	return reSigURLUserinfo.ReplaceAllString(s, "$1$2:[REDACTED]@")
}

// redactEncodedAssignments redacts the value of an assignment whose separator
// is written %3D or &#x3D;: one decode away from a plain "password=...".
func redactEncodedAssignments(s string) string {
	var b strings.Builder
	last, off := 0, 0
	for off < len(s) {
		m := reSigEncodedKey.FindStringSubmatchIndex(s[off:])
		if m == nil {
			break
		}
		for i := range m {
			if m[i] >= 0 {
				m[i] += off
			}
		}
		key := s[m[2]:m[3]]
		off = m[1]
		if !isSecretLabel(key) {
			continue
		}
		end := m[1]
		quoted := end < len(s) && (s[end] == '"' || s[end] == '\'')
		if quoted {
			// password%3D"value" keeps its quotes: the separator is the assignment,
			// the quotes are the delimiter.
			quote := s[end]
			end++
			for end < len(s) {
				if s[end] == '\\' && end+1 < len(s) {
					end += 2
					continue
				}
				if s[end] == quote {
					end++
					break
				}
				end++
			}
			if end > len(s) {
				end = len(s)
			}
			b.WriteString(s[last:m[0]])
			b.WriteString(key)
			b.WriteString(s[m[4]:m[5]])
			b.WriteString(string(quote))
			b.WriteString("[REDACTED]")
			if end > m[1]+1 && s[end-1] == quote {
				b.WriteString(string(quote))
			}
			last = end
			off = end
			continue
		}
		for end < len(s) {
			c := s[end]
			if c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '&' || c == ';' ||
				c == '|' || c == ',' || c == '"' || c == '\'' {
				break
			}
			end++
		}
		if end == m[1] {
			continue
		}
		b.WriteString(s[last:m[0]])
		b.WriteString(key)
		b.WriteString(s[m[4]:m[5]])
		b.WriteString("[REDACTED]")
		last = end
		off = end
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

func redactQuotedAssignments(s string) string {
	var b strings.Builder
	last, off := 0, 0
	for off < len(s) {
		m := reSigQuotedKey.FindStringSubmatchIndex(s[off:])
		if m == nil {
			break
		}
		for i := range m {
			if m[i] >= 0 {
				m[i] += off
			}
		}
		key := s[m[2]:m[3]]
		off = m[1]
		if m[1] >= len(s) || (s[m[1]] != '"' && s[m[1]] != '\'') {
			continue // no quoted value after this label
		}
		quote := s[m[1]]
		end := m[1] + 1
		for end < len(s) {
			if s[end] == '\\' {
				end += 2 // an escape takes the next byte with it, when there is one
				continue
			}
			if s[end] == quote {
				end++
				break
			}
			end++
		}
		if end > len(s) {
			end = len(s) // a value truncated mid-escape ends at the buffer
		}
		value := s[m[1]:end]
		if len(value) > 2 && (value[1] == '\'' || value[1] == '"') {
			continue // a quoted fragment, not a value
		}
		if !isSecretLabel(key) {
			continue
		}
		b.WriteString(s[last:m[2]])
		b.WriteString(key)
		b.WriteString("=[REDACTED]")
		last = end
		off = end
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

var (
	reSigJWTInline = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*\b`)
)

func sanitizeSignalPathSegment(rawSeg, decoded, prevLabel string) string {
	if matchesSecretValue(rawSeg) || matchesSecretValue(decoded) {
		return "{secret}"
	}
	if looksLikeJWTSegment(rawSeg) || looksLikeJWTSegment(decoded) {
		return "{token}"
	}
	if looksLikeSecretKVSegment(rawSeg) || looksLikeSecretKVSegment(decoded) {
		return "{secret}"
	}
	if reSigNumeric.MatchString(decoded) {
		return "{id}"
	}
	if reSigUUID.MatchString(decoded) {
		return "{uuid}"
	}
	if reSigHex.MatchString(decoded) {
		return "{hex}"
	}
	if looksLikeOpaqueTokenSegment(rawSeg) || looksLikeOpaqueTokenSegment(decoded) {
		return "{token}"
	}
	if prevLabel != "" && sensitiveParentSegments[prevLabel] && len(decoded) >= 6 && !benignSubRouteActions[strings.ToLower(decoded)] {
		return "{token}"
	}
	return ""
}

func normalizeSegmentLabel(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.ReplaceAll(s, "-", "")
	s = strings.ReplaceAll(s, "_", "")
	return s
}

var (
	// An Authorization header carries a credential whatever its scheme. The
	// value patterns catch Bearer and Basic; a Digest response and a SigV4
	// signature are neither, and a SigV4 signature is replayable inside its
	// window. The scheme stays: it is what the line is about.
	// The scheme is only a scheme when a space follows it: a bare credential is
	// not one, and reading it as one left all but its first word in the clear.
	reSigAuthStart = regexp.MustCompile(`(?i)(^|[;\s])((?:proxy-)?authorization)[ \t]*:[ \t]*([A-Za-z][A-Za-z0-9-]*[ \t]+)?`)
)

// authFieldEnd returns the index just past an Authorization value that starts at
// valueStart. A quoted value ends at its closing quote, so a sibling field of an
// object literal survives; an unquoted one runs to the end of the line, because a
// Digest or SigV4 value is a comma-separated parameter list of its own and a comma
// inside it does not start another field.
func authFieldEnd(s string, valueStart int) int {
	if valueStart < len(s) && (s[valueStart] == '"' || s[valueStart] == '\'') {
		quote := s[valueStart]
		for j := valueStart + 1; j < len(s); j++ {
			switch s[j] {
			case '\\':
				j++
			case quote:
				return j + 1
			case '\r', '\n':
				return j
			}
		}
		return len(s)
	}
	for j := valueStart; j < len(s); j++ {
		switch s[j] {
		case '"', '\'':
			// A quoted parameter can hold a brace: Authorization: Custom opaque="a}b".
			quote := s[j]
			j++
			for j < len(s) && s[j] != quote {
				if s[j] == '\\' {
					j++
				}
				j++
			}
		case '\r', '\n', '}':
			return j
		}
	}
	return len(s)
}

var (
	// The key is judged by its components, like every other label: a qualifier
	// may come before or after the credential word, but the word itself has to be
	// a whole component, so "bypass" and "compass" are not password labels.
	// The field name only; the value is scanned and the label is judged by the
	// same component rule as every other label.
	reSigJSONKey = regexp.MustCompile(`"([A-Za-z0-9_. -]+)"\s*:\s*`)
)

// isSecretLabel reports whether any component of a label names a credential.
func isSecretLabel(label string) bool {
	// Public metadata that merely names a credential word is not a credential.
	if isPublicMetadataLabel(label) {
		return false
	}
	// A label that is itself a credential word stays one, whatever its casing:
	// splitting "OAuth" would leave "o" and "auth".
	if signalSecretWords[strings.ToLower(strings.TrimSpace(label))] {
		return true
	}
	parts := labelComponents(label)
	for _, part := range parts {
		if signalSecretWords[part] || signalSecretWords[strings.TrimRight(part, "0123456789")] {
			return true
		}
	}
	// A split at a camel hump can cut a credential word in two ("APIkey" gives
	// "ap" + "ikey", "OAuth" gives "o" + "auth"), so adjacent components are
	// tested joined as well.
	for i := 0; i+1 < len(parts); i++ {
		if signalSecretWords[parts[i]+parts[i+1]] {
			return true
		}
	}
	return false
}

// redactQuotedAssignments redacts a quoted value that follows a secret label.
// A quoted span whose own text opens with a quote is a quoted fragment, the
// shape an SQL error leaves behind ("unrecognized token: \"'foo\""), not a
// value: it names the offending token, so it stays readable.
// isAuthorizationField reports whether a field name is an Authorization header.
func isAuthorizationField(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "authorization", "proxy-authorization":
		return true
	}
	return false
}

type secretPattern struct {
	name     string
	severity string
	needles  []string // case-sensitive fast prefilter: at least one must appear before regex runs
	re       *regexp.Regexp
}

// cookieFieldEnd returns the index just past the cookie value that starts at
// valueStart.
func cookieFieldEnd(s string, valueStart int) int {
	for j := valueStart; j < len(s); j++ {
		switch s[j] {
		case '\r', '\n', '}':
			return j
		case ',':
			k := j + 1
			for k < len(s) && (s[k] == ' ' || s[k] == '\t') {
				k++
			}
			m := k
			for m < len(s) && isCookieKeyByte(s[m]) {
				m++
			}
			for m < len(s) && (s[m] == ' ' || s[m] == '\t') {
				m++
			}
			if m > k && m < len(s) && (s[m] == ':' || s[m] == '=') {
				return j
			}
		}
	}
	return len(s)
}

var (
	reSigCookieInlineStart = regexp.MustCompile(`(?i)[;\s](cookie|set-cookie)[ \t]*:[ \t]*[^\s]`)
)

var (
	// The label is matched loosely and then judged by isSecretLabel, so a
	// compound label (client_secret, private_key, oauth_token) and a label
	// spelled with a space (api key) are the same label as the bare word. The
	// value must carry something other than digits: "token:8080" is a host and
	// port, not an assignment.
	// The key only: the value is scanned separately, so a rejected label never
	// swallows the assignment nested inside its value ("url=token=...").
	reSigKVKey = regexp.MustCompile(`\b([A-Za-z0-9_.+-]+)[ \t]*[:=][ \t]*`)
)

func signalValueEnd(s string, keyStart, start int) (end int, ok bool) {
	i := start
	hasNonDigit := false
	for i < len(s) {
		c := s[i]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '&' || c == ';' ||
			c == '|' || c == ',' || c == '"' || c == '\'' || c == ')' || c == '?' {
			break
		}
		if c < '0' || c > '9' {
			hasNonDigit = true
		}
		i++
	}
	if i == start {
		return start, false
	}
	value := s[start:i]
	// A URL authority is written "host:port/path", so only a ":" pair can be
	// one: a value after "=" is an assignment ("password=8080/api").
	if strings.HasSuffix(strings.TrimRight(s[keyStart:start], " \t"), ":") {
		if strings.Contains(value, "/") && portThenPath(value) {
			return start, false
		}
		// A bare run of digits is a port only where a host is expected: after a
		// scheme's "//", after a userinfo "@", or as the value of a header that
		// carries a host. Anywhere else "token:1234" is a labelled value.
		if !hasNonDigit && isHostContext(s, keyStart) {
			return start, false
		}
	}
	return i, true
}

var (
	// A URL authority can carry a password: "scheme://user:secret@host". The
	// host:port shape the assignment pass deliberately leaves alone has no '@',
	// so a userinfo password is caught only here.
	// The user name may be empty ("redis://:pw@host"), and both captures stop at
	// '?' and '#' so "https://host?name:pw@example.com" is not read as userinfo.
	// The password capture keeps '@' so a password that contains one is masked
	// through the last '@' of the authority, not just to the first.
	reSigURLUserinfo = regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://)([^/\s:@?#]*):([^/\s?#]+)@`)
)

var (
	// An assignment whose separator survived URL or HTML encoding is still an
	// assignment to whoever pastes the value into a tool.
	reSigEncodedKey = regexp.MustCompile(`(?i)\b([A-Za-z0-9_.+-]+)(%3d|&#x3d;|&equals;)`)
)

var (
	// A quoted value may sit on the line below its label. Only a quote can follow,
	// so this cannot swallow the next field. The value is a capture group of its
	// own so that redactQuotedAssignments can tell a value from a quoted fragment.
	reSigQuotedKey = regexp.MustCompile(`\b([A-Za-z0-9_.+-]+)[ \t]*[:=][ \t]*(?:\r?\n[ \t]*)?`)
)

func looksLikeOpaqueTokenSegment(s string) bool {
	if len(s) < 16 || looksLikeReadableRouteSegment(s) {
		return false
	}
	var hasLower, hasUpper, hasDigit, hasBase64Mark bool
	caseSwitches := 0
	prevCase := 0 // 1=lower, 2=upper
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'a' && c <= 'z':
			hasLower = true
			if prevCase == 2 {
				caseSwitches++
			}
			prevCase = 1
		case c >= 'A' && c <= 'Z':
			hasUpper = true
			if prevCase == 1 {
				caseSwitches++
			}
			prevCase = 2
		case c >= '0' && c <= '9':
			hasDigit = true
		case c == '=' || c == '+':
			hasBase64Mark = true
		case c == '-' || c == '_' || c == '.' || c == '~':
		default:
			return false
		}
	}
	if hasDigit && (hasLower || hasUpper) {
		return true
	}
	if hasBase64Mark {
		return true
	}
	if hasUpper && !hasLower {
		return true
	}
	if hasUpper && hasLower && (len(s) >= 20 || caseSwitches >= 3) {
		return true
	}
	return false
}

var sensitiveParentSegments = map[string]bool{
	"token": true, "tokens": true, "secret": true, "secrets": true,
	"apikey": true, "accesskey": true, "jwt": true, "bearer": true,
	"sessionid": true, "accesstoken": true, "refreshtoken": true,
	"reset": true, "resettoken": true, "passwordreset": true, "resetpassword": true,
	"record": true, "records": true, "verify": true, "confirm": true,
	"activate": true, "invite": true, "invites": true, "invitation": true, "invitations": true,
	"unsubscribe": true, "callback": true, "magic": true, "magiclink": true,
	"recovery": true, "recover": true, "password": true,
	"authcode": true, "credential": true, "credentials": true,
}

var benignSubRouteActions = map[string]bool{
	"list": true, "create": true, "new": true, "delete": true, "revoke": true,
	"refresh": true, "verify": true, "validate": true, "status": true,
	"info": true, "rotate": true, "issue": true, "exchange": true,
	"introspect": true, "check": true, "confirm": true, "password": true,
	"request": true, "complete": true, "submit": true, "cancel": true,
	"export": true, "search": true, "upload": true, "download": true,
	"forgot": true, "change": true, "update": true, "account": true,
	"google": true, "github": true, "microsoft": true, "apple": true,
	"okta": true, "oidc": true, "saml": true, "oauth": true,
	"accept": true, "decline": true, "manager": true, "health": true,
	"summary": true, "count": true, "schema": true, "types": true,
	"all": true, "edit": true, "view": true, "settings": true,
	"config": true, "profile": true, "help": true, "login": true,
	"logout": true, "register": true, "signup": true, "start": true,
	"finish": true, "send": true, "resend": true, "email": true,
	"phone": true, "sms": true, "totp": true, "mfa": true,
	"sso": true, "webhook": true, "webhooks": true,
}

func matchesSecretValue(s string) bool {
	if s == "" {
		return false
	}
	for _, pat := range passiveSecretPatterns {
		if hasAnyNeedle(s, pat.needles, false) && pat.re.MatchString(s) {
			return true
		}
	}
	for _, re := range reSigExtraKeys {
		if re.MatchString(s) {
			return true
		}
	}
	return false
}

var (
	reSigNumeric = regexp.MustCompile(`^\d+$`)
)

var (
	reSigHex = regexp.MustCompile(`^[0-9a-fA-F]{16,}$`)
)

func looksLikeSecretKVSegment(s string) bool {
	// Check matrix parameters (e.g. "page;jsessionid=SECRET") as well as direct k=v.
	for _, part := range strings.Split(s, ";") {
		if k, v, ok := strings.Cut(part, "="); ok && strings.TrimSpace(v) != "" && hasSensitiveKeyName(k) {
			return true
		}
		if k, v, ok := strings.Cut(part, ":"); ok && strings.TrimSpace(v) != "" && hasSensitiveKeyName(k) {
			return true
		}
	}
	return false
}

var (
	reSigUUID = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
)

// isPublicMetadataLabel reports whether a label names public metadata. Case and
// separators are ignored, so package_signature, packageSignature and
// PACKAGE-SIGNATURE are the same label.
func isPublicMetadataLabel(label string) bool {
	var b strings.Builder
	for _, r := range strings.ToLower(label) {
		switch r {
		case '_', '-', '.', ' ':
			continue
		}
		b.WriteRune(r)
	}
	return signalPublicMetadataLabels[b.String()]
}

// signalSecretWords are the label components that name a credential. A label
// is judged by its components, not as one word: client_secret, private_key,
// oauth_token and "api key" all end in one, while keyboard and monkey are not
// split into one. The scanner used to test the whole label against a word list,
// so every compound label a real configuration uses went out in clear.
var signalSecretWords = map[string]bool{
	"password": true, "passwd": true, "pwd": true, "pass": true, "passphrase": true,
	"secret": true, "key": true, "token": true, "credential": true, "creds": true,
	"cookie": true, "jwt": true, "sig": true, "signature": true, "session": true,
	"sessionid": true, "sid": true, "csrf": true, "xsrf": true, "bearer": true,
	"oauth": true, "nonce": true,
	// The joined spellings are one component, not a qualifier plus a word, and
	// they are what a banner or a query string actually prints.
	"apikey": true, "accesskey": true, "authtoken": true, "accesstoken": true,
	"refreshtoken": true, "csrftoken": true, "xsrftoken": true,
	"phpsessid": true, "jsessionid": true, "sessid": true,
}

// labelComponents splits a label at its separators and at its camelCase humps, so
// "clientSecret", "client_secret" and "CLIENT-SECRET" are the same two components
// and "bypass" is one word rather than "by" + "pass".
func labelComponents(label string) []string {
	var parts []string
	for _, word := range strings.FieldsFunc(label, func(r rune) bool {
		return r == '_' || r == '-' || r == '.' || r == ' '
	}) {
		start := 0
		for i := 1; i < len(word); i++ {
			if word[i] < 'A' || word[i] > 'Z' {
				continue
			}
			prevUpper := word[i-1] >= 'A' && word[i-1] <= 'Z'
			// A hump starts at a capital that follows a lower-case letter
			// ("clientSecret") or that ends an acronym ("DBPassword").
			nextLower := i+1 < len(word) && word[i+1] >= 'a' && word[i+1] <= 'z'
			if !prevUpper || nextLower {
				parts = append(parts, strings.ToLower(word[start:i]))
				start = i
			}
		}
		parts = append(parts, strings.ToLower(word[start:]))
	}
	return parts
}

func isCookieKeyByte(c byte) bool {
	return c == '_' || c == '-' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

// portThenPath reports whether value is a port with an optional path, the shape
// a URL authority leaves behind ("8080/api"). A secret that merely contains a
// slash, such as "abc/def", is not that shape and is still redacted.
func portThenPath(value string) bool {
	i := 0
	for i < len(value) && value[i] >= '0' && value[i] <= '9' {
		i++
	}
	// A port has at most five digits; a longer run of digits is a secret.
	if i == 0 || i > 5 {
		return false
	}
	if i == len(value) {
		return true
	}
	if value[i] != '/' {
		return false
	}
	// A doubled slash is not an authority path: it is the prefix a Google
	// OAuth refresh token carries ("1//0g...").
	return i+1 >= len(value) || value[i+1] != '/'
}

// isHostContext reports whether the pair at start is written where a host is
// expected: after a scheme's "//", after a userinfo "@", or as the value of a
// header that carries a host.
func isHostContext(s string, start int) bool {
	if start >= 2 && (s[start-2:start] == "//" || s[start-1:start] == "@") {
		return true
	}
	return signalHostHeaderBefore(s, start)
}

func looksLikeReadableRouteSegment(s string) bool {
	if segmentContainsSensitiveWord(s) {
		return false
	}
	if reSigCamelIdentifier.MatchString(s) {
		return true
	}
	if strings.Contains(s, "_") && !strings.ContainsAny(s, "-.=+~") {
		parts := strings.Split(s, "_")
		if len(parts) >= 2 {
			allUpperWords := true
			for _, p := range parts {
				if !reSigUpperSnakeWord.MatchString(p) {
					allUpperWords = false
					break
				}
			}
			if allUpperWords {
				return true
			}
		}
	}
	if strings.ContainsAny(s, "-_") && !strings.ContainsAny(s, ".=+~") {
		var sep string
		switch {
		case strings.Contains(s, "-") && !strings.Contains(s, "_"):
			sep = "-"
		case strings.Contains(s, "_") && !strings.Contains(s, "-"):
			sep = "_"
		default:
			return false
		}
		parts := strings.Split(s, sep)
		if len(parts) >= 2 {
			hasAlphaWord := false
			for _, p := range parts {
				if !reSigReadableKebabPart.MatchString(p) && !reSigReadableVersion.MatchString(p) {
					return false
				}
				if len(p) >= 4 && !strings.ContainsAny(p, "0123456789") {
					hasAlphaWord = true
				}
			}
			if hasAlphaWord {
				return true
			}
		}
	}
	return false
}

func hasSensitiveKeyName(k string) bool {
	lk := strings.ToLower(strings.TrimSpace(k))
	if lk == "" {
		return false
	}
	for _, kw := range sensitiveSegmentKeywords {
		if strings.Contains(lk, kw) {
			return true
		}
	}
	return false
}

// signalPublicMetadataLabels are the labels whose value is public recon or
// build metadata even though the label names a credential word: a package
// signature, a public key and the name of an OAuth provider are all printed in
// manifests, SBOMs and discovery documents, and main preserved them. They are
// matched whole, before the component rule runs, so narrowing the compound
// match does not take auth headers, SigV4 or token values with it.
var signalPublicMetadataLabels = map[string]bool{
	"packagesignature": true,
	"publickey":        true,
	"oauthprovider":    true,
}

// signalHostHeaderBefore reports whether the pair at start is the value of a
// header that carries a host ("Host: token:8080").
func signalHostHeaderBefore(s string, start int) bool {
	i := start
	for i > 0 && (s[i-1] == ' ' || s[i-1] == '\t') {
		i--
	}
	if i == 0 || s[i-1] != ':' {
		return false
	}
	if i >= 2 && s[i-2] == ':' {
		return signalHostHeaders[":authority"]
	}
	j := i - 1
	for j > 0 && isHeaderNameByte(s[j-1]) {
		j--
	}
	return signalHostHeaders[strings.ToLower(s[j:i-1])]
}

var (
	reSigReadableKebabPart = regexp.MustCompile(`^[a-z]{2,}[0-9]{0,4}$`)
)

var (
	reSigReadableVersion = regexp.MustCompile(`^v[0-9]{1,2}$`)
)

func segmentContainsSensitiveWord(s string) bool {
	words := splitSegmentWords(s)
	if len(words) == 0 {
		return false
	}
	hasKey := false
	hasKeyPair := false
	for _, w := range words {
		if sensitiveRouteSegmentWords[w] {
			return true
		}
		if w == "key" || w == "keys" {
			hasKey = true
		}
		if sensitiveKeyPairWords[w] {
			hasKeyPair = true
		}
	}
	return hasKey && hasKeyPair
}

var (
	reSigCamelIdentifier = regexp.MustCompile(`^(?:[a-z]{2,})?(?:[A-Z][a-z]{2,}){2,}$`)
)

var (
	reSigUpperSnakeWord = regexp.MustCompile(`^[A-Z]{2,}$`)
)

var sensitiveSegmentKeywords = []string{
	"key", "token", "secret", "pass", "pwd", "auth", "sig", "signature",
	"session", "sess", "sid", "jwt", "cred", "cookie", "bearer", "oauth", "nonce",
}

// redactKeyValueAssignments redacts "key=value" and "key: value" pairs, and
// leaves alone the shapes where the key is only a word that happens to appear:
// a URL authority ("http://token:8080/api"), a value that carries a path, and a
// diagnostic that quotes a fragment ("unrecognized token: \"'foo"). Those are
// context a reader needs, and none of them is an assignment.
// signalValueEnd returns the index just past an unquoted assignment value that
// starts at start, and whether the redactor should take it: the value must carry
// something other than digits ("token:8080" is a host and port), and a port with
// a path ("token:8080/api") is a URL authority, not a credential.
// signalHostHeaders are the headers whose value is a host, so a bare
// "name:port" inside one is a host and port rather than a credential.
var signalHostHeaders = map[string]bool{
	"host": true, "x-forwarded-host": true, "x-real-host": true, ":authority": true,
}

func isHeaderNameByte(c byte) bool {
	return c == '-' || c == '_' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

var sensitiveRouteSegmentWords = map[string]bool{
	"secret": true, "secrets": true,
	"token": true, "tokens": true,
	"cookie": true, "cookies": true,
	"passwd": true, "password": true, "passwords": true,
	"credential": true, "credentials": true, "cred": true, "creds": true,
	"apikey": true, "apikeys": true,
	"private": true,
	"bearer":  true,
	"jwt":     true,
	"session": true, "sessions": true,
	"sig": true, "signature": true, "signatures": true,
	"nonce": true, "nonces": true,
	"csrf": true, "xsrf": true,
}

func splitSegmentWords(s string) []string {
	var words []string
	for _, chunk := range strings.FieldsFunc(s, func(r rune) bool {
		return r == '_' || r == '-'
	}) {
		if chunk == "" {
			continue
		}
		start := 0
		for i := 1; i < len(chunk); i++ {
			prev := chunk[i-1]
			cur := chunk[i]
			prevLowerOrDigit := (prev >= 'a' && prev <= 'z') || (prev >= '0' && prev <= '9')
			curUpper := cur >= 'A' && cur <= 'Z'
			prevUpper := prev >= 'A' && prev <= 'Z'
			nextLower := i+1 < len(chunk) && chunk[i+1] >= 'a' && chunk[i+1] <= 'z'
			if (prevLowerOrDigit && curUpper) || (prevUpper && curUpper && nextLower) {
				words = append(words, strings.ToLower(chunk[start:i]))
				start = i
			}
		}
		words = append(words, strings.ToLower(chunk[start:]))
	}
	return words
}

var sensitiveKeyPairWords = map[string]bool{
	"secret": true, "val": true, "value": true,
	"token": true, "priv": true, "private": true,
	"api": true, "access": true, "auth": true, "oauth": true,
}
