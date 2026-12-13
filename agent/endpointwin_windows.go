//go:build windows

package main

import (
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// The machine's own answers, read from kernel32 with no process started (see winStats). Each one reports ok=false when the call is not there
// or fails, and the PowerShell version takes over.

var (
	kernel32                = syscall.NewLazyDLL("kernel32.dll")
	procGetSystemTimes      = kernel32.NewProc("GetSystemTimes")
	procGlobalMemoryStatus  = kernel32.NewProc("GlobalMemoryStatusEx")
	procGetTickCount64      = kernel32.NewProc("GetTickCount64")
	procGetSystemPowerState = kernel32.NewProc("GetSystemPowerStatus")
)

func init() {
	winNative = winStats{cpu: nativeCPU, mem: nativeMem, uptime: nativeUptime, power: nativePower}
}

func ftUint64(f syscall.Filetime) uint64 { return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime) }

// systemTimes is the time every processor has spent idle, in the kernel (which includes the idle time) and in programs, since the machine started.
func systemTimes() (idle, kernel, user uint64, ok bool) {
	var i, k, u syscall.Filetime
	r, _, _ := procGetSystemTimes.Call(uintptr(unsafe.Pointer(&i)), uintptr(unsafe.Pointer(&k)), uintptr(unsafe.Pointer(&u)))
	if r == 0 {
		return 0, 0, 0, false
	}
	return ftUint64(i), ftUint64(k), ftUint64(u), true
}

var cpuLast struct {
	sync.Mutex
	idle, total uint64
	have        bool
}

// nativeCPU is how busy the processors were since the last call. The first call has nothing to compare with, so it looks twice, a moment apart.
func nativeCPU() (float64, bool) {
	cpuLast.Lock()
	defer cpuLast.Unlock()
	idle, kernel, user, ok := systemTimes()
	if !ok {
		return 0, false
	}
	total := kernel + user
	if !cpuLast.have {
		cpuLast.idle, cpuLast.total, cpuLast.have = idle, total, true
		time.Sleep(250 * time.Millisecond)
		if idle, kernel, user, ok = systemTimes(); !ok {
			return 0, false
		}
		total = kernel + user
	}
	dIdle, dTotal := idle-cpuLast.idle, total-cpuLast.total
	cpuLast.idle, cpuLast.total = idle, total
	if dTotal == 0 || dIdle > dTotal {
		return 0, false
	}
	return 100 * (1 - float64(dIdle)/float64(dTotal)), true
}

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys, AvailPhys uint64
	TotalPage, AvailPage uint64
	TotalVirt, AvailVirt uint64
	AvailExtendedVirtual uint64
}

func nativeMem() (float64, bool) {
	m := memoryStatusEx{Length: uint32(unsafe.Sizeof(memoryStatusEx{}))}
	r, _, _ := procGlobalMemoryStatus.Call(uintptr(unsafe.Pointer(&m)))
	if r == 0 || m.TotalPhys == 0 {
		return 0, false
	}
	return 100 * (1 - float64(m.AvailPhys)/float64(m.TotalPhys)), true
}

// nativeUptime is the time since the machine started, sleep included, like the boot time PowerShell would have subtracted from now.
func nativeUptime() (int64, bool) {
	if procGetTickCount64.Find() != nil {
		return 0, false
	}
	ms, _, _ := procGetTickCount64.Call()
	if ms == 0 {
		return 0, false
	}
	return int64(ms / 1000), true
}

type systemPowerStatus struct {
	ACLineStatus        byte
	BatteryFlag         byte
	BatteryLifePercent  byte
	SystemStatusFlag    byte
	BatteryLifeTime     uint32
	BatteryFullLifeTime uint32
}

// nativePower is the battery charge and whether the machine is plugged in. A machine without a battery (a desktop) is a good answer: no percentage.
func nativePower() (*int, *bool, bool) {
	var p systemPowerStatus
	r, _, _ := procGetSystemPowerState.Call(uintptr(unsafe.Pointer(&p)))
	if r == 0 {
		return nil, nil, false
	}
	if p.BatteryFlag&128 != 0 || p.BatteryLifePercent > 100 { // no battery, or the level is unknown
		return nil, nil, true
	}
	pct := int(p.BatteryLifePercent)
	// plugged in: the AC line is online (a full battery on mains is not "charging", but it is not draining either)
	var plugged *bool
	switch {
	case p.ACLineStatus == 1 || p.BatteryFlag&8 != 0:
		plugged = boolPtr(true)
	case p.ACLineStatus == 0:
		plugged = boolPtr(false)
	} // 255: unknown
	return &pct, plugged, true
}
