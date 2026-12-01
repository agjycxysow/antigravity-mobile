package main

import (
	"bytes"
	"context"
	"encoding/xml"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/agjycxysow/antigravity-mobile/internal/config"
)

func TestCLIFlags(t *testing.T) {
	f, err := parse([]string{"--host", "::1", "--port=19000", "--url", "HTTPS://Example.com:443/path?hidden=value",
		"--tsnet", "--tsnet-hostname", "mobile-one", "-f", "--dry-run"})
	if err != nil || !f.tsnet || !f.foreground || !f.dry || f.host != "::1" || f.port != "19000" ||
		f.origin != "https://example.com" || f.hostname != "mobile-one" {
		t.Fatalf("Unexpected flags: %#v, %v", f, err)
	}
	for _, args := range [][]string{{"pair", "--port", "80"}, {"up", "--port", "65536"}, {"up", "--port", "-1"}, {"up", "--host", "not..host"},
		{"up", "--tsnet-hostname", "a.b"}, {"run", "--dry-run"}, {"logs", "--lines", "-2"}, {"stop", "--purge"}, {"--version", "extra"}} {
		if _, err := parse(args); err == nil {
			t.Errorf("Accepted %v", args)
		}
	}
	f, err = parse([]string{"logs", "--follow", "--lines=2"})
	if err != nil || !f.follow || f.lines != 2 {
		t.Fatalf("Unexpected log flags: %#v, %v", f, err)
	}
	var out bytes.Buffer
	if err := runCLI(context.Background(), []string{"--version"}, &out); err != nil || out.String() != "0.4.0\n" {
		t.Fatal("Broken version output")
	}
}

func TestServiceDefinitionsAndDryRun(t *testing.T) {
	home := t.TempDir()
	state := filepath.Join(home, "runtime state & tools")
	cli := filepath.Join(home, "bin", "agy-mobile")
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "config"))
	t.Setenv("AGY_MOBILE_HOME", state)
	t.Setenv("AGY_APP_DATA_DIR", "antigravity")
	t.Setenv("AGY_MOBILE_PUBLIC_URL", "")
	t.Setenv("AGY_MOBILE_TSNET", "0")
	t.Setenv("AGY_MOBILE_TSNET_HOSTNAME", "")
	t.Setenv("HOST", "")
	t.Setenv("PORT", "19000")
	t.Setenv("PATH", home)
	s := service{Config: config.Config{HomeDir: state, Source: "antigravity",
		Listen: config.Listen{Host: "127.0.0.1", Port: 19000, PublicURL: "https://mobile.example.org", TSNet: true, TSNetHostname: "demo"}},
		platform: "darwin", executable: cli}
	plist := s.definition()
	for i := xml.NewDecoder(strings.NewReader(plist)); ; {
		if _, err := i.Token(); err == io.EOF {
			break
		} else if err != nil {
			t.Fatal(err)
		}
	}
	for _, text := range []string{launchLabel, "<string>" + cli + "</string>", "<string>19000</string>", "<string>--tsnet</string>", "amp; tools/server.log"} {
		if !strings.Contains(plist, text) {
			t.Errorf("Missing plist text %q", text)
		}
	}
	s.platform = "linux"
	unit := s.definition()
	for _, text := range []string{`"run" "--host" "127.0.0.1" "--port" "19000"`,
		`"--tsnet" "--tsnet-hostname" "demo"`, `Environment="AGY_MOBILE_SERVICE=1"`, "WantedBy=default.target"} {
		if !strings.Contains(unit, text) {
			t.Errorf("Missing unit text %q", text)
		}
	}
	for _, args := range [][]string{{"up", "--dry-run", "--tsnet"}, {"uninstall", "--dry-run", "--purge"}} {
		var output bytes.Buffer
		if err := runCLI(context.Background(), args, &output); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(output.String(), "antigravity") {
			t.Fatal("Missing service preview")
		}
	}
	for _, path := range []string{state, definitionPath(runtime.GOOS, home, filepath.Join(home, "config"))} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("Dry run touched %s", path)
		}
	}
	if !ephemeral(cli) || ephemeral("/opt/agy-mobile/agy-mobile") {
		t.Fatal("Unexpected temporary path classification")
	}
}
