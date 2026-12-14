package main

import "syscall"

const ipTTL, ipDontFragment = 4, 14

func setTTL(fd uintptr, v int) error {
	return syscall.SetsockoptInt(syscall.Handle(fd), syscall.IPPROTO_IP, ipTTL, v)
}
func setDF(fd uintptr) error {
	return syscall.SetsockoptInt(syscall.Handle(fd), syscall.IPPROTO_IP, ipDontFragment, 1)
}
