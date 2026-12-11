package main

import (
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestRelayOnlyReachesActiveCallAllocations(t *testing.T) {
	pool := &callPool{ip: netip.MustParseAddr("127.0.0.1")}
	a, _, err := pool.AllocatePacketConn("udp4", 0)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, addr, err := pool.AllocatePacketConn("udp4", 0)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if _, err := a.WriteTo([]byte("call"), addr); err != nil {
		t.Fatal(err)
	}
	if err := b.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 32)
	n, src, err := b.ReadFrom(buf)
	if err != nil || string(buf[:n]) != "call" || src.String() != a.LocalAddr().String() {
		t.Fatalf("Unexpected message: %q, %v, %v", buf[:n], src, err)
	}
	outsider, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer outsider.Close()
	if _, err := a.WriteTo([]byte("outside"), outsider.LocalAddr()); err == nil {
		t.Fatal("relay forwarded a packet to an address without an allocation")
	}
	if err := b.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := a.WriteTo([]byte("closed"), addr); err == nil {
		t.Fatal("relay retained a closed allocation")
	}
}
