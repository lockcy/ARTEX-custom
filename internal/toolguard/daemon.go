package toolguard

import (
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
)

// Daemon 是活过单次工具调用的子进程（如 py_exec 的解释器）。它与一次性命令受同样的
// 内存和进程数限制，结束时连同自己派生的进程一起清理。
type Daemon struct {
	cmd        *exec.Cmd
	scope      *cgroupScope
	limit      int64
	memKilled  atomic.Bool
	killOnce   sync.Once
	done       chan struct{}
	peakMemory atomic.Int64
}

// StartDaemon 启动 cmd。调用方负责设置输入输出；cmd 会成为自己进程组的组长。
func StartDaemon(cfg Config, cmd *exec.Cmd) (*Daemon, error) {
	cfg = cfg.withDefaults()
	scope := newCgroupScope(cfg.MemoryLimitBytes(), cfg.PidsLimit)
	if cmd.SysProcAttr == nil {
		setProcessGroup(cmd)
	}
	cmd, err := startCommand(cmd, scope)
	if scope != nil {
		scope.CloseFD()
	}
	if err != nil {
		if scope != nil {
			scope.Cleanup()
		}
		return nil, err
	}
	d := &Daemon{cmd: cmd, scope: scope, limit: cfg.MemoryLimitBytes(), done: make(chan struct{})}
	if d.limit > 0 && (scope == nil || !scope.active) && watchdogAvailable() {
		go d.watch(cfg)
	}
	go func() {
		_ = cmd.Wait()
		d.reap()
		if scope != nil {
			if scope.active && scope.OOMKilled() {
				d.memKilled.Store(true)
			}
			scope.Cleanup()
		}
		close(d.done)
	}()
	return d, nil
}

// PID 返回主进程号。
func (d *Daemon) PID() int { return d.cmd.Process.Pid }

// Done 在进程结束且清理完成后关闭。
func (d *Daemon) Done() <-chan struct{} { return d.done }

// MemoryKilled 说明进程是否因超过内存上限被终止。
func (d *Daemon) MemoryKilled() bool { return d.memKilled.Load() }

// MemoryLimitBytes 返回生效的内存上限。
func (d *Daemon) MemoryLimitBytes() int64 { return d.limit }

// Kill 终止进程和它派生的全部进程，不等待结束。
func (d *Daemon) Kill() { d.killOnce.Do(d.reap) }

func (d *Daemon) reap() {
	if d.scope != nil && d.scope.active {
		d.scope.Kill()
	}
	// 先取快照再杀进程组：调用过 setsid 的后代不在组里。
	_, pids, _ := readProcessTreeMemory(d.PID(), d.PID(), 0)
	killProcessGroup(d.cmd.Process)
	killProcessIDs(pids)
}

func (d *Daemon) watch(cfg Config) {
	ticker := time.NewTicker(cfg.PollInterval)
	defer ticker.Stop()
	var overSince time.Time
	for {
		select {
		case <-d.done:
			return
		case now := <-ticker.C:
			used, _, ok := readProcessTreeMemory(d.PID(), d.PID(), 0)
			if !ok || used <= d.limit {
				overSince = time.Time{}
				continue
			}
			if overSince.IsZero() {
				overSince = now
			}
			if used-d.limit >= d.limit/4 || now.Sub(overSince) >= cfg.Grace {
				d.peakMemory.Store(used)
				d.memKilled.Store(true)
				d.Kill()
				return
			}
		}
	}
}

// PeakMemoryBytes 返回触发终止时的内存占用；由内核终止时为 0。
func (d *Daemon) PeakMemoryBytes() int64 { return d.peakMemory.Load() }
