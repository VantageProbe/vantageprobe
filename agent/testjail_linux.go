//go:build linux

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

// The jail is Landlock, the kernel's own way for a program to give up access (Linux 5.13 and later). It needs no privilege, no mounts and no
// container setting, so it works in the agent's container as it is documented. Besides files, a process in a Landlock domain cannot inspect
// (ptrace, /proc/PID/environ, /proc/PID/mem) any process outside it: not the agent, not the container's init, not another run.
const (
	sysLandlockCreate   = 444
	sysLandlockAddRule  = 445
	sysLandlockRestrict = 446

	prSetDumpable   = 4
	prCapbsetRead   = 23
	prCapbsetDrop   = 24
	prSetNoNewPrivs = 38
	oPath           = 0x200000

	fsExecute    = 1 << 0
	fsWriteFile  = 1 << 1
	fsReadFile   = 1 << 2
	fsReadDir    = 1 << 3
	fsRefer      = 1 << 13
	fsTruncate   = 1 << 14
	fsAllV1      = 1<<13 - 1 // execute to make_sym
	fsForFile    = fsExecute | fsWriteFile | fsReadFile | fsTruncate
	fsRead       = fsExecute | fsReadFile | fsReadDir
	scopeUnixSig = 1<<0 | 1<<1 // abstract unix sockets and signals, both limited to the domain
)

func landlockABI() int {
	v, _, e := syscall.Syscall(sysLandlockCreate, 0, 0, 1)
	if e != 0 {
		return 0
	}
	return int(v)
}

// jailProbe says whether tests can be jailed here, by jailing a program that does nothing.
func jailProbe() (bool, string) {
	if landlockABI() < 1 {
		return false, "the kernel has no Landlock, or it is turned off (Linux 5.13 or later has it)"
	}
	spec, _ := json.Marshal(jail{Tests: os.TempDir()})
	if out, err := exec.Command(jailBinary, jailCommand, string(spec), "true").CombinedOutput(); err != nil {
		return false, "Landlock could not be used: " + firstLine(string(out), err)
	}
	return true, ""
}

// hideProcess keeps other programs of the same user from reading this process's memory and environment. The kernel does it by itself for a
// program that gained a capability, but not when the container drops NET_RAW or the agent runs outside the image.
func hideProcess() {
	_, _, _ = syscall.RawSyscall(syscall.SYS_PRCTL, prSetDumpable, 0, 0)
}

// runJailed is "agent __jailed <jail> <program> <arguments>": it puts the jail on and becomes the program. If anything about the jail fails the
// program is not started.
func runJailed(args []string) int {
	fail := func(err error) int {
		fmt.Fprintln(os.Stderr, "Error: the test could not be isolated:", err)
		return 126
	}
	if len(args) < 2 {
		return fail(errors.New("nothing to run"))
	}
	var j jail
	if err := json.Unmarshal([]byte(args[0]), &j); err != nil {
		return fail(err)
	}
	program, err := exec.LookPath(args[1])
	if err != nil {
		return fail(err)
	}
	runtime.LockOSThread() // the jail is put on this thread, and the program replaces the process from it
	if err := enterJail(j); err != nil {
		return fail(err)
	}
	return fail(syscall.Exec(program, args[1:], os.Environ()))
}

func enterJail(j jail) error {
	abi := landlockABI()
	if j.MaxABI > 0 && j.MaxABI < abi {
		abi = j.MaxABI
	}
	if abi < 1 {
		return errors.New("the kernel has no Landlock")
	}
	handled := uint64(fsAllV1)
	if abi >= 2 {
		handled |= fsRefer
	}
	if abi >= 3 {
		handled |= fsTruncate
	}
	attr := [3]uint64{handled, 0, 0} // files, network, scopes
	size := uintptr(8)
	if abi >= 6 {
		attr[2], size = scopeUnixSig, 24
	}
	fd, _, e := syscall.Syscall(sysLandlockCreate, uintptr(unsafe.Pointer(&attr)), size, 0)
	if e != 0 {
		return fmt.Errorf("landlock_create_ruleset: %w", e)
	}
	defer syscall.Close(int(fd))
	r := ruleset{fd: fd, handled: handled}

	for _, p := range j.Write {
		if err := r.allow(p, handled); err != nil {
			return err // without its own folder the run cannot work
		}
	}
	r.allowTree("/", hiddenPaths(j.Hide), false)
	if j.Tests != "" {
		r.allowTree(realPath(j.Tests), hiddenPaths(j.Hide), true)
	}
	for _, p := range j.Read {
		_ = r.allow(p, fsRead)
	}
	_ = r.allow("/dev", fsRead|fsWriteFile|fsTruncate)
	_ = r.allow("/dev/shm", handled)         // Chromium's shared memory
	_ = r.allow("/proc", fsRead|fsWriteFile) // Chromium's sandbox writes its own uid_map; other processes stay closed (see above)
	if r.err != nil {
		return r.err
	}
	if err := dropRootPowers(); err != nil {
		return err
	}
	if _, _, e := syscall.RawSyscall6(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0, 0, 0, 0); e != 0 {
		return fmt.Errorf("no_new_privs: %w", e)
	}
	if _, _, e := syscall.RawSyscall(sysLandlockRestrict, fd, 0, 0); e != 0 {
		return fmt.Errorf("landlock_restrict_self: %w", e)
	}
	return nil
}

