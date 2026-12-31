package traffic

// 本文件抽取自 BaaRai/ARTEX（AGPL-3.0）的 traffic/wire.go，只保留移植功能用到的声明。

import (
	"bytes"
	"strconv"
	"strings"
)

// dechunkBodyPrefix decodes up to limit bytes of a chunked body. Malformed or
// truncated input yields the valid decoded prefix.
func dechunkBodyPrefix(body []byte, limit int) []byte {
	out := make([]byte, 0, min(len(body), limit))
	for i := 0; i < len(body) && len(out) < limit; {
		nl := bytes.IndexByte(body[i:], '\n')
		if nl < 0 {
			break
		}
		line := body[i : i+nl]
		i += nl + 1
		if len(line) > 0 && line[len(line)-1] == '\r' {
			line = line[:len(line)-1]
		}
		sizeText := string(line)
		if semi := strings.IndexByte(sizeText, ';'); semi >= 0 {
			sizeText = sizeText[:semi]
		}
		sizeText = strings.TrimSpace(sizeText)
		if sizeText == "" {
			break
		}
		size, err := strconv.ParseUint(sizeText, 16, 63)
		if err != nil || size == 0 {
			break
		}
		remaining := len(body) - i
		take := int64(size)
		if take > int64(remaining) {
			take = int64(remaining)
		}
		room := int64(limit - len(out))
		if take > room {
			take = room
		}
		if take > 0 {
			out = append(out, body[i:i+int(take)]...)
		}
		if size > uint64(remaining) || len(out) >= limit {
			break
		}
		i += int(size)
		if i < len(body) && body[i] == '\r' {
			i++
			if i < len(body) && body[i] == '\n' {
				i++
			}
		} else if i < len(body) && body[i] == '\n' {
			i++
		} else {
			break
		}
	}
	return out
}
