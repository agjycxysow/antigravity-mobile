package main

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	agymobile "github.com/agjycxysow/antigravity-mobile"
	"github.com/agjycxysow/antigravity-mobile/internal/config"
	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

const launchLabel = "com.antigravity.mobile"
const unitName = "antigravity-mobile.service"

type service struct {
	config.Config
	platform, file, executable string
}

func newService(c config.Config, executable string) (service, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return service{}, err
	}
	managerHome := os.Getenv("XDG_CONFIG_HOME")
	if managerHome == "" {
		managerHome = filepath.Join(home, ".config")
	}
	return service{Config: c, platform: runtime.GOOS, file: definitionPath(runtime.GOOS, home, managerHome), executable: executable}, nil
}

func definitionPath(platform, home, managerHome string) string {
	if platform == "darwin" {
		return filepath.Join(home, "Library", "LaunchAgents", launchLabel+".plist")
	}
	return filepath.Join(managerHome, "systemd", "user", unitName)
}

func (s service) args() []string {
	args := []string{"run", "--host", s.Host, "--port", strconv.Itoa(s.Port)}
	if s.PublicURL != "" {
		args = append(args, "--url", s.PublicURL)
	}
	if s.TSNet {
		args = append(args, "--tsnet", "--tsnet-hostname", s.TSNetHostname)
	}
	return args
}

func (s service) environment() []string {
	return []string{"AGY_MOBILE_SERVICE=1", "AGY_MOBILE_HOME=" + s.HomeDir, "AGY_APP_DATA_DIR=" + s.Source,
		"AGY_MOBILE_PUBLIC_URL=" + s.PublicURL, "AGY_MOBILE_TSNET=" + map[bool]string{true: "1", false: "0"}[s.TSNet],
		"AGY_MOBILE_TSNET_HOSTNAME=" + s.TSNetHostname, "PATH=" + os.Getenv("PATH")}
}

