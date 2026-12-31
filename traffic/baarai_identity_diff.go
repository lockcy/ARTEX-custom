package traffic

// 本文件抽取自 BaaRai/ARTEX（AGPL-3.0）的 traffic/identity_diff.go，只保留移植功能用到的声明。

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/andybalholm/brotli"
	"io"
	"reflect"
	"slices"
	"strings"
)

func identityJSON(body []byte) (any, bool) {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber() // Preserve large object IDs instead of rounding to float64.
	var value any
	if decoder.Decode(&value) != nil || decoder.Decode(new(any)) != io.EOF {
		return nil, false
	}
	return value, true
}

// Unlike the recorder's preview decoder, comparison requires a complete stream:
// corrupt, unsupported or oversized bodies must never be reported as equal.
func identityResponseBody(r io.Reader, encoding string) ([]byte, error) {
	body, err := io.ReadAll(io.LimitReader(r, identityBodyLimit+1))
	if err != nil {
		return nil, err
	}
	if len(body) > identityBodyLimit {
		return nil, errors.New("response body exceeds the 1 MiB comparison limit")
	}
	enc := ""
	for part := range strings.SplitSeq(encoding, ",") {
		switch v := strings.ToLower(strings.TrimSpace(part)); v {
		case "", "identity", "none":
		default:
			if enc != "" {
				return nil, errors.New("unsupported or stacked response Content-Encoding")
			}
			enc = v
		}
	}
	if enc == "" {
		return body, nil
	}
	var decoded io.Reader
	switch enc {
	case "gzip", "x-gzip":
		decoded, err = gzip.NewReader(bytes.NewReader(body))
	case "deflate":
		decoded, err = newDeflateReader(bytes.NewReader(body))
	case "br":
		decoded = brotli.NewReader(bytes.NewReader(body))
	case "zstd":
		decoded, err = newZstdReader(bytes.NewReader(body))
	default:
		return nil, errors.New("unsupported or stacked response Content-Encoding")
	}
	if err != nil {
		return nil, errors.New("response Content-Encoding could not be decoded completely")
	}
	if closer, ok := decoded.(io.Closer); ok {
		defer closer.Close()
	}
	body, err = io.ReadAll(io.LimitReader(decoded, identityBodyLimit+1))
	if err != nil {
		return nil, errors.New("response Content-Encoding could not be decoded completely")
	}
	if len(body) > identityBodyLimit {
		return nil, errors.New("decoded response exceeds the 1 MiB comparison limit")
	}
	return body, nil
}

// contentEncodingHeader joins every Content-Encoding header value in order so
// callers do not drop repeated lines via findHeaderValue.
func contentEncodingHeader(headers []HARHeader) string {
	var values []string
	for _, h := range headers {
		if strings.EqualFold(strings.TrimSpace(h.Name), "Content-Encoding") {
			values = append(values, h.Value)
		}
	}
	return strings.Join(values, ", ")
}

const (
	identityBodyLimit = 1 << 20
)

// diffJSONPaths collects sorted, bounded dotted JSON paths whose values differ
// between left and right (including nested object keys and array length/element
// changes). Only structural paths are emitted; no body values are returned.
func diffJSONPaths(left, right any) ([]string, bool) {
	var paths []string
	truncated := false
	var walk func(prefix string, l, r any, depth int)
	walk = func(prefix string, l, r any, depth int) {
		if reflect.DeepEqual(l, r) {
			return
		}
		if depth >= identityMaxDiffDepth {
			if prefix != "" {
				paths = append(paths, prefix)
			}
			truncated = true
			return
		}
		lm, lok := l.(map[string]any)
		rm, rok := r.(map[string]any)
		if lok && rok {
			keys := make([]string, 0, len(lm)+len(rm))
			seen := make(map[string]bool, len(lm)+len(rm))
			for k := range lm {
				if !seen[k] {
					seen[k] = true
					keys = append(keys, k)
				}
			}
			for k := range rm {
				if !seen[k] {
					seen[k] = true
					keys = append(keys, k)
				}
			}
			slices.Sort(keys)
			for _, k := range keys {
				lv, lp := lm[k]
				rv, rp := rm[k]
				next := k
				if prefix != "" {
					next = prefix + "." + k
				}
				if lp != rp {
					paths = append(paths, next)
					continue
				}
				if !reflect.DeepEqual(lv, rv) {
					walk(next, lv, rv, depth+1)
				}
			}
			return
		}
		la, laok := l.([]any)
		ra, raok := r.([]any)
		if laok && raok {
			if len(la) != len(ra) {
				if prefix != "" {
					paths = append(paths, prefix+".length")
				} else {
					paths = append(paths, "length")
				}
			}
			common := min(len(la), len(ra))
			limit := common
			if limit > identityMaxArraySample {
				limit = identityMaxArraySample
				truncated = true
			}
			for i := range limit {
				if !reflect.DeepEqual(la[i], ra[i]) {
					next := fmt.Sprintf("[%d]", i)
					if prefix != "" {
						next = fmt.Sprintf("%s[%d]", prefix, i)
					}
					walk(next, la[i], ra[i], depth+1)
				}
			}
			return
		}
		if prefix != "" {
			paths = append(paths, prefix)
		}
	}
	walk("", left, right, 0)
	slices.Sort(paths)
	if len(paths) > identityFieldLimit {
		paths = paths[:identityFieldLimit]
		truncated = true
	}
	for i, field := range paths {
		if len(field) > 128 {
			paths[i] = truncateUTF8([]byte(field), 128)
			truncated = true
		}
	}
	return paths, truncated
}

const (
	identityMaxDiffDepth = 6
)

const (
	identityMaxArraySample = 16
)

const (
	identityFieldLimit = 20
)
