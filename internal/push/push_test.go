package push

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func hmacSHA256(key, input []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(input)
	return mac.Sum(nil)
}

// Decrypt one RFC 8188 record as the receiving user agent, using RFC 8291 key derivation.
func decrypt(t *testing.T, receiver *ecdh.PrivateKey, auth, body []byte) []byte {
	t.Helper()
	if len(body) < 103 || binary.BigEndian.Uint32(body[16:20]) != 4096 || body[20] != 65 {
		t.Fatal("Invalid encrypted record framing")
	}
	sender, err := ecdh.P256().NewPublicKey(body[21:86])
	if err != nil {
		t.Fatal(err)
	}
	secret, err := receiver.ECDH(sender)
	if err != nil {
		t.Fatal(err)
	}
	info := append([]byte("WebPush: info\x00"), receiver.PublicKey().Bytes()...)
	info = append(info, sender.Bytes()...)
	ikm := hmacSHA256(hmacSHA256(auth, secret), append(info, 1))
	prk := hmacSHA256(body[:16], ikm)
	key := hmacSHA256(prk, []byte("Content-Encoding: aes128gcm\x00\x01"))[:16]
	nonce := hmacSHA256(prk, []byte("Content-Encoding: nonce\x00\x01"))[:12]
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	data, err := gcm.Open(nil, nonce, body[86:], nil)
	if err != nil || len(data) == 0 || data[len(data)-1] != 2 {
		t.Fatalf("Invalid final record: %v", err)
	}
	return data[:len(data)-1]
}

func TestRFC8291RoundTrip(t *testing.T) {
	receiver, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := []byte("0123456789abcdef")
	for _, payload := range [][]byte{nil, []byte("Tool approval needed"), bytes.Repeat([]byte("a"), 3993)} {
		encrypted, err := encrypt(receiver.PublicKey().Bytes(), auth, payload)
		if err != nil {
			t.Fatal(err)
		}
		if plain := decrypt(t, receiver, auth, encrypted); !bytes.Equal(payload, plain) {
			t.Fatal("Decrypted notification differs")
		}
		if len(encrypted) > 4096 {
			t.Fatal("Record exceeds Web Push service minimum size support")
		}
	}
	if _, err := encrypt(receiver.PublicKey().Bytes(), auth, make([]byte, 3994)); err == nil {
		t.Fatal("Accepted oversized notification")
	}
}

