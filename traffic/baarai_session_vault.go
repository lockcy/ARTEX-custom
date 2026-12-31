package traffic

// 本文件抽取自 BaaRai/ARTEX（AGPL-3.0）的 traffic/session_vault.go，只保留移植功能用到的声明。

func isHexDigit(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}
