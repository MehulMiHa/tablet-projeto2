package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	filesystem "github.com/go-filesystems/interface"
	"github.com/go-filesystems/smb"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

type settings struct {
	Host     string
	Port     int
	HostKey  string
	Password string
}

func readSettings(filename string) (settings, error) {
	var cfg settings
	data, err := os.ReadFile(filename)
	if err == nil {
		err = json.Unmarshal(data, &cfg)
	}
	return cfg, err
}

type remote struct {
	address string
	config  *ssh.ClientConfig
	mu      sync.Mutex
	active  *sftp.Client
	staged  chan struct{}
}

func (r *remote) client() (*sftp.Client, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.active != nil {
		return r.active, nil
	}
	client, session, err := r.connect()
	if err != nil {
		return nil, err
	}
	r.active = client
	go func() {
		_ = session.Wait()
		_ = client.Close()
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.active == client {
			r.active = nil
		}
	}()
	return client, nil
}

func (r *remote) connect() (*sftp.Client, *ssh.Client, error) {
	conn, err := net.DialTimeout("tcp", r.address, 4*time.Second)
	if err != nil {
		return nil, nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	transport, channels, requests, err := ssh.NewClientConn(conn, r.address, r.config)
	if err != nil {
		conn.Close()
		return nil, nil, err
	}
	session := ssh.NewClient(transport, channels, requests)
	client, err := sftp.NewClient(session)
	if err != nil {
		session.Close()
		return nil, nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	return client, session, nil
}

func main() {
	if len(os.Args) != 3 {
		log.Fatal("usage: eddy-family-smb SMB_CONFIG SFTP_CONFIG")
	}
	share, err := readSettings(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	backend, err := readSettings(os.Args[2])
	if err != nil {
		log.Fatal(err)
	}
	bindIP, upstreamIP := net.ParseIP(share.Host), net.ParseIP(backend.Host)
	if bindIP.To4() == nil || !bindIP.IsPrivate() || !bindIP.Equal(upstreamIP) ||
		share.Port < 1024 || share.Port > 65535 || backend.Port < 1024 || backend.Port > 65535 ||
		len(share.Password) < 24 || share.Password == backend.Password || backend.Password == "" {
		log.Fatal("invalid LAN SMB or SFTP settings")
	}
	host, err := ssh.ParsePrivateKey([]byte(backend.HostKey))
	if err != nil {
		log.Fatal("invalid SFTP host key")
	}
	storage := &remote{
		address: net.JoinHostPort(backend.Host, fmt.Sprint(backend.Port)),
		config: &ssh.ClientConfig{
			User: "familia", Auth: []ssh.AuthMethod{ssh.Password(backend.Password)},
			HostKeyCallback: ssh.FixedHostKey(host.PublicKey()),
		},
		staged: make(chan struct{}, 2),
	}
	server := smb.New()
	server.SetName("EDDY")
	server.AddUser("familia", share.Password)
	server.EncryptData = true
	server.RequireSigning = true
	server.MaxConnections = 8
	capacity := smb.WithCapacityFunc(func() (total, available uint64) {
		var disk syscall.Statfs_t
		if syscall.Statfs(os.TempDir(), &disk) != nil {
			return 0, 0
		}
		return disk.Blocks * uint64(disk.Bsize), max(disk.Bavail*uint64(disk.Bsize), 2<<30) - (2 << 30)
	})
	if err := server.Share("Familia", storage, capacity); err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		_ = server.Close()
	}()
	if err := server.ListenAndServe(net.JoinHostPort(share.Host, fmt.Sprint(share.Port))); err != nil &&
		ctx.Err() == nil && !errors.Is(err, net.ErrClosed) {
		log.Fatal(err)
	}
}

var _ filesystem.Filesystem = (*remote)(nil)
