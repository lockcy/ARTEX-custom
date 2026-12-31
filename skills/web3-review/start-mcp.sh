#!/bin/sh
# web3-review 技能的 MCP 启动器（离线 lazy gateway）。
#
# ARTEX 以 `bash /app/skills/web3-review/start-mcp.sh` 拉起本脚本（见 schema.sql §F
# 的 mcp_servers 行 web3_lazy）。脚本只做两件事，且都幂等：
#   1. 若尚无 registry，用容器内 node 跑一次 configure 生成离线 registry
#      （纯离线、零网络请求，路径自适应本机 node 与本目录绝对路径）；
#   2. exec 拉起 gateway，走 stdio 讲 MCP。
#
# 一切路径都相对本脚本所在目录解析，所以换机器/换挂载点都无需改动。
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO="$DIR/web3"
RUN="${WEB3_RUN_DIR:-$REPO/run}"

NODE=$(command -v node 2>/dev/null || true)
if [ -z "$NODE" ]; then
	for c in /usr/bin/node /usr/local/bin/node; do
		[ -x "$c" ] && NODE="$c" && break
	done
fi
[ -n "$NODE" ] || { echo "web3-review: 找不到 node" >&2; exit 1; }

if [ ! -f "$RUN/registry.json" ]; then
	# configure 遇到已存在的 out 目录会拒绝（OUTPUT_EXISTS），所以先清掉任何残留，
	# 由 configure 自己新建该目录。
	rm -rf "$RUN"
	if ! "$NODE" "$REPO/bin/artex-web3.mjs" configure \
		--config "$REPO/config/offline.example.json" \
		--out "$RUN" >/dev/null 2>&1; then
		echo "web3-review: configure 生成 registry 失败" >&2
		exit 1
	fi
fi

exec "$NODE" --max-old-space-size=256 "$REPO/gateway/src/cli.mjs" --registry "$RUN/registry.json"
