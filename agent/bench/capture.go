//go:build linux

package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"flag"
	"net"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

// capture is the ground truth: an AF_PACKET tap on the interface, stamping every ICMP packet with the kernel's own clock at the moment it
// leaves or arrives. It runs as its own process, so nothing the prober does (garbage collection included) can bend what it records.
type wire struct {
	ID  uint16 `json:"id"`
	Seq uint16 `json:"seq"`
	TX  int64  `json:"tx"`
	RX  int64  `json:"rx"`
	Hop string `json:"hop"`
}

func cmdCapture(args []string) {
	fs := flag.NewFlagSet("capture", flag.ExitOnError)
	ifn := fs.String("i", "s0", "interface")
	out := fs.String("o", "truth.jsonl", "output")
	dur := fs.Duration("d", 10*time.Second, "how long")
	fs.Parse(args)
	ifc, err := net.InterfaceByName(*ifn)
	if err != nil {
		die("%v", err)
	}
	fd, err := unix.Socket(unix.AF_PACKET, unix.SOCK_RAW, int(htons(unix.ETH_P_ALL)))
	if err != nil {
		die("packet socket: %v", err)
	}
	if err := unix.Bind(fd, &unix.SockaddrLinklayer{Protocol: htons(unix.ETH_P_ALL), Ifindex: ifc.Index}); err != nil {
		die("bind: %v", err)
	}
	unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUF, 16<<20)
	unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_TIMESTAMPNS, 1)
	rcvTimeout(fd, 100*time.Millisecond)
	m := map[uint32]*wire{}
	buf, oob := make([]byte, 4096), make([]byte, 128)
	end := time.Now().Add(*dur)
	for time.Now().Before(end) {
		n, oobn, _, from, err := unix.Recvmsg(fd, buf, oob, 0)
		if err != nil {
			continue
		}
		ts, _, _ := kernelStamp(oob[:oobn])
		ll, _ := from.(*unix.SockaddrLinklayer)
		if n < 14+28 || binary.BigEndian.Uint16(buf[12:]) != 0x0800 || ll == nil {
			continue
		}
		p := buf[14:n]
		if p[9] == 17 { // UDP to or from the echo server, keyed by the sequence number in the payload
			ihl := int(p[0]&0xf) * 4
			if len(p) < ihl+10 {
				continue
			}
			sp, dp := binary.BigEndian.Uint16(p[ihl:]), binary.BigEndian.Uint16(p[ihl+2:])
			isOut := ll.Pkttype == unix.PACKET_OUTGOING && dp == udpTestPort
			isIn := ll.Pkttype == unix.PACKET_HOST && sp == udpTestPort
			if !isOut && !isIn {
				continue
			}
			k := uint32(udpTestPort)<<16 | uint32(binary.BigEndian.Uint16(p[ihl+8:]))
			if m[k] == nil {
				m[k] = &wire{ID: udpTestPort, Seq: uint16(k)}
			}
			if isOut && m[k].TX == 0 {
				m[k].TX = ts
			}
			if isIn && m[k].RX == 0 {
				m[k].RX = ts
			}
			continue
		}
		if ll.Pkttype == unix.PACKET_OUTGOING {
			if p[9] != 1 {
				continue
			}
			ihl := int(p[0]&0xf) * 4
			if len(p) < ihl+8 || p[ihl] != 8 {
				continue
			}
			id, seq := binary.BigEndian.Uint16(p[ihl+4:]), binary.BigEndian.Uint16(p[ihl+6:])
			k := uint32(id)<<16 | uint32(seq)
			if m[k] == nil {
				m[k] = &wire{ID: id, Seq: seq}
			}
			if m[k].TX == 0 {
				m[k].TX = ts
			}
		} else if ll.Pkttype == unix.PACKET_HOST {
			r, ok := parseICMP(p)
			if !ok || (r.typ != 0 && r.typ != 11) {
				continue
			}
			k := uint32(r.id)<<16 | uint32(r.seq)
			if m[k] == nil {
				m[k] = &wire{ID: r.id, Seq: r.seq}
			}
			if m[k].RX == 0 {
				m[k].RX, m[k].Hop = ts, ipStr(r.from)
			}
		}
	}
	f, _ := os.Create(*out)
	defer f.Close()
	w := bufio.NewWriter(f)
	defer w.Flush()
	for _, v := range m {
		b, _ := json.Marshal(v)
		w.Write(b)
		w.WriteByte('\n')
	}
}
