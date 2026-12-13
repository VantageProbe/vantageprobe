package main

import (
	"testing"
	"time"
)

func TestWindowsHardwareFactsAreReadFromTheScriptOutput(t *testing.T) {
	h := parseWinHardware("manufacturer=Dell Inc.\r\nmodel=Latitude 7440\r\ncpu_model=13th Gen Intel(R) Core(TM) i7-1365U   \r\ncpu_cores=12\r\nmem_total_mb=32108\r\n" +
		"disk_total_gb=953\r\ndisk_free_gb=410\r\nos_name=Microsoft Windows 11 Pro\r\nos_build=22631.4602\r\npartofdomain=True\r\ndomain=corp.example.com\r\naad=AzureAdJoined:NO\r\n")
	if h == nil || h.Manufacturer != "Dell Inc." || h.Model != "Latitude 7440" || h.CPUModel != "13th Gen Intel(R) Core(TM) i7-1365U" || h.CPUCores != 12 {
		t.Fatalf("%+v", h)
	}
	if h.MemTotalMB != 32108 || h.DiskTotalGB != 953 || h.DiskFreeGB != 410 || h.OSName != "Windows 11 Pro" || h.OSBuild != "22631.4602" {
		t.Fatalf("%+v", h)
	}
	if h.Joined != "domain" || h.Domain != "corp.example.com" {
		t.Fatalf("%+v", h)
	}
}

func TestHowAWindowsMachineIsManagedIsToldApart(t *testing.T) {
	for _, c := range []struct{ in, joined, domain string }{
		{"partofdomain=False\ndomain=WORKGROUP\naad=AzureAdJoined:NO\n", "workgroup", "WORKGROUP"},
		{"partofdomain=False\ndomain=WORKGROUP\naad=AzureAdJoined:YES\n", "cloud", ""},
		{"partofdomain=True\ndomain=corp.example.com\naad=AzureAdJoined:YES\n", "domain", "corp.example.com"}, // hybrid: the domain is the answer
		{"model=Laptop\n", "", ""},
	} {
		h := parseWinHardware(c.in)
		if h.Joined != c.joined || h.Domain != c.domain {
			t.Errorf("%q: %+v", c.in, h)
		}
	}
	if parseWinHardware("") != nil || parseWinHardware("\r\n\r\n") != nil {
		t.Fatal("no output, no facts")
	}
}

func TestDiskSizeAndFreeSpaceComeFromDF(t *testing.T) {
	total, free := parseDF("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/nvme0n1p2 1000000000 600000000 400000000 61% /\n")
	if int(total) != 953 || int(free) != 381 {
		t.Fatalf("%v %v", total, free)
	}
	if a, b := parseDF(""); a != 0 || b != 0 {
		t.Fatal("nothing")
	}
	if a, b := parseDF("Filesystem\n/dev/x 1\n"); a != 0 || b != 0 {
		t.Fatal("a line too short to read is nothing, not a crash")
	}
}

func TestLinuxFactsFromProcAndOSRelease(t *testing.T) {
	model, cores := parseCPUInfo("processor\t: 0\nmodel name\t: AMD  Ryzen 7 7840U\n\nprocessor\t: 1\nmodel name\t: AMD Ryzen 7 7840U\n")
	if model != "AMD Ryzen 7 7840U" || cores != 2 {
		t.Fatalf("%q %d", model, cores)
	}
	if got := parseOSRelease("NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\n"); got != "Ubuntu 24.04.1 LTS" {
		t.Fatal(got)
	}
	if got := parseMeminfoTotalMB("MemTotal:       16384000 kB\nMemFree: 1 kB\n"); int(got) != 16000 {
		t.Fatal(got)
	}
}

func TestFactsAreSentOnTheFirstCheckInAndEverySixHours(t *testing.T) {
	now := time.Now()
	if !hardwareDue(time.Time{}, now) {
		t.Fatal("the first time")
	}
	if hardwareDue(now.Add(-time.Hour), now) {
		t.Fatal("not again within the hour")
	}
	if !hardwareDue(now.Add(-7*time.Hour), now) {
		t.Fatal("a disk fills up: again after six hours")
	}
}
