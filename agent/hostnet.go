package main

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// Where the agent's network is. A traceroute from an agent in a container on Docker's default bridge starts at the container's bridge and
// the Docker host, so it never shows the path the host's own traffic takes, which is the path people ask about. Two ways out: run the agent
// on the host's network (network_mode: host / --network host), or keep it on its own network and let the path tools run in the host's
// network namespace (TRACE_NETNS=host: needs pid: host and the SYS_ADMIN and SYS_PTRACE capabilities).

const (
	netHost          = "host"                 // the host's own network: the agent is not in a container, or shares the host's network
	netContainer     = "container"            // a container with a network of its own: paths start at the container
	netContainerHost = "container+host-trace" // a container whose path tools run in the host's network namespace
)

// netProbe is what the detection looks at, so it can be tested without a container.
type netProbe struct {
	exists func(path string) bool
	read   func(path string) string
	getenv func(name string) string
	ifaces func() []string
	// nsenter says whether the path tools can be run in the host's network namespace
	nsenter func() bool
}

func realNetProbe() netProbe {
	return netProbe{
		exists:  func(p string) bool { _, err := os.Stat(p); return err == nil },
		read:    readFile,
		getenv:  os.Getenv,
		ifaces:  func() []string { return osCollectors().ifaces() },
		nsenter: nsenterUsable,
	}
}

var (
	nsenterOnce   sync.Once
	nsenterOK     bool
	nsenterReason string
)

// nsenterUsable: the tool is installed, the host's network namespace (the namespace of process 1, visible with pid: host) is there, and
// entering it works. Entering is tried once, for real: a container without the capabilities fails here, and then traces stay in the
// container (and say so) instead of every path check failing.
func nsenterUsable() bool {
	nsenterOnce.Do(func() {
		if _, err := exec.LookPath("nsenter"); err != nil {
			nsenterReason = "nsenter is not installed"
			return
		}
		if _, err := os.Stat("/proc/1/ns/net"); err != nil {
			nsenterReason = "the host's processes are not visible (pid: host)"
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var stderr strings.Builder
		cmd := exec.CommandContext(ctx, "nsenter", "--net=/proc/1/ns/net", "--", "true")
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			nsenterReason = strings.TrimSpace(strings.TrimPrefix(lastLine(stderr.String()), "nsenter: "))
			if nsenterReason == "" {
				nsenterReason = err.Error()
			}
			return
		}
		nsenterOK = true
	})
	return nsenterOK
}

// hostTraceProblem says why traces could not be moved to the host's network although that was asked for, or "" when nothing was asked or it works.
func hostTraceProblem(p netProbe) string {
	if !strings.EqualFold(strings.TrimSpace(p.getenv("TRACE_NETNS")), "host") || p.nsenter() {
		return ""
	}
	if nsenterReason != "" {
		return nsenterReason
	}
	return "entering the host's network is not possible here"
}

func inContainer(p netProbe) bool {
	if p.exists("/.dockerenv") || p.exists("/run/.containerenv") || p.getenv("KUBERNETES_SERVICE_HOST") != "" {
		return true
	}
	cg := p.read("/proc/1/cgroup")
	for _, w := range []string{"docker", "kubepods", "containerd", "libpod", "crio"} {
		if strings.Contains(cg, w) {
			return true
		}
	}
	return false
}

// hostTraceWanted says whether the path tools are to run in the host's network namespace.
func hostTraceWanted(p netProbe) bool {
	return strings.EqualFold(strings.TrimSpace(p.getenv("TRACE_NETNS")), "host") && p.nsenter()
}

// detectNetwork says which of the three the agent is in. A container that sees Docker's bridges (docker0, br-…) or pod interfaces of the
// host is on the host's network; one that sees only its own eth0 is not.
func detectNetwork(p netProbe) string {
	if !inContainer(p) {
		return netHost
	}
	if hostTraceWanted(p) {
		return netContainerHost
	}
	for _, n := range p.ifaces() {
		l := strings.ToLower(n)
		if l == "docker0" || strings.HasPrefix(l, "br-") || strings.HasPrefix(l, "virbr") || strings.HasPrefix(l, "cni") || strings.HasPrefix(l, "veth") {
			return netHost
		}
	}
	return netContainer
}

// inUserNamespace says whether the agent runs in a user namespace of its own (a rootless container): its uid map is not the identity one.
func inUserNamespace(p netProbe) bool {
	f := strings.Fields(p.read("/proc/self/uid_map"))
	if len(f) < 3 {
		return false
	}
	return f[0] != "0" || f[1] != "0" || f[2] != "4294967295"
}

// rootlessLimit says why traces from this agent cannot be trusted, or "" when nothing is known against them. A rootless container either has
// a network of its own made by a user-mode program (slirp4netns, pasta), which forwards connections and echo requests but neither carries
// the TTL of a probe nor hands the routers' time-exceeded replies back, so the hops show as unknown and the destination answers unreliably;
// or it shares the host's network without the right to open raw sockets on it, so the prober cannot start and mtr cannot either.
func rootlessLimit(p netProbe) string {
	if !inContainer(p) || !inUserNamespace(p) || hostTraceWanted(p) {
		return ""
	}
	const fix = "Run the agent as root (rootful Podman or Docker) on the host's network, or as a service on the host"
	if detectNetwork(p) == netContainer {
		return "this agent runs in a rootless container with user-mode networking (slirp4netns or pasta), which does not carry the TTL of a probe or the routers' replies, so traces show unknown hops and unreliable loss at the destination. " + fix + "."
	}
	return "this agent runs in a rootless container, which may not open raw sockets on the host's network, so traces may fail or show unknown hops. " + fix + "."
}

// hostNetCmd is how a path tool is started: as it is, or inside the host's network namespace when the agent was asked to (TRACE_NETNS=host).
func hostNetCmd(bin string, args []string) (string, []string) {
	if hostTraceWanted(realNetProbe()) {
		return "nsenter", append([]string{"--net=/proc/1/ns/net", "--", bin}, args...)
	}
	return bin, args
}

// nsenterHint turns what a failed nsenter printed into what to change.
func nsenterHint(stderr string) string {
	if strings.Contains(stderr, "nsenter:") {
		return "could not enter the host's network (TRACE_NETNS=host needs pid: host and the SYS_ADMIN and SYS_PTRACE capabilities): " + strings.TrimSpace(strings.TrimPrefix(lastLine(stderr), "nsenter: "))
	}
	return ""
}
