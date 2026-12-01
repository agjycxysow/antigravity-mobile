package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	agymobile "github.com/agjycxysow/antigravity-mobile"
	"github.com/agjycxysow/antigravity-mobile/internal/auth"
	"github.com/agjycxysow/antigravity-mobile/internal/config"
	"github.com/agjycxysow/antigravity-mobile/internal/qr"
	"github.com/agjycxysow/antigravity-mobile/internal/server"
	"github.com/agjycxysow/antigravity-mobile/internal/store"
	"github.com/agjycxysow/antigravity-mobile/internal/tailscale"
)

const help = `Usage: agy-mobile [command] [options] (alias: antigravity-mobile)

  up [--host H] [--port N] [--url ORIGIN] [--tsnet] [--tsnet-hostname NAME]
     [--foreground|-f] [--dry-run]   Start the gateway and print a pairing QR code
  run [--host H] [--port N] [--url ORIGIN] [--tsnet] [--tsnet-hostname NAME]
                                    Run in the foreground
  pair [--url ORIGIN]                Generate a one-time pairing link
  status                            Show service and network status
  doctor                            Check environment and connectivity
  logs [-f] [-n N]                   Show recent logs (default: 50 lines)
  stop                              Stop the background service
  restart                           Restart the background service
  uninstall [--purge] [--dry-run]     Remove the service, optionally removing its data
  help, -h, --help                   Show help
  -v, --version                     Show version`

type flags struct {
	command                               string
	host, port, origin, hostname          string
	tsnet, foreground, dry, purge, follow bool
	lines                                 int
}

