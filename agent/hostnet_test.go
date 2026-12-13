package main

import (
	"strings"
	"testing"
)

func probe(files map[string]string, env map[string]string, ifaces []string, nsenter bool) netProbe {
	return netProbe{
		exists:  func(p string) bool { _, ok := files[p]; return ok },
		read:    func(p string) string { return files[p] },
		getenv:  func(k string) string { return env[k] },
		ifaces:  func() []string { return ifaces },
		nsenter: func() bool { return nsenter },
	}
}

func TestWhereTheAgentsNetworkIs(t *testing.T) {
	bridged := []string{"lo", "eth0"}
	hostNet := []string{"lo", "eth0", "docker0", "br-3f2a"}
	for _, c := range []struct {
		name string
		p    netProbe
		want string
	}{
		{"a machine", probe(nil, nil, hostNet, false), netHost},
		{"a container on Docker's default bridge", probe(map[string]string{"/.dockerenv": ""}, nil, bridged, false), netContainer},
		{"a container found by its control group", probe(map[string]string{"/proc/1/cgroup": "0::/docker/abc123"}, nil, bridged, false), netContainer},
		{"a Kubernetes pod", probe(nil, map[string]string{"KUBERNETES_SERVICE_HOST": "10.0.0.1"}, bridged, false), netContainer},
		{"a container on the host's network", probe(map[string]string{"/.dockerenv": ""}, nil, hostNet, false), netHost},
		{"a container that traces from the host", probe(map[string]string{"/.dockerenv": ""}, map[string]string{"TRACE_NETNS": "host"}, bridged, true), netContainerHost},
		{"asked to trace from the host but unable to", probe(map[string]string{"/.dockerenv": ""}, map[string]string{"TRACE_NETNS": "host"}, bridged, false), netContainer},
	} {
		if got := detectNetwork(c.p); got != c.want {
			t.Errorf("%s: %s, want %s", c.name, got, c.want)
		}
	}
}

func TestPathToolsStartInTheHostNetworkOnlyWhenAskedAndAbleTo(t *testing.T) {
	t.Setenv("TRACE_NETNS", "")
	if bin, args := hostNetCmd("mtr", []string{"-n", "8.8.8.8"}); bin != "mtr" || strings.Join(args, " ") != "-n 8.8.8.8" {
		t.Fatalf("by default the tool is started as it is: %s %v", bin, args)
	}
	// asked to, and nsenter usable: the tool runs inside the namespace of process 1
	want := probe(nil, map[string]string{"TRACE_NETNS": "HOST"}, nil, true)
	if !hostTraceWanted(want) {
		t.Fatal("asked and able")
	}
	if hostTraceWanted(probe(nil, map[string]string{"TRACE_NETNS": "host"}, nil, false)) {
		t.Fatal("asked but not able: the tool is not wrapped in something that cannot work")
	}
	if hostTraceWanted(probe(nil, nil, nil, true)) {
		t.Fatal("able but not asked")
	}
}

func TestAFailedNamespaceEntryNamesWhatToChange(t *testing.T) {
	h := nsenterHint("nsenter: reassociate to namespace 'ns/net' failed: Operation not permitted\n")
	if !strings.Contains(h, "pid: host") || !strings.Contains(h, "SYS_ADMIN") || !strings.Contains(h, "Operation not permitted") {
		t.Fatal(h)
	}
	if nsenterHint("mtr: failed to resolve host\n") != "" {
		t.Fatal("an unrelated error is left alone")
	}
}

func TestRootlessContainersAreToldTheirTracesCannotBeTrusted(t *testing.T) {
	rootless := map[string]string{"/.dockerenv": "", "/proc/self/uid_map": "         0       1000          1\n         1     100000      65536\n"}
	rootful := map[string]string{"/.dockerenv": "", "/proc/self/uid_map": "         0          0 4294967295\n"}
	bridged := []string{"lo", "eth0"}
	hostNet := []string{"lo", "eth0", "docker0"}
	for _, c := range []struct {
		name string
		p    netProbe
		want string // a word the note has, "" for none
	}{
		{"a machine", probe(map[string]string{"/proc/self/uid_map": "0 1000 1\n"}, nil, bridged, false), ""},
		{"a rootful container", probe(rootful, nil, bridged, false), ""},
		{"a rootless container with its own network", probe(rootless, nil, bridged, false), "user-mode networking"},
		{"a rootless container on the host's network", probe(rootless, nil, hostNet, false), "raw sockets"},
		{"a rootless container that traces from the host", probe(rootless, map[string]string{"TRACE_NETNS": "host"}, bridged, true), ""},
		{"an unreadable uid map", probe(map[string]string{"/.dockerenv": ""}, nil, bridged, false), ""},
	} {
		got := rootlessLimit(c.p)
		if (c.want == "") != (got == "") || !strings.Contains(got, c.want) {
			t.Errorf("%s: %q, want a note with %q", c.name, got, c.want)
		}
	}
}
