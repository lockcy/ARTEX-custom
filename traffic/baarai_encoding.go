package traffic

// 本文件抽取自 BaaRai/ARTEX（AGPL-3.0）的 traffic/encoding.go，只保留移植功能用到的声明。

import (
	"bufio"
	"compress/flate"
	"compress/zlib"
	"github.com/klauspost/compress/zstd"
	"io"
)

// HTTP deflate is zlib (RFC 9110); some servers send a raw deflate stream.
// RFC 1950 defines the zlib header. Peek because zlib.NewReader consumes bytes
// on failure, preventing a stream retry as raw flate.
func newDeflateReader(r io.Reader) (io.Reader, error) {
	br := bufio.NewReader(r)
	prefix, _ := br.Peek(2)
	if len(prefix) == 2 && prefix[0]&0x0f == 8 && prefix[0]>>4 <= 7 &&
		prefix[1]&0x20 == 0 && (uint16(prefix[0])<<8|uint16(prefix[1]))%31 == 0 {
		return zlib.NewReader(br)
	}
	return flate.NewReader(br), nil
}

// newZstdReader needs no Close: with a concurrency of 1 it starts no goroutines.
// RFC 9659 caps the window of HTTP zstd at 8 MB.
func newZstdReader(r io.Reader) (io.Reader, error) {
	return zstd.NewReader(r, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxWindow(8<<20))
}