var hostLabel = regexp.MustCompile(`^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)

func validHost(host string) bool {
	if _, err := netip.ParseAddr(host); err == nil {
		return true
	}
	host = strings.TrimSuffix(host, ".")
	if len(host) == 0 || len(host) > 253 {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if !hostLabel.MatchString(label) {
			return false
		}
	}
	return true
}

func parse(args []string) (flags, error) {
	f := flags{command: "up", lines: 50}
	if len(args) > 0 {
		switch args[0] {
		case "-h", "--help", "help":
			f.command = "help"
		case "-v", "--version":
			f.command = "version"
		case "up", "run", "pair", "status", "doctor", "logs", "stop", "restart", "uninstall":
			f.command = args[0]
		default:
			if !strings.HasPrefix(args[0], "-") {
				return f, errors.New("Unknown command")
			}
		}
		if f.command != "up" || args[0] == "up" {
			args = args[1:]
		}
	}
	listen := f.command == "up" || f.command == "run"
	for len(args) > 0 {
		flag, inline, hasInline := strings.Cut(args[0], "=")
		args = args[1:]
		switch {
		case listen && flag == "--tsnet" && !hasInline:
			f.tsnet = true
		case f.command == "up" && (flag == "--foreground" || flag == "-f") && !hasInline:
			f.foreground = true
		case (f.command == "up" || f.command == "uninstall") && flag == "--dry-run" && !hasInline:
			f.dry = true
		case f.command == "uninstall" && flag == "--purge" && !hasInline:
			f.purge = true
		case f.command == "logs" && (flag == "-f" || flag == "--follow") && !hasInline:
			f.follow = true
		case listen && (flag == "--host" || flag == "--port" || flag == "--tsnet-hostname"),
			(listen || f.command == "pair") && flag == "--url", f.command == "logs" && (flag == "-n" || flag == "--lines"):
			v := inline
			if !hasInline && len(args) > 0 {
				v, args = args[0], args[1:]
			}
			if v == "" || strings.HasPrefix(v, "-") {
				return f, fmt.Errorf("Missing value for %s", flag)
			}
			switch flag {
			case "--host":
				if !validHost(v) {
					return f, errors.New("Invalid host")
				}
				f.host = v
			case "--port":
				if _, err := config.ParsePort(v); err != nil {
					return f, err
				}
				f.port = v
			case "--url":
				u, err := config.NormalizePublicURL(v)
				if err != nil {
					return f, err
				}
				if u == "" {
					return f, errors.New("Missing value for --url")
				}
				f.origin = u
			case "--tsnet-hostname":
				if err := config.ValidateTSNetHostname(v); err != nil {
					return f, err
				}
				f.hostname = v
			case "-n", "--lines":
				n, err := strconv.Atoi(v)
				if err != nil || n < 0 || strings.HasPrefix(v, "+") {
					return f, errors.New("Invalid line count")
				}
				f.lines = n
			}
		default:
			return f, fmt.Errorf("Unknown option for %s", f.command)
		}
	}
	return f, nil
}

func (f flags) apply(c config.Config) config.Config {
	if f.host != "" {
		c.Host = f.host
	}
	if f.port != "" {
		c.Port, _ = config.ParsePort(f.port)
	}
	if f.origin != "" {
		c.PublicURL = f.origin
	}
	if f.tsnet {
		c.TSNet = true
	}
	if f.hostname != "" {
		c.TSNetHostname = f.hostname
	}
	return c
}

type health struct {
	Ready            bool
	WarmSessions     int
	Runtime, Version string
	TSNetURL         string `json:"tsnetUrl"`
}

func printPair(w io.Writer, c config.Config, tsnetURL string) error {
	if _, err := config.LoadOrCreateSecrets(c.HomeDir); err != nil {
		return err
	}
	code, err := auth.IssuePairingToken(c.HomeDir)
	if err != nil {
		return err
	}
	primary := config.PairingOrigin(c.Listen)
	if c.PublicURL == "" && tsnetURL != "" {
		primary = tsnetURL
	}
	suffix := "/pair?code=" + code
	link := primary + suffix
	fmt.Fprintln(w, "Open this one-time pairing link on your phone")
	fmt.Fprintln(w, link)
	matrix, err := qr.Render(link)
	if err != nil {
		fmt.Fprintln(w, "Copy the pairing link to your phone.")
	} else {
		fmt.Fprintln(w, matrix)
	}
	if c.PublicURL == "" && tsnetURL == "" {
		vpn := config.DetectTailscale()
		host := vpn.DNSName
		if host == "" {
			host = vpn.IPv4
		}
		if host != "" {
			origin := "http://" + net.JoinHostPort(host, strconv.Itoa(c.Port))
			if origin != primary {
				fmt.Fprintln(w, "Tailscale  "+origin+suffix)
			}
		}
	}
	return nil
}

func validLoginURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Host == "login.tailscale.com" && u.User == nil
}

func run(ctx context.Context, c config.Config, showPair bool, out io.Writer) error {
	listener, err := net.Listen("tcp", c.Address())
	if err != nil {
		return err
	}
	defer listener.Close()
	if addr, ok := listener.Addr().(*net.TCPAddr); ok {
		c.Port = addr.Port
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	gateway, err := server.New(runCtx, c, server.Options{})
	if err != nil {
		return err
	}
	defer gateway.Close()
	httpServer := &http.Server{Handler: gateway, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 65 * time.Second}
	defer httpServer.Close()
	serverDone := make(chan error, 2)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); serverDone <- httpServer.Serve(listener) }()

	type network struct {
		url string
		err error
	}
	tsDone := make(chan network, 1)
	if !c.TSNet {
		tsDone <- network{}
	} else {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var loginMu sync.Mutex
			last := ""
			finished := false
			vpn, err := tailscale.Open(runCtx, c, func(url string) {
				loginMu.Lock()
				defer loginMu.Unlock()
				if finished || url == last || !validLoginURL(url) {
					return
				}
				last = url
				if showPair {
					fmt.Fprintln(out, "Authorize this Tailscale node at "+url)
				} else if file, err := store.Child(c.HomeDir, "tsnet", "login-url"); err == nil {
					_ = store.Write(file, []byte(url), 0600, false)
				}
			})
			loginMu.Lock()
			finished = true
			if c.TSNet && !showPair {
				if file, err := store.Child(c.HomeDir, "tsnet", "login-url"); err == nil {
					_ = os.Remove(file)
				}
			}
			loginMu.Unlock()
			if err != nil || vpn == nil {
				tsDone <- network{err: err}
				return
			}
			defer vpn.Close()
			gateway.SetTSNetURL(vpn.URL)
			wg.Add(1)
			go func() { defer wg.Done(); serverDone <- httpServer.Serve(vpn.Listener) }()
			tsDone <- network{url: vpn.URL}
			<-runCtx.Done()
		}()
	}
	defer func() { cancel(); _ = httpServer.Close(); wg.Wait() }()

	if showPair {
		var vpn network
		select {
		case vpn = <-tsDone:
			if vpn.err != nil {
				return vpn.err
			}
		case <-ctx.Done():
			return nil
		case err := <-serverDone:
			return err
		}
		if _, err := waitReady(runCtx, c.Listen); err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		if err := printPair(out, c, vpn.url); err != nil {
			return err
		}
		fmt.Fprintln(out, "Press Ctrl+C to stop.")
	} else {
		select {
		case vpn := <-tsDone:
			if vpn.err != nil && ctx.Err() == nil {
				return vpn.err
			}
		case <-ctx.Done():
			return nil
		case err := <-serverDone:
			return err
		}
	}
	select {
	case <-ctx.Done():
		cancel()
		stop, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		_ = httpServer.Shutdown(stop)
		return nil
	case err := <-serverDone:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func ephemeral(executable string) bool {
	for _, path := range strings.Split(filepath.Clean(executable), string(filepath.Separator)) {
		if path == "_npx" {
			return true
		}
	}
	for _, dir := range []string{os.TempDir(), physicalPath(os.TempDir())} {
		rel, err := filepath.Rel(dir, executable)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func physicalPath(file string) string {
	path, err := filepath.EvalSymlinks(file)
	if err != nil {
		return file
	}
	return path
}

func runCLI(ctx context.Context, args []string, out io.Writer) error {
	f, err := parse(args)
	if err != nil {
		return err
	}
	switch f.command {
	case "help":
		fmt.Fprintln(out, help)
		return nil
	case "version":
		fmt.Fprintln(out, agymobile.Version)
		return nil
	}
	c, err := config.Load()
	if err != nil {
		return err
	}
	c = f.apply(c)
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	executable = physicalPath(executable)
	svc, err := newService(c, executable)
	if err != nil {
		return err
	}
	switch f.command {
	case "run":
		return run(ctx, c, os.Getenv("AGY_MOBILE_SERVICE") != "1", out)
	case "up":
		if f.dry {
			if c.Port == 0 {
				return errors.New("Background service requires a fixed port")
			}
			fmt.Fprint(out, svc.definition())
			return nil
		}
		if f.foreground || ephemeral(executable) {
			return run(ctx, c, true, out)
		}
		return svc.up(ctx, out, true)
	case "restart":
		if ephemeral(executable) {
			return errors.New("Install the binary outside the temporary directory to restart the service")
		}
		if _, provided := os.LookupEnv("AGY_MOBILE_TSNET"); !provided {
			file, err := store.Child(c.HomeDir, "listen.json")
			if err != nil {
				return err
			}
			var installed config.Listen
			if err := store.ReadJSON(file, &installed); err == nil {
				svc.TSNet = installed.TSNet
			} else if !os.IsNotExist(err) {
				return err
			}
		}
		return svc.up(ctx, out, false)
	case "pair":
		h, _ := probe(ctx, c.Listen)
		return printPair(out, c, h.TSNetURL)
	case "logs":
		return svc.logs(ctx, out, f.lines, f.follow)
	case "status", "doctor":
		if f.command == "doctor" {
			fmt.Fprintln(out, "Antigravity Mobile "+agymobile.Version+" (Go)")
			agyCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			raw, err := exec.CommandContext(agyCtx, "agy", "--version").Output()
			cancel()
			version := regexp.MustCompile(`[0-9]+\.[0-9]+\.[0-9]+`).Find(raw)
			if err == nil && len(version) > 0 {
				fmt.Fprintln(out, "agy  "+string(version))
			} else if err == nil {
				fmt.Fprintln(out, "Official agy CLI found")
			} else {
				fmt.Fprintln(out, "Install and sign in to the official agy CLI")
			}
			fmt.Fprintln(out, "Data dir  "+c.Brain(c.Source))
			if file, err := store.Child(c.HomeDir, "secrets.json"); err == nil {
				if info, err := os.Stat(file); err == nil {
					fmt.Fprintf(out, "Secrets mode  %04o\n", info.Mode().Perm())
				} else {
					fmt.Fprintln(out, "Secrets mode  not paired yet")
				}
			}
		}
		return svc.status(ctx, out)
	case "stop":
		if err := svc.stop(ctx); err != nil {
			return err
		}
		fmt.Fprintln(out, "Background service stopped")
		return nil
	case "uninstall":
		if f.dry {
			fmt.Fprintf(out, "Remove service %s; purge runtime directory: %t\n", svc.file, f.purge)
			return nil
		}
		if err := svc.uninstall(ctx, f.purge); err != nil {
			return err
		}
		fmt.Fprintln(out, "Uninstalled Antigravity Mobile")
	}
	return nil
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := runCLI(ctx, os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