// dropRootPowers takes from an agent that runs as root what lets root look past the jail (SYS_PTRACE, PERFMON, SYS_ADMIN and the like). It keeps
// only what ordinary file work as root uses: CHOWN, DAC_OVERRIDE, FOWNER, FSETID, KILL, SETGID and SETUID. An ordinary user has none to drop.
func dropRootPowers() error {
	if os.Geteuid() != 0 {
		return nil
	}
	keep := map[uintptr]bool{0: true, 1: true, 3: true, 4: true, 5: true, 6: true, 7: true}
	for c := uintptr(0); c < 64; c++ {
		if held, _, e := syscall.RawSyscall(syscall.SYS_PRCTL, prCapbsetRead, c, 0); keep[c] || e != 0 || held == 0 {
			continue
		}
		if _, _, e := syscall.RawSyscall(syscall.SYS_PRCTL, prCapbsetDrop, c, 0); e != 0 {
			return fmt.Errorf("cannot give up root's capability %d: %w", c, e)
		}
	}
	return nil
}

type ruleset struct {
	fd      uintptr
	handled uint64
	err     error // the kernel refusing a rule; a path that is not there is not an error
}

func (r *ruleset) allow(path string, access uint64) error {
	f, err := syscall.Open(path, oPath|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	defer syscall.Close(f)
	var st syscall.Stat_t
	if err := syscall.Fstat(f, &st); err != nil {
		return err
	}
	access &= r.handled
	if st.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		access &= fsForFile
	}
	if access == 0 {
		return nil
	}
	// struct landlock_path_beneath_attr is packed: 8 bytes of access, 4 of file descriptor
	var a [12]byte
	*(*uint64)(unsafe.Pointer(&a[0])) = access
	*(*int32)(unsafe.Pointer(&a[8])) = int32(f)
	if _, _, e := syscall.Syscall6(sysLandlockAddRule, r.fd, 1, uintptr(unsafe.Pointer(&a)), 0, 0, 0); e != 0 {
		r.err = fmt.Errorf("landlock_add_rule %s: %w", path, e)
		return r.err
	}
	return nil
}

// allowTree makes everything under dir readable but what is hidden. Landlock can only allow, so a folder with something hidden in it is allowed
// entry by entry, and what appears in it later is not readable. Links are left out: what they point at is allowed, or hidden, where it is.
func (r *ruleset) allowTree(dir string, hidden map[string]bool, list bool) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	if list {
		// a rule on a folder covers what is under it, so this gives the names of hidden files too, never their contents
		_ = r.allow(dir, fsReadDir)
	}
	for _, e := range entries {
		p := filepath.Join(dir, e.Name())
		switch {
		case hidden[p] || e.Type()&os.ModeSymlink != 0:
		case e.IsDir() && hidesUnder(hidden, p):
			r.allowTree(p, hidden, false)
		default:
			_ = r.allow(p, fsRead)
		}
	}
}

func hidesUnder(hidden map[string]bool, dir string) bool {
	for h := range hidden {
		if strings.HasPrefix(h, dir+"/") {
			return true
		}
	}
	return false
}

// hiddenPaths is each path as given and as it really is, so /var/run/secrets hides /run/secrets.
func hiddenPaths(paths []string) map[string]bool {
	m := map[string]bool{}
	for _, p := range paths {
		m[filepath.Clean(p)] = true
		m[realPath(p)] = true
	}
	return m
}

func realPath(p string) string {
	if q, err := filepath.EvalSymlinks(p); err == nil {
		return q
	}
	return filepath.Clean(p)
}
