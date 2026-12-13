package main

import (
	"fmt"
	"net"
	"time"
)

// one echo with a chosen TTL and "don't fragment", over the Go network poller: the same code on every OS, with only the two socket options differing
func main() {
	c, err := net.ListenPacket("ip4:icmp", "0.0.0.0")
	if err != nil {
		fmt.Println("needs raw-socket permission:", err)
		return
	}
	ipc := c.(*net.IPConn)
	sc, _ := ipc.SyscallConn()
	var e1, e2 error
	sc.Control(func(fd uintptr) { e1 = setTTL(fd, 3); e2 = setDF(fd) })
	fmt.Println("ttl:", e1, "df:", e2)
	msg := []byte{8, 0, 0xf7, 0xff, 0, 1, 0, 1}
	ipc.WriteToIP(msg, &net.IPAddr{IP: net.IPv4(127, 0, 0, 1)})
	ipc.SetReadDeadline(time.Now().Add(time.Second))
	buf := make([]byte, 64)
	n, a, err := ipc.ReadFromIP(buf)
	fmt.Println("read", n, a, err)
}
