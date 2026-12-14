//go:build linux

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// The agent image gives its binary NET_RAW as a permitted capability only, not an effective one: a binary marked
// effective does not start at all where the container drops the capability, while this one starts and goes without
// raw sockets. raiseNetRaw makes it effective on every thread of the process, and the browsers and other programs the
// agent starts get none of it, because nothing is inheritable or ambient.

const (
	capNetRaw   = 13
	capVersion3 = 0x20080522
)

type capHdr struct {
	version uint32
	pid     int32
}

type capSet struct{ effective, permitted, inheritable uint32 }

func readCaps() (capHdr, [2]capSet, error) {
	h := capHdr{version: capVersion3}
	var d [2]capSet
	if _, _, e := syscall.RawSyscall(syscall.SYS_CAPGET, uintptr(unsafe.Pointer(&h)), uintptr(unsafe.Pointer(&d[0])), 0); e != 0 {
		return h, d, e
	}
	return h, d, nil
}

// raiseNetRaw reports whether the process now holds NET_RAW as an effective capability.
func raiseNetRaw() bool {
	h, d, err := readCaps()
	if err != nil {
		return false
	}
	bit := uint32(1) << capNetRaw
	if d[0].effective&bit != 0 {
		return true
	}
	if d[0].permitted&bit == 0 {
		return false
	}
	d[0].effective |= bit
	h.pid = 0
	_, _, e := syscall.AllThreadsSyscall(syscall.SYS_CAPSET, uintptr(unsafe.Pointer(&h)), uintptr(unsafe.Pointer(&d[0])), 0)
	if e == syscall.ENOTSUP { // a build with cgo (the race detector): only this thread can be changed
		_, _, e = syscall.RawSyscall(syscall.SYS_CAPSET, uintptr(unsafe.Pointer(&h)), uintptr(unsafe.Pointer(&d[0])), 0)
	}
	return e == 0
}

// sandboxProbe says whether Chromium can put its renderers in their own user, PID and network namespaces, which is
// what its sandbox needs when it does not run as root, and if not, why.
func sandboxProbe() (bool, string) {
	if os.Geteuid() == 0 {
		return false, "the agent runs as root, and Chromium's sandbox does not run as root"
	}
	if b, err := os.ReadFile("/proc/sys/kernel/apparmor_restrict_unprivileged_userns"); err == nil && strings.TrimSpace(string(b)) == "1" {
		return false, "the host's AppArmor keeps programs from using user namespaces (kernel.apparmor_restrict_unprivileged_userns=1)"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	if bin, err := exec.LookPath("unshare"); err == nil {
		// Through an ordinary program, as Chromium is started (by node): the agent itself holds a file capability, which
		// makes it and its children non-dumpable, so it could not write a child's user namespace mapping as Chromium can.
		cmd = exec.CommandContext(ctx, bin, "--user", "--map-root-user", "--pid", "--net", "--fork", "true")
	} else if bin, err := exec.LookPath("true"); err == nil {
		cmd = exec.CommandContext(ctx, bin)
		cmd.SysProcAttr = &syscall.SysProcAttr{
			Cloneflags:  syscall.CLONE_NEWUSER | syscall.CLONE_NEWPID | syscall.CLONE_NEWNET,
			UidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
			GidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}},
		}
	} else {
		return false, "cannot test user namespaces: neither unshare nor true is installed"
	}
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		why := strings.TrimSpace(lastLine(stderr.String()))
		if why == "" {
			why = err.Error()
		}
		if errors.Is(err, syscall.EPERM) || strings.Contains(strings.ToLower(why), "operation not permitted") {
			why = "user namespaces are not allowed here (the container's seccomp profile or the host forbids them)"
		}
		return false, why
	}
	return true, ""
}
