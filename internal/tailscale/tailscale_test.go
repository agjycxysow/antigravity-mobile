package tailscale

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/agjycxysow/antigravity-mobile/internal/config"
)

func TestOptInAndHostnameValidation(t *testing.T) {
	c := config.Config{HomeDir: t.TempDir(), Listen: config.Listen{TSNetHostname: "agy-mobile"}}
	l, err := Open(context.Background(), c, func(string) { t.Error("Disabled Tailscale called authorization callback") })
	if err != nil || l != nil {
		t.Fatalf("Disabled Tailscale: %v, %v", l, err)
	}
	c.TSNet = true
	for _, name := range []string{"", "-name", "name-", "two.labels", "name_1", "not a label"} {
		c.TSNetHostname = name
		l, err := Open(context.Background(), c, nil)
		if l != nil || err == nil {
			t.Fatalf("Accepted bad hostname %q", name)
		}
	}
	if _, err := os.Stat(filepath.Join(c.HomeDir, "tsnet")); !os.IsNotExist(err) {
		t.Fatal("Disabled or invalid config touched Tailscale state")
	}
	for _, name := range []string{"agy-mobile", "phone1", "a"} {
		if err := config.ValidateTSNetHostname(name); err != nil {
			t.Fatal(err)
		}
	}
}
