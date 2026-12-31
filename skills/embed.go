// Package skills embeds the few skill files the control plane itself executes.
package skills

import _ "embed"

// ShodanMCP is the source of the shodan-lookup MCP server. It runs in the control
// plane with an API token, so it is taken from the binary and never from the
// skills directory, which agents can write through update_skill_file.
//
//go:embed cve-lookup/shodan_mcp.py
var ShodanMCP string
