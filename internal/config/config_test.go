package config

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

func TestLoadAndPublicURL(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("AGY_MOBILE_HOME", filepath.Join(home, "state"))
	t.Setenv("AGY_APP_DATA_DIR", "")
	t.Setenv("AGY_MOBILE_TSNET", "0")
	t.Setenv("AGY_MOBILE_TSNET_HOSTNAME", "")
	t.Setenv("AGY_MOBILE_PUBLIC_URL", "")
	t.Setenv("HOST", "")
	t.Setenv("PORT", "0")
	c, err := Load()
	if err != nil || c.Port != 0 || c.Source != "antigravity-cli" || c.Host != "0.0.0.0" || c.TSNet || c.TSNetHostname != "agy-mobile" {
		t.Fatalf("Unexpected environment config: %#v, %v", c, err)
	}
	if err := os.MkdirAll(c.Brain("antigravity"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(c.HomeDir, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(c.HomeDir, "listen.json")
	if err := store.WriteJSON(file, Listen{Host: "127.0.0.1", Port: 20000}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AGY_MOBILE_TSNET", "1")
	t.Setenv("AGY_MOBILE_TSNET_HOSTNAME", "mobile-test")
	t.Setenv("AGY_MOBILE_PUBLIC_URL", "HTTPS://Example.org:443/private?token=secret#hash")
	c, err = Load()
	if err != nil || c.Source != "antigravity" || !c.TSNet || c.TSNetHostname != "mobile-test" ||
		PairingOrigin(c.Listen) != "https://example.org" || c.Host != "127.0.0.1" {
		t.Fatalf("Unexpected merged config: %#v, %v", c, err)
	}
	for _, raw := range []string{"https://admin@host", "https://@host", "http:///path", "ftp://host", "http://host:65536", "http://host/back\\slash", "http://white space"} {
		if _, err := NormalizePublicURL(raw); err == nil {
			t.Errorf("Accepted %q", raw)
		}
	}
	t.Setenv("AGY_REMOTE_INSTANCE_ID", "test-id")
	if got := ReadFallbackRemoteURL(c, "sample"); got != "https://antigravity.google.com/r/test-id?p=c%2Fsample" {
		t.Fatal(got)
	}
}
