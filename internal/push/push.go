// Package push persists browser subscriptions and delivers encrypted Web Push.
package push

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/agjycxysow/antigravity-mobile/internal/config"
	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

var ErrSubscription = errors.New("invalid_subscription")
var ErrCapacity = errors.New("subscription_limit")

const subscriptionLimit = 64

type Subscription struct {
	Endpoint string `json:"endpoint"`
	Keys     struct {
		PublicKey string `json:"p256dh"`
		Auth      string `json:"auth"`
	} `json:"keys"`
}

type persisted struct {
	PublicKey     string         `json:"publicKey"`
	PrivateKey    string         `json:"privateKey"`
	Subscriptions []Subscription `json:"subscriptions"`
}

type Notification struct {
	Title     string `json:"title"`
	Body      string `json:"body,omitempty"`
	SessionID string `json:"sessionId,omitempty"`
}

type Options struct {
	// AllowLoopbackForTest permits a local TLS test receiver.
	AllowLoopbackForTest bool
}

type delivery struct {
	Subscription
	payload []byte
}

type Sender struct {
	file          string
	key           *ecdsa.PrivateKey
	public        string
	data          persisted
	mu            sync.Mutex
	ctx           context.Context
	cancel        context.CancelFunc
	wg            sync.WaitGroup
	queue         chan delivery
	client        *http.Client
	allowLoopback bool
}

