//go:build !windows

package agent

import (
	"net"
	"os"
	"os/exec"
	"strings"
	"syscall"

	"github.com/Autumn-27/artex/internal/toolguard"
)

// startPyProc starts a local interpreter. It reads its program from the standard
// input: in the command line it would fill each list of the processes and match what a
// worker stops its own ones by. The requests come over a socket, because a pipe cannot
// carry their descriptors. What it writes before the first request goes to out.
func startPyProc(python []string, cwd string, env []string, out *os.File) (*pyProc, error) {
	syscall.ForkLock.RLock()
	ends, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err == nil {
		syscall.CloseOnExec(ends[0])
		syscall.CloseOnExec(ends[1])
	}
	syscall.ForkLock.RUnlock()
	if err != nil {
		return nil, err
	}
	own, child := os.NewFile(uintptr(ends[0]), pyExecToolName), os.NewFile(uintptr(ends[1]), pyExecToolName)
	defer own.Close()
	defer child.Close()
	channel, err := net.FileConn(own)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(python[0], python[1:]...)
	cmd.Dir, cmd.Env, cmd.Stdin, cmd.Stdout, cmd.Stderr = cwd, env, strings.NewReader(pyExecSource), out, out
	cmd.ExtraFiles = []*os.File{child}
	// The leader of a session cannot leave its process group, which kill ends.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	daemon, err := toolguard.StartDaemon(toolguard.FromEnv(), cmd)
	if err != nil {
		channel.Close()
		return nil, err
	}
	go func() {
		<-daemon.Done()
		channel.Close()
	}()
	return &pyProc{daemon: daemon, channel: channel.(*net.UnixConn), dead: daemon.Done()}, nil
}

// send writes one request. The descriptor of its output goes with the first byte.
func (p *pyProc) send(line []byte, out *os.File) error {
	if _, _, err := p.channel.WriteMsgUnix([]byte(" "), syscall.UnixRights(int(out.Fd())), nil); err != nil {
		return err
	}
	go func() { _, _ = p.channel.Write(line) }() // the end of the process ends it
	return nil
}
