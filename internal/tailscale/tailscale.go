// Package tailscale starts an HTTPS listener on the user's tailnet when enabled.
package tailscale

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"

	"github.com/agjycxysow/antigravity-mobile/internal/config"
	"github.com/agjycxysow/antigravity-mobile/internal/store"
	"tailscale.com/tsnet"
)

type Listener struct {
	net.Listener
	URL    string
	server *tsnet.Server
}

func Open(ctx context.Context, c config.Config, authURL func(string)) (*Listener, error) {
	if !c.TSNet {
		return nil, nil
	}
	if err := config.ValidateTSNetHostname(c.TSNetHostname); err != nil {
		return nil, err
	}
	dir, err := store.Child(c.HomeDir, "tsnet")
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	if err := os.Chmod(dir, 0700); err != nil {
		return nil, err
	}
	s := &tsnet.Server{Dir: dir, Hostname: c.TSNetHostname, Logf: func(string, ...any) {},
		UserLogf: func(_ string, args ...any) {
			for _, v := range args {
				if raw, ok := v.(string); ok && strings.HasPrefix(raw, "https://login.tailscale.com/") && authURL != nil {
					authURL(raw)
				}
			}
		},
	}
	if err := s.Start(); err != nil {
		_ = s.Close()
		return nil, fmt.Errorf("Start Tailscale: %w", err)
	}
	if _, err := s.Up(ctx); err != nil {
		_ = s.Close()
		return nil, fmt.Errorf("Connect to Tailscale: %w", err)
	}
	type result struct {
		listener net.Listener
		err      error
	}
	ready := make(chan result, 1)
	go func() {
		listener, err := s.ListenTLS("tcp", ":443")
		ready <- result{listener, err}
	}()
	select {
	case r := <-ready:
		if r.err != nil {
			_ = s.Close()
			return nil, fmt.Errorf("Listen on Tailscale: %w", r.err)
		}
		domains := s.CertDomains()
		if len(domains) == 0 {
			_ = r.listener.Close()
			_ = s.Close()
			return nil, errors.New("Tailscale HTTPS certificate domain is unavailable")
		}
		return &Listener{Listener: r.listener, URL: "https://" + strings.TrimSuffix(domains[0], "."), server: s}, nil
	case <-ctx.Done():
		_ = s.Close()
		return nil, ctx.Err()
	}
}

func (l *Listener) Close() error {
	_ = l.Listener.Close()
	return l.server.Close()
}
