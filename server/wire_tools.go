package server

import (
	"encoding/json"
	"log"
	"slices"
	"strings"

	"github.com/Autumn-27/artex/agent"
	actool "github.com/Autumn-27/norma/tool"
)

// wireRecorder 每次调用时重新读取抓包开关，运行中关闭抓包会立刻停用主动探测工具。
func (s *Server) wireRecorder() agent.WireRecorder {
	if s.m == nil || s.m.traffic == nil || !s.m.TrafficEnabled() {
		return nil
	}
	return s.m.traffic
}

// wireTools 返回主动探测工具；抓包关闭时没有这些工具，因为它们的请求必须留痕。
func (s *Server) wireTools() []actool.CoreTool {
	if s.wireRecorder() == nil {
		return nil
	}
	return agent.WireTools(s.wireRecorder)
}

// portedTools 是随主进程提供、默认只绑定 worker 的工具目录；开关只影响运行时是否提供。
func (s *Server) portedTools() []actool.CoreTool {
	return append(agent.WireTools(nil), agent.PyExecTool())
}

// seedPortedTools 把这些工具写进工具表，并把它们纳入拦截规则。
// 工具表的写入只在首次生效，管理员之后的修改不会被覆盖。
func (s *Server) seedPortedTools() {
	agents, _ := json.Marshal([]string{"worker"})
	var names []string
	for _, t := range s.portedTools() {
		names = append(names, t.Name())
		schema, _ := json.Marshal(t.InputSchema())
		if err := s.m.pg.SeedTool(t.Name(), t.Description(), schema, agents); err != nil {
			log.Printf("[tools] seed %s 失败: %v", t.Name(), err)
		}
	}
	// 每个工具只自动纳入一次，管理员之后移除就保持移除。
	const flag = "ported_tools_intercepted"
	saved, _, err := s.m.pg.GetSetting(flag)
	if err != nil || s.m.interceptor == nil {
		return
	}
	done := strings.Fields(saved)
	enabled, err := s.m.interceptor.GetEnabledTools()
	if err != nil {
		log.Printf("[intercept] 读取启用工具失败，新工具未纳入拦截: %v", err)
		return
	}
	changed := false
	for _, name := range names {
		if slices.Contains(done, name) {
			continue
		}
		done, changed = append(done, name), true
		if !slices.Contains(enabled, name) {
			enabled = append(enabled, name)
		}
	}
	if !changed {
		return
	}
	if err := s.m.interceptor.SetEnabledTools(enabled); err != nil {
		log.Printf("[intercept] 新工具纳入拦截失败: %v", err)
		return
	}
	_ = s.m.pg.SetSetting(flag, strings.Join(done, " "))
}
