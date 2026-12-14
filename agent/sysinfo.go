package main

import (
	"context"
	"net"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// systemInfo is what the Agents page shows about the machine a (server) agent runs on, so a person looking at a slow or odd location can tell what
// it is without logging in: the hardware, the operating system, whether it is a container, and the addresses it has, internal ones included.
// Deliberately no serial number and no MAC address, the same line the endpoint agent draws.
type systemInfo struct {
	Hostname     string     `json:"hostname,omitempty"`
	OSName       string     `json:"os_name,omitempty"`
	OSBuild      string     `json:"os_build,omitempty"` // the kernel release on Linux, the build elsewhere
	Arch         string     `json:"arch,omitempty"`
	Manufacturer string     `json:"manufacturer,omitempty"`
	Model        string     `json:"model,omitempty"`
	CPUModel     string     `json:"cpu_model,omitempty"`
	CPUCores     int        `json:"cpu_cores,omitempty"`
	MemTotalMB   float64    `json:"mem_total_mb,omitempty"`
	MemLimitMB   float64    `json:"mem_limit_mb,omitempty"` // a container's own limit, when it has one (it is what the agent can actually use)
	DiskTotalGB  float64    `json:"disk_total_gb,omitempty"`
	DiskFreeGB   float64    `json:"disk_free_gb,omitempty"`
	Container    bool       `json:"container,omitempty"`
	BootTime     string     `json:"boot_time,omitempty"`  // RFC 3339
	PrimaryIP    string     `json:"primary_ip,omitempty"` // the address its traffic leaves from, found without sending a packet
	Interfaces   []sysIface `json:"interfaces,omitempty"`
	CollectedAt  string     `json:"collected_at"`
}

// sysIface is one network interface that is up, with the addresses on it.
type sysIface struct {
	Name      string   `json:"name"`
	Addresses []string `json:"addresses"` // CIDR, so the subnet is visible
}

const (
	maxIfaces         = 12
	maxAddrsPerIface  = 6
	sysInfoRefreshing = 6 * time.Hour
)

// parseCgroupLimit reads a cgroup memory limit file (v2 "memory.max" or v1 "memory.limit_in_bytes"): "max", empty, or an absurd number all mean no limit.
func parseCgroupLimit(s string) float64 {
	s = strings.TrimSpace(s)
	if s == "" || s == "max" {
		return 0
	}
	n, err := strconv.ParseFloat(s, 64)
	if err != nil || n <= 0 || n >= 1<<60 {
		return 0
	}
	return n / 1048576
}

// parseBootTime reads the boot time out of /proc/stat's "btime" line.
func parseBootTime(procStat string) string {
	for _, l := range strings.Split(procStat, "\n") {
		if f := strings.Fields(l); len(f) == 2 && f[0] == "btime" {
			if sec, err := strconv.ParseInt(f[1], 10, 64); err == nil && sec > 0 {
				return time.Unix(sec, 0).UTC().Format(time.RFC3339)
			}
		}
	}
	return ""
}

// listAddresses keeps what is useful to a reader: interfaces that are up, not loopback, without link-local IPv6 noise, sorted by name so the
// list does not reorder from one report to the next.
func listAddresses(ifaces []net.Interface, addrsOf func(net.Interface) []net.Addr) []sysIface {
	out := []sysIface{}
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		var addrs []string
		for _, a := range addrsOf(ifc) {
			ipn, ok := a.(*net.IPNet)
			if !ok || ipn.IP.IsLoopback() || ipn.IP.IsLinkLocalUnicast() || ipn.IP.IsLinkLocalMulticast() {
				continue
			}
			addrs = append(addrs, ipn.String())
			if len(addrs) == maxAddrsPerIface {
				break
			}
		}
		if len(addrs) > 0 {
			out = append(out, sysIface{Name: ifc.Name, Addresses: addrs})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	if len(out) > maxIfaces {
		out = out[:maxIfaces]
	}
	return out
}

// outboundIP is the local address the system would use to reach the internet. Dialing UDP sends nothing: it only makes the kernel pick a route.
func outboundIP() string {
	c, err := net.Dial("udp", "192.0.2.1:9") // TEST-NET-1: never routed anywhere, never answered
	if err != nil {
		return ""
	}
	defer c.Close()
	if a, ok := c.LocalAddr().(*net.UDPAddr); ok && !a.IP.IsUnspecified() {
		return a.IP.String()
	}
	return ""
}

func collectSystem(ctx context.Context, hostname string) *systemInfo {
	s := &systemInfo{Hostname: hostname, Arch: runtime.GOARCH, CollectedAt: time.Now().UTC().Format(time.RFC3339)}
	if h := collectHardware(ctx); h != nil {
		s.Manufacturer, s.Model, s.CPUModel, s.CPUCores = h.Manufacturer, h.Model, h.CPUModel, h.CPUCores
		s.MemTotalMB, s.DiskTotalGB, s.DiskFreeGB, s.OSName, s.OSBuild = h.MemTotalMB, h.DiskTotalGB, h.DiskFreeGB, h.OSName, h.OSBuild
	}
	if s.OSName == "" {
		s.OSName = runtime.GOOS
	}
	if s.CPUCores == 0 {
		s.CPUCores = runtime.NumCPU()
	}
	if runtime.GOOS == "linux" {
		s.Container = inContainer(realNetProbe())
		s.MemLimitMB = parseCgroupLimit(readFile("/sys/fs/cgroup/memory.max"))
		if s.MemLimitMB == 0 {
			s.MemLimitMB = parseCgroupLimit(readFile("/sys/fs/cgroup/memory/memory.limit_in_bytes"))
		}
		if s.MemTotalMB > 0 && s.MemLimitMB >= s.MemTotalMB {
			s.MemLimitMB = 0 // a limit as large as the machine is no limit
		}
		s.BootTime = parseBootTime(readFile("/proc/stat"))
	}
	s.PrimaryIP = outboundIP()
	if ifaces, err := net.Interfaces(); err == nil {
		s.Interfaces = listAddresses(ifaces, func(i net.Interface) []net.Addr { a, _ := i.Addrs(); return a })
	}
	return s
}
