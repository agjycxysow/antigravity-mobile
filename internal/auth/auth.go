package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"time"

	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

const lifetime = 30 * 24 * 60 * 60

var digestPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var cookiePattern = regexp.MustCompile(`^([0-9]{10,12})\.([a-f0-9]{32})\.([a-zA-Z0-9_-]{43})$`)

func digest(code string) string {
	hash := sha256.Sum256([]byte(code))
	return hex.EncodeToString(hash[:])
}

func active(dir string) (string, string, error) {
	file, err := store.Child(dir, "pairing")
	if err != nil {
		return "", "", err
	}
	data, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		err = nil
	}
	return file, string(data), err
}

func IssuePairingToken(dir string) (string, error) {
	file, previous, err := active(dir)
	if err != nil {
		return "", err
	}
	bytes := make([]byte, 24)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	code := base64.RawURLEncoding.EncodeToString(bytes)
	hash := digest(code)
	claim, err := store.Child(dir, "claim-"+hash)
	if err != nil {
		return "", err
	}
	if err := store.Write(claim, nil, 0600, true); err != nil {
		return "", err
	}
	if err := store.Write(file, []byte(hash), 0600, false); err != nil {
		_ = os.Remove(claim)
		return "", err
	}
	if digestPattern.MatchString(previous) {
		if old, err := store.Child(dir, "claim-"+previous); err == nil {
			_ = os.Remove(old)
		}
	}
	return code, nil
}

func ConsumePairingToken(dir, code string) (bool, error) {
	if len(code) != 32 {
		return false, nil
	}
	_, previous, err := active(dir)
	if err != nil {
		return false, err
	}
	hash := digest(code)
	if subtle.ConstantTimeCompare([]byte(previous), []byte(hash)) != 1 {
		return false, nil
	}
	file, err := store.Child(dir, "claim-"+hash)
	if err != nil {
		return false, err
	}
	err = os.Remove(file)
	if os.IsNotExist(err) {
		return false, nil
	}
	return err == nil, err
}

func mac(key, body string) string {
	hash := hmac.New(sha256.New, []byte(key))
	hash.Write([]byte(body))
	return base64.RawURLEncoding.EncodeToString(hash.Sum(nil))
}

func Cookie(key string, secure bool, now time.Time) (*http.Cookie, error) {
	bytes := make([]byte, 16)
	if _, err := rand.Read(bytes); err != nil {
		return nil, err
	}
	body := strconv.FormatInt(now.Unix()+lifetime, 10) + "." + hex.EncodeToString(bytes)
	return &http.Cookie{Name: "agy_mobile", Value: body + "." + mac(key, body), Path: "/", MaxAge: lifetime,
		HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: secure}, nil
}

func Verify(key, value string, now time.Time) bool {
	match := cookiePattern.FindStringSubmatch(value)
	if match == nil {
		return false
	}
	exp, _ := strconv.ParseInt(match[1], 10, 64)
	return subtle.ConstantTimeCompare([]byte(match[3]), []byte(mac(key, match[1]+"."+match[2]))) == 1 && exp > now.Unix()
}

func Authorized(r *http.Request, key string) bool {
	cookie, err := r.Cookie("agy_mobile")
	return err == nil && Verify(key, cookie.Value, time.Now())
}

func CSRF(r *http.Request) bool {
	values := r.Header.Values("X-AGY-Client")
	return len(values) == 1 && values[0] == "1"
}