func xmlText(s string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

func systemdValue(s string) string {
	return strconv.Quote(strings.ReplaceAll(s, "%", "%%"))
}

func (s service) definition() string {
	logPath := filepath.Join(s.HomeDir, "server.log")
	argv := append([]string{s.executable}, s.args()...)
	var b strings.Builder
	if s.platform == "darwin" {
		b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.antigravity.mobile</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProgramArguments</key><array>
`)
		for _, arg := range argv {
			fmt.Fprintf(&b, "    <string>%s</string>\n", xmlText(arg))
		}
		b.WriteString("  </array>\n  <key>EnvironmentVariables</key><dict>\n")
		for _, env := range s.environment() {
			key, value, _ := strings.Cut(env, "=")
			fmt.Fprintf(&b, "    <key>%s</key><string>%s</string>\n", key, xmlText(value))
		}
		fmt.Fprintf(&b, "  </dict>\n  <key>StandardOutPath</key><string>%s</string>\n  <key>StandardErrorPath</key><string>%s</string>\n</dict></plist>\n",
			xmlText(logPath), xmlText(logPath))
		return b.String()
	}
	b.WriteString("[Unit]\nDescription=Antigravity Mobile\n\n[Service]\nType=simple\nUMask=0077\nRestart=on-failure\nRestartSec=2s\nExecStart=")
	for i, arg := range argv {
		if i > 0 {
			b.WriteByte(' ')
			arg = strings.ReplaceAll(arg, "$", "$$")
		}
		b.WriteString(systemdValue(arg))
	}
	for _, env := range s.environment() {
		fmt.Fprintf(&b, "\nEnvironment=%s", systemdValue(env))
	}
	fmt.Fprintf(&b, "\nStandardOutput=%s\nStandardError=%s\n\n[Install]\nWantedBy=default.target\n",
		strings.ReplaceAll("append:"+logPath, "%", "%%"), strings.ReplaceAll("append:"+logPath, "%", "%%"))
	return b.String()
}

func manager(ctx context.Context, name string, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, name, args...).Run()
}

func (s service) job() string { return "gui/" + strconv.Itoa(os.Getuid()) + "/" + launchLabel }

func (s service) systemd(ctx context.Context) bool {
	return s.platform == "linux" && manager(ctx, "systemctl", "--user", "show-environment") == nil
}

func (s service) active(ctx context.Context) bool {
	if s.platform == "darwin" {
		return manager(ctx, "launchctl", "print", s.job()) == nil
	}
	return manager(ctx, "systemctl", "--user", "is-active", "--quiet", unitName) == nil
}

type pidState struct {
	pid            int
	stale, foreign bool
}

func (s service) pid() (pidState, error) {
	file, err := store.Child(s.HomeDir, "server.pid")
	if err != nil {
		return pidState{}, err
	}
	data, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		return pidState{}, nil
	}
	if err != nil {
		return pidState{}, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 1 || pid > 2147483647 {
		return pidState{stale: true}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	b, err := exec.CommandContext(ctx, "ps", "-ww", "-p", strconv.Itoa(pid), "-o", "args=").Output()
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 && len(bytes.TrimSpace(b)) == 0 {
		return pidState{stale: true}, nil
	}
	if err != nil {
		return pidState{}, errors.New("Could not inspect the background process")
	}
	args := strings.TrimSpace(string(b))
	if strings.HasSuffix(args, "<defunct>") || strings.HasPrefix(args, "(agy-mobile)") {
		return pidState{stale: true}, nil
	}
	if args != s.executable+" run" && !strings.HasPrefix(args, s.executable+" run ") {
		return pidState{foreign: true}, nil
	}
	if s.platform == "linux" {
		executable, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
		if os.IsNotExist(err) {
			return pidState{stale: true}, nil
		}
		if err != nil || strings.TrimSuffix(executable, " (deleted)") != s.executable {
			return pidState{foreign: true}, nil
		}
	}
	return pidState{pid: pid}, nil
}

func (s service) stop(ctx context.Context) error {
	state, err := s.pid()
	if err != nil {
		return err
	}
	if state.foreign {
		return errors.New("PID belongs to another process")
	}
	if s.active(ctx) {
		if s.platform == "darwin" {
			err = manager(ctx, "launchctl", "bootout", s.job())
		} else {
			err = manager(ctx, "systemctl", "--user", "stop", unitName)
		}
		if err != nil {
			return fmt.Errorf("Stop service: %w", err)
		}
	}
	if state.pid != 0 {
		state, err = s.pid()
		if err != nil {
			return err
		}
		if state.foreign {
			return errors.New("PID belongs to another process")
		}
		if state.pid != 0 {
			if err := syscall.Kill(state.pid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
				return err
			}
			deadline := time.Now().Add(6 * time.Second)
			for time.Now().Before(deadline) {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(100 * time.Millisecond):
				}
				current, err := s.pid()
				if err != nil {
					return err
				}
				if current.pid != state.pid {
					break
				}
			}
			current, err := s.pid()
			if err != nil {
				return err
			}
			if current.pid == state.pid {
				return errors.New("Background process is still running")
			}
			state = current
		}
	}
	if state.stale {
		file, err := store.Child(s.HomeDir, "server.pid")
		if err != nil {
			return err
		}
		if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

var healthClient = &http.Client{Timeout: 1500 * time.Millisecond, Transport: &http.Transport{},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func probe(ctx context.Context, c config.Listen) (health, error) {
	switch c.Host {
	case "0.0.0.0":
		c.Host = "127.0.0.1"
	case "::":
		c.Host = "::1"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+c.Address()+"/api/health", nil)
	if err != nil {
		return health{}, err
	}
	r, err := healthClient.Do(req)
	if err != nil {
		return health{}, err
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return health{}, errors.New("Gateway is unreachable")
	}
	var result struct {
		*health
		Ready *bool `json:"ready"`
	}
	h := health{}
	result.health = &h
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&result); err != nil {
		return h, err
	}
	if result.Ready == nil {
		return h, errors.New("Invalid gateway health response")
	}
	h.Ready = *result.Ready
	if u, err := config.NormalizePublicURL(h.TSNetURL); err == nil && strings.HasPrefix(u, "https://") {
		h.TSNetURL = u
	} else {
		h.TSNetURL = ""
	}
	return h, nil
}

func waitReady(ctx context.Context, c config.Listen) (health, error) {
	return waitForGateway(ctx, c, false, nil)
}

func waitForGateway(ctx context.Context, c config.Listen, requireVPN bool, onTick func()) (health, error) {
	timeout := 25 * time.Second
	if requireVPN {
		timeout = 5 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		if h, err := probe(ctx, c); err == nil && h.Ready && (!requireVPN || h.TSNetURL != "") {
			return h, nil
		}
		if onTick != nil {
			onTick()
		}
		select {
		case <-ctx.Done():
			return health{}, errors.New("Gateway did not become ready. Check agy-mobile logs.")
		case <-tick.C:
		}
	}
}

func (s service) up(ctx context.Context, out io.Writer, showPair bool) error {
	if s.Port == 0 {
		return errors.New("Background service requires a fixed port")
	}
	if err := os.MkdirAll(s.HomeDir, 0700); err != nil {
		return err
	}
	listenFile, err := store.Child(s.HomeDir, "listen.json")
	if err != nil {
		return err
	}
	var installed config.Listen
	readErr := store.ReadJSON(listenFile, &installed)
	if readErr == nil && installed.TSNetHostname == "" {
		installed.TSNetHostname = "agy-mobile"
	}
	if showPair && readErr == nil && installed == s.Listen {
		if h, err := probe(ctx, s.Listen); err == nil && h.Ready && h.Runtime == "go" && h.Version == agymobile.Version && (!s.TSNet || h.TSNetURL != "") {
			fmt.Fprintln(out, "Gateway already running")
			return printPair(out, s.Config, h.TSNetURL)
		}
	}
	if err := s.stop(ctx); err != nil {
		return err
	}
	logFile, err := store.Child(s.HomeDir, "server.log")
	if err != nil {
		return err
	}
	log, err := os.OpenFile(logFile, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0600)
	if err != nil {
		return err
	}
	defer log.Close()
	if err := store.WriteJSON(listenFile, s.Listen); err != nil {
		return err
	}
	switch {
	case s.platform == "darwin":
		if err := s.writeDefinition(); err != nil {
			return err
		}
		domain, _, _ := strings.Cut(s.job(), "/"+launchLabel)
		if err := manager(ctx, "launchctl", "bootstrap", domain, s.file); err != nil {
			return fmt.Errorf("Start LaunchAgent: %w", err)
		}
	case s.systemd(ctx):
		if err := s.writeDefinition(); err != nil {
			return err
		}
		if err := manager(ctx, "systemctl", "--user", "daemon-reload"); err != nil {
			return fmt.Errorf("Reload systemd: %w", err)
		}
		if err := manager(ctx, "systemctl", "--user", "enable", "--now", unitName); err != nil {
			return fmt.Errorf("Start systemd service: %w", err)
		}
	default:
		if err := s.detach(log); err != nil {
			return err
		}
	}
	last := ""
	h, err := waitForGateway(ctx, s.Listen, s.TSNet, func() {
		if !s.TSNet {
			return
		}
		file, err := store.Child(s.HomeDir, "tsnet", "login-url")
		if err != nil {
			return
		}
		b, err := os.ReadFile(file)
		if err == nil && validLoginURL(string(b)) && last != string(b) {
			last = string(b)
			fmt.Fprintln(out, "Authorize this Tailscale node at "+last)
		}
	})
	if err != nil {
		return err
	}
	if showPair {
		return printPair(out, s.Config, h.TSNetURL)
	}
	fmt.Fprintln(out, "Gateway restarted")
	return nil
}

func (s service) writeDefinition() error {
	if err := os.MkdirAll(filepath.Dir(s.file), 0700); err != nil {
		return err
	}
	return store.Write(s.file, []byte(s.definition()), 0600, false)
}

func (s service) detach(log *os.File) error {
	file, err := store.Child(s.HomeDir, "server.pid")
	if err != nil {
		return err
	}
	// Claim the PID path before starting the child so two detached starts cannot win.
	pidFile, err := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer pidFile.Close()
	cmd := exec.Command(s.executable, s.args()...)
	cmd.Env = append(os.Environ(), s.environment()...)
	cmd.Stdout, cmd.Stderr = log, log
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		_ = os.Remove(file)
		return err
	}
	if _, err := fmt.Fprintln(pidFile, cmd.Process.Pid); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		_ = os.Remove(file)
		return err
	}
	return cmd.Process.Release()
}

func (s service) status(ctx context.Context, out io.Writer) error {
	state, err := s.pid()
	if err != nil {
		return err
	}
	running := s.active(ctx)
	if s.platform == "darwin" {
		fmt.Fprintln(out, "LaunchAgent  "+map[bool]string{true: "loaded", false: "not loaded"}[running])
	} else {
		fmt.Fprintln(out, "systemd  "+map[bool]string{true: "running", false: "stopped"}[running])
	}
	if state.pid != 0 {
		fmt.Fprintln(out, "Background PID ", state.pid)
	}
	if state.stale || state.foreign {
		fmt.Fprintln(out, "Background PID  stale or foreign")
	}
	fmt.Fprintf(out, "Listen  %s  port %d\n", s.Host, s.Port)
	if h, err := probe(ctx, s.Listen); err == nil {
		fmt.Fprintf(out, "/api/health  ready=%t warmSessions=%d\n", h.Ready, h.WarmSessions)
		if h.TSNetURL != "" {
			fmt.Fprintln(out, "Embedded Tailscale  "+h.TSNetURL)
		}
	} else {
		fmt.Fprintln(out, "/api/health  unreachable")
	}
	if s.PublicURL != "" {
		fmt.Fprintln(out, "AGY_MOBILE_PUBLIC_URL  "+s.PublicURL)
	}
	addresses := config.DetectLanAddresses()
	if len(addresses) == 0 {
		addresses = []string{"not detected"}
	}
	fmt.Fprintln(out, "LAN  "+strings.Join(addresses, ", "))
	vpn := config.DetectTailscale()
	if vpn.DNSName != "" || vpn.IPv4 != "" {
		fmt.Fprintln(out, "Tailscale  "+strings.TrimSpace(vpn.DNSName+" "+vpn.IPv4))
	}
	return nil
}

func (s service) logs(ctx context.Context, out io.Writer, n int, follow bool) error {
	file, err := store.Child(s.HomeDir, "server.log")
	if err != nil {
		return err
	}
	f, err := os.Open(file)
	if os.IsNotExist(err) {
		fmt.Fprintln(out, "No service logs yet. Start the background service first.")
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	if err := seekLines(f, n); err != nil {
		return err
	}
	for {
		if _, err := io.Copy(out, f); err != nil {
			return err
		}
		if !follow {
			return nil
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func seekLines(f *os.File, n int) error {
	end, err := f.Seek(0, io.SeekEnd)
	if err != nil || n == 0 || end == 0 {
		return err
	}
	var buffer [8192]byte
	for pos := end; pos > 0; {
		size := min(pos, int64(len(buffer)))
		pos -= size
		if _, err := f.ReadAt(buffer[:size], pos); err != nil {
			return err
		}
		for i := int(size) - 1; i >= 0; i-- {
			if buffer[i] != '\n' || pos+int64(i) == end-1 {
				continue
			}
			n--
			if n == 0 {
				_, err = f.Seek(pos+int64(i)+1, io.SeekStart)
				return err
			}
		}
	}
	_, err = f.Seek(0, io.SeekStart)
	return err
}

func (s service) uninstall(ctx context.Context, purge bool) error {
	if err := s.stop(ctx); err != nil {
		return err
	}
	systemd := s.systemd(ctx)
	if s.platform == "linux" {
		if _, err := os.Stat(s.file); err == nil {
			if !systemd {
				return errors.New("Run uninstall from a session with systemd user access")
			}
			if err := manager(ctx, "systemctl", "--user", "disable", unitName); err != nil {
				return fmt.Errorf("Disable service: %w", err)
			}
		} else if !os.IsNotExist(err) {
			return err
		}
	}
	if err := os.Remove(s.file); err != nil && !os.IsNotExist(err) {
		return err
	}
	if systemd {
		if err := manager(ctx, "systemctl", "--user", "daemon-reload"); err != nil {
			return fmt.Errorf("Reload systemd: %w", err)
		}
	}
	if purge {
		return purgeRuntime(s.HomeDir)
	}
	return nil
}

var ownedFile = regexp.MustCompile(`^(?:sessions-cache\.json|push\.json|server\.pid|listen\.json|secrets\.json|pairing|server\.log|claim-[a-f0-9]{64})$`)

func purgeRuntime(dir string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	if physicalPath(dir) == physicalPath(home) || dir == string(filepath.Separator) {
		return store.ErrPath
	}
	info, err := os.Lstat(dir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return store.ErrPath
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.Type().IsRegular() && ownedFile.MatchString(name) {
			continue
		}
		if entry.IsDir() && name == "tsnet" {
			continue
		}
		if entry.IsDir() && name == "btw" {
			files, err := os.ReadDir(filepath.Join(dir, name))
			if err != nil {
				return err
			}
			if !slices.ContainsFunc(files, func(file os.DirEntry) bool {
				id, ok := strings.CutSuffix(file.Name(), ".json")
				return !file.Type().IsRegular() || !ok || !store.IsValidID(id)
			}) {
				continue
			}
		}
		return errors.New("Runtime directory contains unrelated files")
	}
	for _, entry := range entries {
		if err := os.RemoveAll(filepath.Join(dir, entry.Name())); err != nil {
			return err
		}
	}
	return os.Remove(dir)
}
