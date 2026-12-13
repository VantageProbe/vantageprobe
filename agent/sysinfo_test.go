package main

import (
	"context"
	"encoding/json"
	"net"
	"strings"
	"testing"
)

func TestParseCgroupLimit(t *testing.T) {
	for _, c := range []struct {
		in   string
		want float64
	}{
		{"max\n", 0},
		{"", 0},
		{"1073741824\n", 1024},
		{"9223372036854771712\n", 0}, // cgroup v1's "no limit"
		{"junk", 0},
		{"-5", 0},
	} {
		if got := parseCgroupLimit(c.in); got != c.want {
			t.Errorf("parseCgroupLimit(%q) = %v, want %v", c.in, got, c.want)
		}
	}
}

func TestParseBootTime(t *testing.T) {
	got := parseBootTime("cpu  1 2 3\nbtime 1700000000\nprocesses 5\n")
	if got != "2023-11-14T22:13:20Z" {
		t.Fatalf("got %q", got)
	}
	if parseBootTime("cpu 1\n") != "" || parseBootTime("btime x") != "" {
		t.Fatal("no boot time in the text should give none")
	}
}

type fakeAddr struct{ cidr string }

func (a fakeAddr) Network() string { return "ip+net" }
func (a fakeAddr) String() string  { return a.cidr }

func ipnet(cidr string) net.Addr {
	ip, n, _ := net.ParseCIDR(cidr)
	n.IP = ip
	return n
}

func TestListAddressesKeepsWhatAReaderNeeds(t *testing.T) {
	ifaces := []net.Interface{
		{Name: "lo", Flags: net.FlagUp | net.FlagLoopback},
		{Name: "eth1", Flags: net.FlagUp},
		{Name: "eth0", Flags: net.FlagUp},
		{Name: "down0", Flags: 0},
		{Name: "empty0", Flags: net.FlagUp},
	}
	addrs := map[string][]net.Addr{
		"lo":     {ipnet("127.0.0.1/8")},
		"eth1":   {ipnet("10.1.0.5/24"), ipnet("fe80::1/64"), fakeAddr{"not-an-ipnet"}},
		"eth0":   {ipnet("192.168.1.20/24"), ipnet("2001:db8::7/64")},
		"down0":  {ipnet("172.16.0.2/16")},
		"empty0": {ipnet("fe80::2/64")},
	}
	got := listAddresses(ifaces, func(i net.Interface) []net.Addr { return addrs[i.Name] })
	b, _ := json.Marshal(got)
	want := `[{"name":"eth0","addresses":["192.168.1.20/24","2001:db8::7/64"]},{"name":"eth1","addresses":["10.1.0.5/24"]}]`
	if string(b) != want {
		t.Fatalf("got %s\nwant %s", b, want)
	}
}

func TestListAddressesIsBounded(t *testing.T) {
	var ifaces []net.Interface
	addrs := map[string][]net.Addr{}
	for i := 0; i < 30; i++ {
		n := "veth" + string(rune('a'+i%26)) + string(rune('a'+i/26))
		ifaces = append(ifaces, net.Interface{Name: n, Flags: net.FlagUp})
		for j := 0; j < 20; j++ {
			addrs[n] = append(addrs[n], ipnet("10.0."+string(rune('0'+j%10))+".1/24"))
		}
	}
	got := listAddresses(ifaces, func(i net.Interface) []net.Addr { return addrs[i.Name] })
	if len(got) != maxIfaces {
		t.Fatalf("%d interfaces", len(got))
	}
	for _, g := range got {
		if len(g.Addresses) > maxAddrsPerIface {
			t.Fatalf("%d addresses on %s", len(g.Addresses), g.Name)
		}
	}
}

// The real machine this runs on: only what is true everywhere is asserted, and what must never be there is looked for in the serialised report.
func TestCollectSystemOnThisMachine(t *testing.T) {
	s := collectSystem(context.Background(), "build-host")
	if s.Hostname != "build-host" || s.Arch == "" || s.OSName == "" || s.CPUCores < 1 || s.CollectedAt == "" {
		t.Fatalf("incomplete report: %+v", s)
	}
	b, _ := json.Marshal(s)
	for _, forbidden := range []string{"mac", "serial", "hwaddr"} {
		if strings.Contains(strings.ToLower(string(b)), `"`+forbidden) {
			t.Fatalf("the report must not carry %q: %s", forbidden, b)
		}
	}
}
