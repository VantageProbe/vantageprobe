package main

import (
	"context"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// hardwareInfo is what the machine is: shown on the device page so a person looking at a slow laptop can see what it is. Deliberately no
// serial number, no MAC address, nothing that identifies the machine beyond what its user sees in the system settings.
type hardwareInfo struct {
	Manufacturer string  `json:"manufacturer,omitempty"`
	Model        string  `json:"model,omitempty"`
	CPUModel     string  `json:"cpu_model,omitempty"`
	CPUCores     int     `json:"cpu_cores,omitempty"`
	MemTotalMB   float64 `json:"mem_total_mb,omitempty"`
	DiskTotalGB  float64 `json:"disk_total_gb,omitempty"`
	DiskFreeGB   float64 `json:"disk_free_gb,omitempty"`
	OSName       string  `json:"os_name,omitempty"`
	OSBuild      string  `json:"os_build,omitempty"`
	Domain       string  `json:"domain,omitempty"`
	Joined       string  `json:"joined,omitempty"` // domain | workgroup | cloud
}

// parseKeyValues reads "key=value" lines.
func parseKeyValues(s string) map[string]string {
	out := map[string]string{}
	for _, l := range strings.Split(strings.ReplaceAll(s, "\r", ""), "\n") {
		if k, v, ok := strings.Cut(l, "="); ok {
			out[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return out
}

func atof(s string) float64 { f, _ := strconv.ParseFloat(strings.TrimSpace(s), 64); return f }

// winHardwareScript prints the facts as key=value lines.
const winHardwareScript = "$cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue; $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue; " +
	"$cpu = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1; " +
	"$d = Get-CimInstance Win32_LogicalDisk -Filter \"DeviceID='$($env:SystemDrive)'\" -ErrorAction SilentlyContinue; " +
	"$ubr = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion' -ErrorAction SilentlyContinue).UBR; " +
	"$aad = ((dsregcmd /status 2>$null | Select-String 'AzureAdJoined') -replace '\\s','') ; " +
	"\"manufacturer=$($cs.Manufacturer)\"; \"model=$($cs.Model)\"; \"cpu_model=$($cpu.Name)\"; \"cpu_cores=$($cpu.NumberOfLogicalProcessors)\"; " +
	"\"mem_total_mb=$([math]::Round($cs.TotalPhysicalMemory / 1MB))\"; \"disk_total_gb=$([math]::Round($d.Size / 1GB))\"; \"disk_free_gb=$([math]::Round($d.FreeSpace / 1GB))\"; " +
	"\"os_name=$($os.Caption)\"; \"os_build=$($os.BuildNumber).$ubr\"; \"partofdomain=$($cs.PartOfDomain)\"; \"domain=$($cs.Domain)\"; \"aad=$aad\""

func parseWinHardware(s string) *hardwareInfo {
	kv := parseKeyValues(s)
	if len(kv) == 0 {
		return nil
	}
	h := &hardwareInfo{
		Manufacturer: kv["manufacturer"], Model: kv["model"], CPUModel: strings.Join(strings.Fields(kv["cpu_model"]), " "),
		CPUCores: int(atof(kv["cpu_cores"])), MemTotalMB: atof(kv["mem_total_mb"]), DiskTotalGB: atof(kv["disk_total_gb"]), DiskFreeGB: atof(kv["disk_free_gb"]),
		OSName: strings.TrimPrefix(kv["os_name"], "Microsoft "), OSBuild: strings.TrimSuffix(kv["os_build"], "."),
	}
	switch {
	case strings.EqualFold(kv["partofdomain"], "true"):
		h.Joined, h.Domain = "domain", kv["domain"]
	case strings.HasSuffix(strings.ToLower(kv["aad"]), ":yes"):
		h.Joined = "cloud"
	case kv["domain"] != "":
		h.Joined, h.Domain = "workgroup", kv["domain"]
	}
	return h
}

// parseDF reads `df -Pk <path>`: the size and the free space of the file system, in GB.
func parseDF(s string) (total, free float64) {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	if len(lines) < 2 {
		return 0, 0
	}
	f := strings.Fields(lines[len(lines)-1])
	if len(f) < 4 {
		return 0, 0
	}
	return atof(f[1]) / 1048576, atof(f[3]) / 1048576
}

// parseOSRelease reads PRETTY_NAME from /etc/os-release.
func parseOSRelease(s string) string {
	for k, v := range parseKeyValues(s) {
		if k == "PRETTY_NAME" {
			return strings.Trim(v, `"`)
		}
	}
	return ""
}

// parseCPUInfo returns the processor name and the number of logical processors from /proc/cpuinfo.
func parseCPUInfo(s string) (model string, cores int) {
	for _, l := range strings.Split(s, "\n") {
		k, v, ok := strings.Cut(l, ":")
		if !ok {
			continue
		}
		switch strings.TrimSpace(k) {
		case "model name":
			if model == "" {
				model = strings.Join(strings.Fields(v), " ")
			}
			cores++
		}
	}
	return model, cores
}

func collectHardware(ctx context.Context) *hardwareInfo {
	switch runtime.GOOS {
	case "windows":
		return parseWinHardware(sh(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", winHardwareScript))
	case "linux":
		h := &hardwareInfo{
			Manufacturer: strings.TrimSpace(readFile("/sys/class/dmi/id/sys_vendor")),
			Model:        strings.TrimSpace(readFile("/sys/class/dmi/id/product_name")),
			OSName:       parseOSRelease(readFile("/etc/os-release")),
			OSBuild:      strings.TrimSpace(sh(ctx, "uname", "-r")),
		}
		h.CPUModel, h.CPUCores = parseCPUInfo(readFile("/proc/cpuinfo"))
		if m := parseMeminfoTotalMB(readFile("/proc/meminfo")); m > 0 {
			h.MemTotalMB = m
		}
		h.DiskTotalGB, h.DiskFreeGB = parseDF(sh(ctx, "df", "-Pk", "/"))
		return h
	case "darwin":
		h := &hardwareInfo{
			Manufacturer: "Apple",
			Model:        strings.TrimSpace(sh(ctx, "sysctl", "-n", "hw.model")),
			CPUModel:     strings.TrimSpace(sh(ctx, "sysctl", "-n", "machdep.cpu.brand_string")),
			CPUCores:     runtime.NumCPU(),
			OSName:       strings.TrimSpace(sh(ctx, "sw_vers", "-productName")) + " " + strings.TrimSpace(sh(ctx, "sw_vers", "-productVersion")),
			OSBuild:      strings.TrimSpace(sh(ctx, "sw_vers", "-buildVersion")),
		}
		if b := atof(sh(ctx, "sysctl", "-n", "hw.memsize")); b > 0 {
			h.MemTotalMB = b / 1048576
		}
		h.DiskTotalGB, h.DiskFreeGB = parseDF(sh(ctx, "df", "-Pk", "/"))
		return h
	}
	return nil
}

// parseMeminfoTotalMB reads MemTotal from /proc/meminfo.
func parseMeminfoTotalMB(s string) float64 {
	for _, l := range strings.Split(s, "\n") {
		if strings.HasPrefix(l, "MemTotal:") {
			return atof(strings.Fields(l)[1]) / 1024
		}
	}
	return 0
}

// hardwareDue says whether the facts about the machine should go with this check-in: the first one, and then now and then, since a disk fills up.
func hardwareDue(last time.Time, now time.Time) bool {
	return last.IsZero() || now.Sub(last) >= 6*time.Hour
}
