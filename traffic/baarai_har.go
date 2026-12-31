package traffic

// 本文件抽取自 BaaRai/ARTEX（AGPL-3.0）的 traffic/har.go，只保留移植功能用到的声明。

import (
	"golang.org/x/net/http/httpguts"
	"strings"
)

type HARHeader struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

func findHeaderValue(headers []HARHeader, name string) string {
	for _, h := range headers {
		if strings.EqualFold(h.Name, name) {
			return h.Value
		}
	}
	return ""
}

func parseStoredResponseHead(raw string) (httpVersion, statusText string, headers []HARHeader) {
	headers = []HARHeader{}
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	if len(lines) == 0 {
		return "", "", headers
	}
	first := strings.TrimSpace(lines[0])
	if parts := strings.SplitN(first, " ", 3); len(parts) >= 2 && strings.HasPrefix(strings.ToUpper(parts[0]), "HTTP") {
		if strings.HasPrefix(strings.ToUpper(parts[0]), "HTTP/") {
			httpVersion = strings.TrimSpace(parts[0])
		}
		if len(parts) == 3 {
			statusText = strings.TrimSpace(parts[2])
		}
	}
	headers = appendParsedHeaders(headers, lines[1:])
	return httpVersion, statusText, headers
}

func parseStoredRequestHead(raw string) (httpVersion string, headers []HARHeader) {
	headers = []HARHeader{}
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	if len(lines) == 0 {
		return "", headers
	}
	first := strings.TrimSpace(lines[0])
	if parts := strings.SplitN(first, " ", 3); len(parts) == 3 && strings.HasPrefix(strings.ToUpper(parts[2]), "HTTP/") {
		httpVersion = strings.TrimSpace(parts[2])
	}
	headers = appendParsedHeaders(headers, lines[1:])
	return httpVersion, headers
}

func appendParsedHeaders(dst []HARHeader, lines []string) []HARHeader {
	for _, line := range lines {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		name := strings.TrimSpace(line[:colon])
		if name == "" || !httpguts.ValidHeaderFieldName(name) {
			continue
		}
		val := strings.TrimSpace(line[colon+1:])
		dst = append(dst, HARHeader{Name: name, Value: val})
	}
	return dst
}