func New(ctx context.Context, dir string, options Options) (*Sender, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	file, err := store.Child(dir, "push.json")
	if err != nil {
		return nil, err
	}
	data, key, err := load(file)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	s := &Sender{file: file, key: key, public: data.PublicKey, data: data, ctx: ctx, cancel: cancel,
		queue: make(chan delivery, 4*subscriptionLimit), allowLoopback: options.AllowLoopbackForTest}
	s.client = &http.Client{Timeout: 8 * time.Second, Transport: &http.Transport{
		DialContext: s.dial, TLSHandshakeTimeout: 4 * time.Second, IdleConnTimeout: 30 * time.Second,
		MaxIdleConns: 16, ForceAttemptHTTP2: true,
	}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for range 4 {
		s.wg.Add(1)
		go func() { defer s.wg.Done(); s.worker() }()
	}
	return s, nil
}

func load(file string) (persisted, *ecdsa.PrivateKey, error) {
	var data persisted
	err := store.ReadJSON(file, &data)
	if os.IsNotExist(err) {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return data, nil, err
		}
		raw, err := x509.MarshalPKCS8PrivateKey(key)
		if err != nil {
			return data, nil, err
		}
		pub, err := key.ECDH()
		if err != nil {
			return data, nil, err
		}
		data = persisted{base64url.EncodeToString(pub.PublicKey().Bytes()), base64url.EncodeToString(raw), []Subscription{}}
		b, err := json.Marshal(data)
		if err != nil {
			return data, nil, err
		}
		if err := store.Write(file, b, 0600, true); err != nil && !os.IsExist(err) {
			return data, nil, err
		}
		if err := store.ReadJSON(file, &data); err != nil {
			return data, nil, err
		}
	} else if err != nil {
		return data, nil, err
	}
	raw, err := base64url.DecodeString(data.PrivateKey)
	if err != nil {
		return data, nil, errors.New("Invalid VAPID private key")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(raw)
	if err != nil {
		return data, nil, errors.New("Invalid VAPID private key")
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || key.Curve != elliptic.P256() {
		return data, nil, errors.New("Invalid VAPID private key")
	}
	converted, err := key.ECDH()
	if err != nil || data.PublicKey != base64url.EncodeToString(converted.PublicKey().Bytes()) {
		return data, nil, errors.New("Invalid VAPID public key")
	}
	return data, key, os.Chmod(file, 0600)
}

func (s *Sender) PublicKey() string { return s.public }

var nonPublic = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("64:ff9b::/96"), netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
}

func (s *Sender) allowedIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if s.allowLoopback && ip.IsLoopback() {
		return true
	}
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, prefix := range nonPublic {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

func (s *Sender) resolve(ctx context.Context, host string) ([]netip.Addr, error) {
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return nil, ErrSubscription
	}
	for _, ip := range ips {
		if !s.allowedIP(ip) {
			return nil, ErrSubscription
		}
	}
	return ips, nil
}

func (s *Sender) dial(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	ips, err := s.resolve(ctx, host)
	if err != nil {
		return nil, err
	}
	dialer := net.Dialer{Timeout: 3 * time.Second}
	for _, ip := range ips {
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
	}
	return nil, errors.New("Push endpoint is unreachable")
}

func endpoint(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || len(raw) > 4096 || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" ||
		strings.ContainsAny(raw, "\\\r\n\t ") || strings.Contains(u.Hostname(), "%") {
		return nil, ErrSubscription
	}
	if port := u.Port(); port != "" {
		n, err := config.ParsePort(port)
		if err != nil || n == 0 {
			return nil, ErrSubscription
		}
	}
	return u, nil
}

func (sub Subscription) keys() ([]byte, []byte, error) {
	pub, err := base64url.DecodeString(sub.Keys.PublicKey)
	if err != nil {
		return nil, nil, ErrSubscription
	}
	if _, err := ecdh.P256().NewPublicKey(pub); err != nil {
		return nil, nil, ErrSubscription
	}
	auth, err := base64url.DecodeString(sub.Keys.Auth)
	if err != nil || len(auth) != 16 {
		return nil, nil, ErrSubscription
	}
	return pub, auth, nil
}

func (s *Sender) Subscribe(ctx context.Context, sub Subscription) error {
	u, err := endpoint(sub.Endpoint)
	if err != nil {
		return err
	}
	if _, _, err := sub.keys(); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if _, err := s.resolve(ctx, u.Hostname()); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	subs := slices.Clone(s.data.Subscriptions)
	for i, current := range subs {
		if current.Endpoint == sub.Endpoint {
			subs[i] = sub
			return s.save(subs)
		}
	}
	if len(subs) >= subscriptionLimit {
		return ErrCapacity
	}
	return s.save(append(subs, sub))
}

func (s *Sender) Unsubscribe(raw string) error {
	if _, err := endpoint(raw); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.save(slices.DeleteFunc(slices.Clone(s.data.Subscriptions), func(sub Subscription) bool {
		return sub.Endpoint == raw
	}))
}

func (s *Sender) save(subs []Subscription) error {
	data := s.data
	data.Subscriptions = subs
	if err := store.WriteJSON(s.file, data); err != nil {
		return err
	}
	s.data = data
	return nil
}

func (s *Sender) Notify(notification Notification) int {
	return s.notify(notification, "")
}

func (s *Sender) Test(raw string) (int, error) {
	if raw != "" {
		if _, err := endpoint(raw); err != nil {
			return 0, err
		}
	}
	return s.notify(Notification{Title: "Antigravity Mobile", Body: "Test notification"}, raw), nil
}

func (s *Sender) notify(notification Notification, endpoint string) int {
	payload, err := json.Marshal(notification)
	if err != nil {
		return 0
	}
	s.mu.Lock()
	subs := s.data.Subscriptions
	s.mu.Unlock()
	count := 0
	for _, sub := range subs {
		if endpoint != "" && sub.Endpoint != endpoint {
			continue
		}
		select {
		case s.queue <- delivery{sub, payload}:
			count++
		default:
			return count
		}
	}
	return count
}

func (s *Sender) worker() {
	for s.ctx.Err() == nil {
		select {
		case <-s.ctx.Done():
			return
		case item := <-s.queue:
			if s.send(item) {
				s.mu.Lock()
				subs := slices.DeleteFunc(slices.Clone(s.data.Subscriptions), func(sub Subscription) bool { return sub == item.Subscription })
				_ = s.save(subs)
				s.mu.Unlock()
			}
		}
	}
}

func (s *Sender) send(item delivery) bool {
	u, err := endpoint(item.Endpoint)
	if err != nil {
		return false
	}
	pub, auth, err := item.keys()
	if err != nil {
		return false
	}
	body, err := encrypt(pub, auth, item.payload)
	if err != nil {
		return false
	}
	aud, err := config.NormalizePublicURL("https://" + u.Host)
	if err != nil {
		return false
	}
	jwt, err := sign(s.key, aud, time.Now())
	if err != nil {
		return false
	}
	req, err := http.NewRequestWithContext(s.ctx, http.MethodPost, u.String(), bytes.NewReader(body))
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", "vapid t="+jwt+", k="+s.public)
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("TTL", "300")
	res, err := s.client.Do(req)
	if err != nil {
		return false
	}
	res.Body.Close()
	return res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusGone
}

func (s *Sender) Close() { s.cancel(); s.wg.Wait(); s.client.CloseIdleConnections() }
