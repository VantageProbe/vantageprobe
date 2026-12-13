//go:build linux

package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"flag"
	"os"
	"runtime"
	"time"

	"golang.org/x/sys/unix"
)

// udpTestPort is the port of the echo server. The capture stamps UDP packets to and from it, keyed by the sequence number in the payload.
const udpTestPort = 12300

// udpecho answers every datagram with the same bytes. What it does with them does not matter: the measurement is of the client's clock
// readings against the wire.
func cmdUDPEcho(args []string) {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM, 0)
	if err != nil {
		die("%v", err)
	}
	if err := unix.Bind(fd, &unix.SockaddrInet4{Addr: [4]byte{10, 9, 9, 9}, Port: udpTestPort}); err != nil {
		die("%v", err)
	}
	buf := make([]byte, 2048)
	for {
		n, from, err := unix.Recvfrom(fd, buf, 0)
		if err != nil {
			continue
		}
		_ = unix.Sendto(fd, buf[:n], 0, from)
	}
}

// udp sends one datagram at a time to the echo server and records, for each, the clock reading before the send and after the reply (what
// the agent's NTP and UDP checks use) and the kernel's own send and arrival stamps. compare then sets both against the wire.
func cmdUDP(args []string) {
	fs := flag.NewFlagSet("udp", flag.ExitOnError)
	dst := fs.String("dst", "10.9.9.9", "echo server")
	n := fs.Int("c", 200, "probes")
	itv := fs.Duration("i", 20*time.Millisecond, "between probes")
	dump := fs.String("dump", "", "per-probe output (jsonl)")
	live := fs.Int("churn-live", 0, "MB of live pointer-heavy heap")
	rate := fs.Int("churn-rate", 0, "MB/s of garbage")
	fs.Parse(args)
	startChurn(*live, *rate)
	runtime.GC()

	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM, 0)
	if err != nil {
		die("%v", err)
	}
	flags := unix.SOF_TIMESTAMPING_TX_SOFTWARE | unix.SOF_TIMESTAMPING_RX_SOFTWARE | unix.SOF_TIMESTAMPING_SOFTWARE |
		unix.SOF_TIMESTAMPING_OPT_ID | unix.SOF_TIMESTAMPING_OPT_TSONLY
	if err := unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_TIMESTAMPING, flags); err != nil {
		die("SO_TIMESTAMPING: %v", err)
	}
	if err := unix.Connect(fd, &unix.SockaddrInet4{Addr: ip4(*dst), Port: udpTestPort}); err != nil {
		die("%v", err)
	}
	rcvTimeout(fd, time.Second)

	var out *bufio.Writer
	if *dump != "" {
		f, _ := os.Create(*dump)
		defer f.Close()
		out = bufio.NewWriter(f)
		defer out.Flush()
	}
	txK := map[uint32]int64{}
	put := func(id uint32, ts int64) { txK[id] = ts }
	buf, oob := make([]byte, 2048), make([]byte, 256)
	next := time.Now()
	for i := 0; i < *n; i++ {
		var p [8]byte
		binary.BigEndian.PutUint16(p[:], uint16(i))
		t1 := time.Now().UnixNano()
		if _, err := unix.Write(fd, p[:]); err != nil {
			continue
		}
		var krx, t4 int64
		for { // the answer, ignoring any stray stamp report on the way
			k, kts, err := recv(fd, buf, oob)
			t4 = time.Now().UnixNano()
			if err != nil || k == 0 {
				break
			}
			if k >= 2 && binary.BigEndian.Uint16(buf) != uint16(i) { // a late answer to an earlier probe
				continue
			}
			krx = kts
			break
		}
		drainTx(fd, oob, put)
		if krx != 0 && out != nil {
			b, _ := json.Marshal(rec{ID: udpTestPort, Seq: uint16(i), TX: t1, URX: t4, KRX: krx, KTX: txK[uint32(i)]})
			out.Write(b)
			out.WriteByte('\n')
		}
		next = next.Add(*itv)
		time.Sleep(time.Until(next))
	}
}
