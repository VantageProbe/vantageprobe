//go:build linux

package main

import (
	"os"
	"os/exec"
	"runtime/debug"
	"time"
)

func debugGCOff() { debug.SetGCPercent(-1) }

func execCmd(c []string) *exec.Cmd {
	cmd := exec.Command(c[0], c[1:]...)
	cmd.Stdout, cmd.Stderr = nil, nil
	return cmd
}

// hog spins on every core for a while: other work competing for the CPU, the same for every prober.
func cmdHog(args []string) {
	d := 20 * time.Second
	if len(args) > 0 {
		if v, err := time.ParseDuration(args[0]); err == nil {
			d = v
		}
	}
	end := time.Now().Add(d)
	for i := 0; i < 4; i++ {
		go func() {
			x := 0
			for {
				x++
			}
		}()
	}
	time.Sleep(time.Until(end))
}

func main() {
	if len(os.Args) < 2 {
		die("usage: bench trace|capture|ecmp|mtu|compare|measure|classify|udp|udpecho|hog")
	}
	a := os.Args[2:]
	switch os.Args[1] {
	case "trace":
		cmdTrace(a)
	case "capture":
		cmdCapture(a)
	case "ecmp":
		cmdECMP(a)
	case "mtu":
		cmdMTU(a)
	case "compare":
		cmdCompare(a)
	case "measure":
		cmdMeasure(a)
	case "classify":
		cmdClassify(a)
	case "udp":
		cmdUDP(a)
	case "udpecho":
		cmdUDPEcho(a)
	case "hog":
		cmdHog(a)
	default:
		die("unknown command %s", os.Args[1])
	}
}
