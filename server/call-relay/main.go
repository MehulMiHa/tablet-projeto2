package main

import (
	"errors"
	"fmt"
	"log"
	"math/rand"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"

	"github.com/pion/turn/v4"
)

const firstPort, portCount = 41000, 64

type callPool struct {
	ip     netip.Addr
	active sync.Map
}
type relaySocket struct {
	net.PacketConn
	pool     *callPool
	endpoint string
}

func (p *callPool) Validate() error { return nil }

func (p *callPool) AllocateConn(string, int) (net.Conn, net.Addr, error) {
	return nil, nil, errors.New("TCP peer allocations are disabled")
}

func (p *callPool) AllocatePacketConn(_ string, requested int) (net.PacketConn, net.Addr, error) {
	start := rand.Intn(portCount)
	for offset := 0; offset < portCount; offset++ {
		port := firstPort + (start+offset)%portCount
		if requested != 0 && port != requested {
			continue
		}
		addr := netip.AddrPortFrom(p.ip, uint16(port)).String()
		conn, err := net.ListenPacket("udp4", addr)
		if err != nil {
			continue
		}
		p.active.Store(addr, true)
		return &relaySocket{PacketConn: conn, pool: p, endpoint: addr}, conn.LocalAddr(), nil
	}
	return nil, nil, errors.New("no call relay port available")
}

func (s *relaySocket) ReadFrom(packet []byte) (int, net.Addr, error) {
	for {
		n, sender, err := s.PacketConn.ReadFrom(packet)
		if err != nil {
			return n, sender, err
		}
		if _, allowed := s.pool.active.Load(sender.String()); allowed {
			return n, sender, nil
		}
	}
}

func (s *relaySocket) WriteTo(packet []byte, target net.Addr) (int, error) {
	if _, allowed := s.pool.active.Load(target.String()); !allowed {
		return 0, errors.New("only active Eddy call relay endpoints are permitted")
	}
	return s.PacketConn.WriteTo(packet, target)
}

func (s *relaySocket) Close() error {
	s.pool.active.Delete(s.endpoint)
	return s.PacketConn.Close()
}

func main() {
	if len(os.Args) != 3 {
		log.Fatal("Usage: eddy-call-relay TAILNET_IP SECRET_FILE")
	}
	ip, err := netip.ParseAddr(os.Args[1])
	if err != nil || !netip.MustParsePrefix("100.64.0.0/10").Contains(ip) {
		log.Fatal("Invalid private tablet address")
	}
	file, err := os.ReadFile(os.Args[2])
	if err != nil || len(strings.TrimSpace(string(file))) < 32 {
		log.Fatal("Missing relay secret")
	}
	listener, err := net.Listen("tcp4", netip.AddrPortFrom(ip, 3478).String())
	if err != nil {
		log.Fatal(err)
	}
	defer listener.Close()
	pool := &callPool{ip: ip}
	server, err := turn.NewServer(turn.ServerConfig{
		Realm:       "eddy-call",
		AuthHandler: turn.LongTermTURNRESTAuthHandler(strings.TrimSpace(string(file)), nil),
		ListenerConfigs: []turn.ListenerConfig{{
			Listener:              listener,
			RelayAddressGenerator: pool,
			PermissionHandler:     func(_ net.Addr, peer net.IP) bool { return peer.Equal(ip.AsSlice()) },
		}},
	})
	if err != nil {
		log.Fatal(err)
	}
	defer server.Close()
	fmt.Println("Private call relay ready")
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, os.Interrupt)
	<-stop
}