func verifyJWT(t *testing.T, token, public, audience string, now time.Time) {
	t.Helper()
	fields := strings.Split(token, ".")
	if len(fields) != 3 {
		t.Fatal("Malformed JWT")
	}
	decode := func(s string) []byte {
		b, err := base64url.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	var header struct{ Alg string }
	if err := json.Unmarshal(decode(fields[0]), &header); err != nil || header.Alg != "ES256" {
		t.Fatal("Expected ES256 JWT")
	}
	var claims struct {
		Aud, Sub string
		Exp      int64
	}
	if err := json.Unmarshal(decode(fields[1]), &claims); err != nil {
		t.Fatal(err)
	}
	if claims.Aud != audience || claims.Exp <= now.Unix() || claims.Exp > now.Add(24*time.Hour).Unix() ||
		!strings.HasPrefix(claims.Sub, "https://") {
		t.Fatalf("Invalid VAPID claims: %+v", claims)
	}
	pub := decode(public)
	pointX, pointY := elliptic.Unmarshal(elliptic.P256(), pub)
	if pointX == nil || len(pub) != 65 {
		t.Fatal("Invalid P-256 raw public key")
	}
	sig := decode(fields[2])
	if len(sig) != 64 {
		t.Fatal("Expected raw ES256 signature")
	}
	sum := sha256.Sum256([]byte(strings.Join(fields[:2], ".")))
	verifier := &ecdsa.PublicKey{Curve: elliptic.P256(), X: pointX, Y: pointY}
	if !ecdsa.Verify(verifier, sum[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("JWT signature did not verify")
	}
}

func TestRFC8292VAPID(t *testing.T) {
	s, err := New(context.Background(), t.TempDir(), Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	now := time.Now()
	token, err := sign(s.key, "https://push.example.com", now)
	if err != nil {
		t.Fatal(err)
	}
	verifyJWT(t, token, s.PublicKey(), "https://push.example.com", now)
}

func TestTLSDeliveryAndPruning(t *testing.T) {
	type received struct {
		path, ttl, encoding, header string
		data                        []byte
	}
	inbox := make(chan received, 2)
	receiver := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Content-Type") != "application/octet-stream" {
			t.Error("Invalid Web Push HTTP request")
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
		}
		inbox <- received{r.URL.Path, r.Header.Get("TTL"), r.Header.Get("Content-Encoding"), r.Header.Get("Authorization"), body}
		if r.URL.Path == "/gone" {
			w.WriteHeader(410)
		} else {
			w.WriteHeader(201)
		}
	}))
	defer receiver.Close()
	dir := t.TempDir()
	s, err := New(context.Background(), dir, Options{AllowLoopbackForTest: true})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	roots := x509.NewCertPool()
	roots.AddCert(receiver.Certificate())
	s.client.Transport.(*http.Transport).TLSClientConfig = &tls.Config{RootCAs: roots}
	browser, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := []byte("test secret 1234")
	var sub Subscription
	sub.Keys.PublicKey = base64url.EncodeToString(browser.PublicKey().Bytes())
	sub.Keys.Auth = base64url.EncodeToString(auth)
	for _, path := range []string{"/ok", "/gone"} {
		sub.Endpoint = receiver.URL + path
		if err := s.Subscribe(context.Background(), sub); err != nil {
			t.Fatal(err)
		}
	}
	private, err := New(context.Background(), t.TempDir(), Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer private.Close()
	for _, raw := range []string{receiver.URL, "https://localhost/a", "https://[::ffff:127.0.0.1]/a", "https://10.0.0.1/a", "https://100.64.0.1/a", "http://example.com/a", "https://secret@example.com/a"} {
		sub.Endpoint = raw
		if err := private.Subscribe(context.Background(), sub); !errors.Is(err, ErrSubscription) {
			t.Fatalf("Endpoint boundary accepted %s: %v", raw, err)
		}
	}
	n := s.Notify(Notification{Title: "Response ready", SessionID: "session-1"})
	if n != 2 {
		t.Fatalf("Queued %d notifications", n)
	}
	for range n {
		select {
		case item := <-inbox:
			raw, ok := strings.CutPrefix(item.header, "vapid t=")
			token, key, found := strings.Cut(raw, ", k=")
			if item.ttl != "300" || item.encoding != "aes128gcm" || !ok || !found || key != s.PublicKey() {
				t.Fatal("Invalid Web Push headers")
			}
			verifyJWT(t, token, key, receiver.URL, time.Now())
			var notice Notification
			if err := json.Unmarshal(decrypt(t, browser, auth, item.data), &notice); err != nil ||
				notice.Title != "Response ready" || notice.SessionID != "session-1" {
				t.Fatalf("%s: %v %+v", item.path, err, notice)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("Web Push delivery timed out")
		}
	}
	deadline := time.Now().Add(3 * time.Second)
	stateFile := filepath.Join(dir, "push.json")
	for {
		state, err := os.ReadFile(stateFile)
		if err != nil {
			t.Fatal(err)
		}
		var data persisted
		if err := json.Unmarshal(state, &data); err != nil {
			t.Fatal(err)
		}
		if len(data.Subscriptions) == 1 && strings.HasSuffix(data.Subscriptions[0].Endpoint, "/ok") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Gone subscription was not pruned")
		}
		time.Sleep(10 * time.Millisecond)
	}
	info, err := os.Stat(stateFile)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("VAPID key and subscriptions are not private")
	}
	s.Close()
	reloaded, err := New(context.Background(), dir, Options{AllowLoopbackForTest: true})
	if err != nil {
		t.Fatal(err)
	}
	defer reloaded.Close()
	if reloaded.PublicKey() != s.PublicKey() {
		t.Fatal("VAPID identity changed after reload")
	}
	if err := reloaded.Unsubscribe(receiver.URL + "/ok"); err != nil {
		t.Fatal(err)
	}
	if n := reloaded.Notify(Notification{Title: "Test"}); n != 0 {
		t.Fatalf("Queued %d after unsubscribe", n)
	}
}
