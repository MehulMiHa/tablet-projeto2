package eddytunnel

import (
	"context"
	"io"
	"net"
	"net/http"
)

// serveCallRelay bridges only the tablet's private TURN listener. TURN performs
// its own authentication, and the proxy socket is local to this Android device.
func (r *tunnelRun) serveCallRelay(listener net.Listener, ready func() bool) {
	slots := make(chan struct{}, 4)
	for {
		local, err := listener.Accept()
		if err != nil {
			return
		}
		select {
		case slots <- struct{}{}:
			go func() {
				defer func() { <-slots; local.Close() }()
				if !ready() {
					return
				}
				r.callAuthMu.RLock()
				credentials := r.callAuth
				r.callAuthMu.RUnlock()
				if credentials[0] == "" || credentials[1] == "" {
					return
				}
				req, err := http.NewRequestWithContext(r.ctx, http.MethodGet, "http://"+r.target+"/api/eddy-call/relay", nil)
				if err != nil {
					return
				}
				req.Header.Set("Connection", "Upgrade")
				req.Header.Set("Upgrade", "eddy-turn")
				req.Header.Set("Authorization", credentials[0])
				req.Header.Set("X-Eddy-Tablet-Key", credentials[1])
				response, err := r.transport.RoundTrip(req)
				if err != nil {
					return
				}
				defer response.Body.Close()
				upstream, ok := response.Body.(io.ReadWriteCloser)
				if !ok || response.StatusCode != http.StatusSwitchingProtocols || response.Header.Get("Upgrade") != "eddy-turn" {
					return
				}
				stop := context.AfterFunc(r.ctx, func() { local.Close(); upstream.Close() })
				defer stop()
				done := make(chan struct{})
				go func() { io.Copy(upstream, local); upstream.Close(); close(done) }()
				io.Copy(local, upstream)
				local.Close()
				<-done
			}()
		default:
			local.Close()
		}
	}
}

func (c *Client) CallRelayPort(authorization, deviceKey string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.run == nil || c.run.callRelay == nil || len(authorization) > 1024 || len(deviceKey) != 64 {
		return 0
	}
	c.run.callAuthMu.Lock()
	c.run.callAuth = [2]string{authorization, deviceKey}
	c.run.callAuthMu.Unlock()
	return c.run.callRelay.Addr().(*net.TCPAddr).Port
}
