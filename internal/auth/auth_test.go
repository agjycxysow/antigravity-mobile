package auth

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/agjycxysow/antigravity-mobile/internal/config"
)

func TestNodeInteroperability(t *testing.T) {
	dir := t.TempDir()
	key, err := config.LoadOrCreateSecrets(dir)
	if err != nil {
		t.Fatal(err)
	}
	cookie, err := Cookie(key, true, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	goCode, err := IssuePairingToken(dir)
	if err != nil {
		t.Fatal(err)
	}
	js := `
import { verifySessionCookie, createSessionCookie, issuePairingToken, consumePairingToken } from '../../src/auth.js';
const [dir, key, cookie, code] = process.argv.slice(1);
if (!verifySessionCookie(key, cookie) || !consumePairingToken(dir, code) || consumePairingToken(dir, code)) process.exit(1);
console.log(createSessionCookie(key, false).split(';')[0].slice('agy_mobile='.length));
console.log(issuePairingToken(dir));`
	out, err := exec.Command("node", "--input-type=module", "-e", js, dir, key, cookie.Value, goCode).Output()
	if err != nil {
		t.Fatal("Node rejected Go's credentials:", err)
	}
	node := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(node) != 2 || !Verify(key, node[0], time.Now()) || Verify(key, node[0], time.Now().Add(31*24*time.Hour)) {
		t.Fatal("Go did not enforce the Node cookie format or expiry")
	}
	if Verify(key, node[0][:len(node[0])-2]+"..", time.Now()) {
		t.Fatal("Tampered cookie was accepted")
	}
	for _, file := range []string{"secrets.json", "pairing", "claim-" + digest(node[1])} {
		info, err := os.Stat(filepath.Join(dir, file))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0600 {
			t.Fatalf("%s mode: %o", file, info.Mode().Perm())
		}
	}
	var accepted atomic.Int32
	var wg sync.WaitGroup
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok, err := ConsumePairingToken(dir, node[1])
			if err != nil {
				t.Error(err)
			}
			if ok {
				accepted.Add(1)
			}
		}()
	}
	wg.Wait()
	if accepted.Load() != 1 {
		t.Fatal("Expected exactly one pairing claim")
	}
	if !cookie.Secure || !cookie.HttpOnly || cookie.MaxAge != 2592000 || !strings.Contains(cookie.String(), "SameSite=Lax") {
		t.Fatal("Missing session cookie attributes")
	}
}
