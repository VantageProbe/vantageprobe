//go:build linux

package main

import (
	"net"

	"golang.org/x/sys/unix"
)

// tcpStats reads the kernel's own counters for one TCP connection: round-trip time, segments
// resent, and segments that arrived out of order. These are the numbers that tell a slow link from
// a slow server. The counters cover the whole life of the connection, which for a fresh connection
// is this run.
func tcpStats(c net.Conn) map[string]any {
	for i := 0; i < 4 && c != nil; i++ {
		u, ok := c.(interface{ NetConn() net.Conn })
		if !ok {
			break
		}
		c = u.NetConn()
	}
	tc, ok := c.(*net.TCPConn)
	if !ok {
		return nil
	}
	raw, err := tc.SyscallConn()
	if err != nil {
		return nil
	}
	var info *unix.TCPInfo
	var gerr error
	if err := raw.Control(func(fd uintptr) { info, gerr = unix.GetsockoptTCPInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_INFO) }); err != nil || gerr != nil || info == nil {
		return nil
	}
	return tcpInfoMap(info)
}

func tcpInfoMap(i *unix.TCPInfo) map[string]any {
	out := map[string]any{
		"rtt_ms":         float64(i.Rtt) / 1000,
		"rtt_var_ms":     float64(i.Rttvar) / 1000,
		"retransmits":    i.Total_retrans, // segments sent again over the connection's life
		"segments_out":   i.Segs_out,
		"segments_in":    i.Segs_in,
		"out_of_order":   i.Rcv_ooopack, // arrived out of order: the loss and reordering seen on the way in
		"duplicate_acks": i.Dsack_dups,
		"cwnd":           i.Snd_cwnd,
		"mss":            i.Snd_mss,
	}
	if i.Min_rtt > 0 {
		out["min_rtt_ms"] = float64(i.Min_rtt) / 1000
	}
	if i.Segs_out > 0 {
		out["retransmit_pct"] = float64(int(float64(i.Total_retrans)/float64(i.Segs_out)*10000)) / 100
	}
	return out
}
