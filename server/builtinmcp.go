package server

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/Autumn-27/artex/internal/sandbox"
	"github.com/Autumn-27/artex/internal/toolguard"
	"github.com/Autumn-27/artex/skills"
)

const (
	shodanMCPName     = "shodan-lookup"
	shodanMCPScript   = "/app/skills/cve-lookup/shodan_mcp.py"
	browserCtlMCPName = "browser-ctl"
	browserCtlScript  = "/app/skills/browser-ctl/mcp_server.py"
)

// isBuiltinShodanMCP reports whether an MCP row still points at the shipped
// script. A row the operator re-pointed at something else is launched like any
// other stdio MCP.
func isBuiltinShodanMCP(name string, args []string) bool {
	return name == shodanMCPName && contains(args, shodanMCPScript)
}

// shodanMCPEnv builds the child environment. Only SHODAN_* settings are taken from
// the row, so an edited row cannot smuggle in LD_PRELOAD and the like; the state
// directory is fixed because it holds the shared cache and daily quota.
func shodanMCPEnv(base []string, row map[string]string, stateDir string) []string {
	var extra []string
	for k, v := range row {
		if strings.HasPrefix(k, "SHODAN_") && k != "SHODAN_STATE_DIR" {
			extra = append(extra, k+"="+v)
		}
	}
	extra = append(extra, "SHODAN_STATE_DIR="+stateDir)
	return toolguard.MergeEnv(toolguard.ScrubSecrets(base), extra)
}

// newShodanMCPClient runs the shodan-lookup MCP in the control plane even when
// tasks are sandboxed. It must not run in a task container: the transparent gateway
// decrypts sandbox traffic, so the token in the request URL would be written to the
// traffic store, and the cache and daily quota have to be shared by all tasks.
// Agents only reach it through its fixed tool schema.
func newShodanMCPClient(ctx context.Context, dataDir string, row map[string]string) (*stdioMCPClient, error) {
	stateDir, err := filepath.Abs(filepath.Join(dataDir, "shodan-lookup"))
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	// -I ignores PYTHON* variables and keeps the working directory off sys.path.
	cmd := exec.Command("python3", "-I", "-B", "-c", skills.ShodanMCP)
	cmd.Dir = stateDir
	cmd.Env = shodanMCPEnv(os.Environ(), row, stateDir)
	c, err := startStdioMCP(ctx, shodanMCPName, cmd)
	if errors.Is(err, exec.ErrNotFound) {
		return nil, fmt.Errorf("shodan-lookup 需要主服务环境里有 python3；Docker 部署请升级 artex 镜像（页面一键更新只换程序，不会安装它）: %w", err)
	}
	return c, err
}

// checkBrowserCtlAvailable explains the one setup where the shipped browser-ctl row
// cannot start: local mode, where nothing provides /app/skills or its dependencies.
func checkBrowserCtlAvailable(name string, args []string) error {
	if name != browserCtlMCPName || !contains(args, browserCtlScript) {
		return nil
	}
	if mgr := sandbox.Default(); mgr != nil && mgr.Enabled() {
		return nil
	}
	if _, err := os.Stat(browserCtlScript); err == nil {
		return nil
	}
	return errors.New("browser-ctl 默认配置只适用于 Docker 沙箱；本地模式请按 skills/browser-ctl/README.md 安装依赖，并把 MCP 参数改成本机脚本路径")
}

// addBrowserCtlEnv routes browser-ctl through the recording proxy. Chromium takes the
// proxy from its own option rather than HTTP_PROXY, and browser-ctl talks to its slot
// daemon and DevTools over loopback, which must bypass HTTP_PROXY.
func addBrowserCtlEnv(env map[string]string, sandboxProxyURL string) map[string]string {
	out := make(map[string]string, len(env)+3)
	for k, v := range env {
		out[k] = v
	}
	if sandboxProxyURL != "" && out["ARTEX_BROWSER_PROXY"] == "" {
		out["ARTEX_BROWSER_PROXY"] = sandboxProxyURL
	}
	for _, k := range []string{"NO_PROXY", "no_proxy"} {
		if out[k] == "" {
			out[k] = "127.0.0.1,localhost"
		}
	}
	return out
}
