package main

import (
	"strings"
	"testing"
)

func TestAgentIdentity(t *testing.T) {
	cases := []struct {
		name, machine, hostName, agentName, instance, host, hint string
		warns                                                    bool
	}{
		{"plain server", "web01", "", "", "", "web01", "web01", false},
		{"HOST_NAME wins over the machine", "web01", "vm-dallas", "", "", "vm-dallas", "vm-dallas", false},
		{"explicit name used as written", "web01", "vm-dallas", "dallas-eu", "", "vm-dallas", "dallas-eu", false},
		{"instance suffix for several agents on one server", "x", "vm-dallas", "", "eu", "vm-dallas", "vm-dallas-eu", false},
		{"container id without HOST_NAME", "a1b2c3d4e5f6", "", "", "", "agent-a1b2c3", "agent-a1b2c3", true},
		{"long container id", "a1b2c3d4e5f60718" + strings.Repeat("0", 48), "", "", "", "agent-a1b2c3", "agent-a1b2c3", true},
		{"container id but a name was chosen", "a1b2c3d4e5f6", "", "edge-1", "", "agent-a1b2c3", "edge-1", true},
		{"container with HOST_NAME", "a1b2c3d4e5f6", "vm1", "", "b", "vm1", "vm1-b", false},
		{"a pod name is already readable", "vantageprobe-agent-7d9f-xk2", "", "", "", "vantageprobe-agent-7d9f-xk2", "vantageprobe-agent-7d9f-xk2", false},
		{"spaces ignored", " web01 ", " ", " ", " ", "web01", "web01", false},
	}
	for _, c := range cases {
		host, hint, warn := agentIdentity(c.machine, c.hostName, c.agentName, c.instance)
		if host != c.host || hint != c.hint || (warn != "") != c.warns {
			t.Errorf("%s: got (%q, %q, warn=%v), want (%q, %q, warn=%v)", c.name, host, hint, warn != "", c.host, c.hint, c.warns)
		}
	}
}
