// Package server serves the embedded PWA and its authenticated ACP gateway.
package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	agymobile "github.com/agjycxysow/antigravity-mobile"
	"github.com/agjycxysow/antigravity-mobile/internal/acp"
	"github.com/agjycxysow/antigravity-mobile/internal/auth"
	"github.com/agjycxysow/antigravity-mobile/internal/config"
	"github.com/agjycxysow/antigravity-mobile/internal/overview"
	"github.com/agjycxysow/antigravity-mobile/internal/push"
	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

type object = acp.Object

type Options struct {
	Command    acp.Command
	RPCTimeout time.Duration
	Heartbeat  time.Duration
}

type Gateway struct {
	cfg         config.Config
	key         string
	push        *push.Sender
	pool        *acp.Pool
	assets      map[string]asset
	ctx         context.Context
	cancel      context.CancelFunc
	wg          sync.WaitGroup
	mu          sync.Mutex
	rows        map[string]acp.Session
	newRows     map[string]acp.Session
	newOrder    []string
	states      map[string]*session
	loading     map[string]*load
	sides       map[string]*session
	sideOwners  map[string]string
	sideIDs     map[string]bool
	reserved    map[string]bool
	permissions map[string]permission
	refreshing  bool
	listMu      sync.Mutex
	epoch       string
	sequence    int64
	replay      []frame
	replayBytes int
	subscribers map[*subscriber]struct{}
	watched     string
	unwatch     context.CancelFunc
	tsnetURL    string
	pushTestAt  time.Time
	heartbeat   time.Duration
}

type session struct {
	Row                         acp.Session `json:"-"`
	Messages                    []object    `json:"messages"`
	SideID                      string      `json:"sideSessionId,omitempty"`
	Source                      string      `json:"source,omitempty"`
	Seeded                      bool        `json:"seeded"`
	info                        object
	stamp, ownStamp, observed   time.Time
	desktopEntries              []object
	desktopBusy, running, stale bool
	sent                        chan struct{}
}

type load struct {
	done  chan struct{}
	state *session
	err   error
}

type permission struct {
	client *acp.Client
	id     json.RawMessage
	card   object
}

type apiError struct {
	status  int
	message string
}

func (e apiError) Error() string            { return e.message }
func fail(status int, message string) error { return apiError{status, message} }

type asset struct {
	data, gzip []byte
	mime, etag string
}

func readAssets() (map[string]asset, error) {
	content := []struct {
		fs    fs.FS
		dir   string
		shell bool
	}{{agymobile.WebFS, "web", true}, {agymobile.FallbackFS, "fallback-userscript", false}}
	types := map[string]string{".html": "text/html", ".js": "text/javascript", ".css": "text/css",
		".json": "application/manifest+json", ".svg": "image/svg+xml"}
	result := make(map[string]asset)
	for _, bundle := range content {
		files := make(map[string][]byte)
		hash := sha256.New()
		err := fs.WalkDir(bundle.fs, bundle.dir, func(name string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			b, err := fs.ReadFile(bundle.fs, name)
			if err != nil {
				return err
			}
			rel := strings.TrimPrefix(name, bundle.dir+"/")
			tag, _ := json.Marshal([]any{rel, len(b)})
			hash.Write(tag)
			hash.Write(b)
			if !bundle.shell {
				rel = name
			}
			files[rel] = b
			return nil
		})
		if err != nil {
			return nil, err
		}
		version := fmt.Sprintf("%x", hash.Sum(nil)[:8])
		for name, b := range files {
			route := "/" + name
			switch name {
			case "index.html":
				route = "/"
			case "sw.js":
				b = bytes.ReplaceAll(b, []byte("__SW_CACHE_VERSION__"), []byte(version))
			}
			mime := types[path.Ext(name)]
			if mime == "" {
				continue
			}
			sum := sha256.Sum256(b)
			result[route] = asset{b, compressed(b), mime, `W/"` + base64.RawURLEncoding.EncodeToString(sum[:]) + `"`}
		}
	}
	return result, nil
}

func New(parent context.Context, cfg config.Config, options Options) (*Gateway, error) {
	assets, err := readAssets()
	if err != nil {
		return nil, err
	}
	key, err := config.LoadOrCreateSecrets(cfg.HomeDir)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	sender, err := push.New(ctx, cfg.HomeDir, push.Options{})
	if err != nil {
		cancel()
		return nil, err
	}
	g := &Gateway{cfg: cfg, key: key, push: sender, assets: assets, ctx: ctx, cancel: cancel,
		rows: make(map[string]acp.Session), newRows: make(map[string]acp.Session), states: make(map[string]*session),
		loading: make(map[string]*load), sides: make(map[string]*session), sideOwners: make(map[string]string),
		sideIDs: make(map[string]bool), reserved: make(map[string]bool), permissions: make(map[string]permission),
		subscribers: make(map[*subscriber]struct{}), epoch: overview.UUID(), heartbeat: options.Heartbeat}
	if g.heartbeat <= 0 {
		g.heartbeat = 12 * time.Second
	}
	g.mu.Lock()
	g.pool = acp.Start(ctx, cfg, options.Command, acp.Events{Update: g.update, Permission: g.permission, Disconnect: g.disconnect}, options.RPCTimeout)
	err = g.restoreSides()
	g.mu.Unlock()
	if err != nil {
		g.Close()
		return nil, err
	}
	g.warm()
	g.wg.Add(1)
	go g.monitor()
	return g, nil
}

func (g *Gateway) SetTSNetURL(value string) { g.mu.Lock(); g.tsnetURL = value; g.mu.Unlock() }

func (g *Gateway) Close() {
	g.cancel()
	g.mu.Lock()
	g.mu.Unlock()
	g.pool.Close()
	g.wg.Wait()
	g.push.Close()
}

func compressed(data []byte) []byte {
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	_, _ = w.Write(data)
	_ = w.Close()
	return buf.Bytes()
}

func acceptsGzip(r *http.Request) bool {
	for _, encoding := range strings.Split(strings.ToLower(r.Header.Get("Accept-Encoding")), ",") {
		name, params, _ := strings.Cut(encoding, ";")
		if strings.TrimSpace(name) != "gzip" {
			continue
		}
		if params == "" {
			return true
		}
		key, value, _ := strings.Cut(params, "=")
		if q, err := strconv.ParseFloat(strings.TrimSpace(value), 64); strings.TrimSpace(key) == "q" && err == nil && q > 0 {
			return true
		}
	}
	return false
}

type request struct {
	w   http.ResponseWriter
	r   *http.Request
	now time.Time
}

func (q request) send(status int, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		status, data = http.StatusBadGateway, []byte(`{"error":"gateway_error"}`)
	}
	q.sendBytes(status, data, "application/json", nil)
}

func (q request) sendBytes(status int, data []byte, mime string, gzip []byte) {
	h := q.w.Header()
	h.Set("Vary", "Accept-Encoding")
	if acceptsGzip(q.r) && (gzip != nil || len(data) >= 1024) {
		if gzip == nil {
			gzip = compressed(data)
		}
		data = gzip
		h.Set("Content-Encoding", "gzip")
	}
	h.Set("Content-Type", mime+"; charset=utf-8")
	h.Set("Content-Length", strconv.Itoa(len(data)))
	h.Set("Server-Timing", fmt.Sprintf("gateway;dur=%.1f", float64(time.Since(q.now))/float64(time.Millisecond)))
	q.w.WriteHeader(status)
	_, _ = q.w.Write(data)
}

func (q request) body(attachment bool) (object, error) {
	limit, tooLarge := int64(256*1024), "body_too_large"
	if attachment {
		limit, tooLarge = 6*1024*1024, "attachment_too_large"
	}
	data, err := io.ReadAll(http.MaxBytesReader(q.w, q.r.Body, limit))
	if err != nil {
		var max *http.MaxBytesError
		if errors.As(err, &max) {
			return nil, fail(413, tooLarge)
		}
		return nil, err
	}
	if len(data) == 0 {
		return object{}, nil
	}
	var value object
	if json.Unmarshal(data, &value) != nil || value == nil {
		return nil, fail(400, "invalid_json")
	}
	return value, nil
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
	q := request{w, r, time.Now()}
	if err := g.route(q); err != nil {
		if r.Context().Err() != nil {
			return
		}
		var typed apiError
		switch {
		case errors.As(err, &typed):
		case errors.Is(err, store.ErrPath), errors.Is(err, overview.ErrImage), errors.Is(err, push.ErrSubscription):
			typed = apiError{400, err.Error()}
		case errors.Is(err, overview.ErrTooLarge), errors.Is(err, overview.ErrAttachmentTooLarge):
			typed = apiError{413, err.Error()}
		case errors.Is(err, push.ErrCapacity):
			typed = apiError{409, err.Error()}
		case errors.Is(err, os.ErrNotExist):
			typed = apiError{404, "not_found"}
		default:
			typed = apiError{502, "gateway_error"}
		}
		body := object{"error": typed.message}
		if typed.message == "desktop_busy" {
			body["desktopBusy"] = true
		}
		q.send(typed.status, body)
	}
}

func (g *Gateway) route(q request) error {
	r, w := q.r, q.w
	route := r.URL.EscapedPath()
	get, post := r.Method == http.MethodGet, r.Method == http.MethodPost
	if get && route == "/api/health" {
		g.mu.Lock()
		data := object{"ready": g.pool.Primary.Ready(), "restarts": g.pool.Primary.Restarts(), "warmSessions": len(g.states),
			"runtime": "go", "version": agymobile.Version, "tsnetUrl": g.tsnetURL}
		g.mu.Unlock()
		q.send(200, data)
		return nil
	}
	if get && route == "/pair" {
		ok, err := auth.ConsumePairingToken(g.cfg.HomeDir, r.URL.Query().Get("code"))
		if err != nil {
			return err
		}
		if !ok {
			return fail(403, "invalid_pairing_code")
		}
		cookie, err := auth.Cookie(g.key, r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https", time.Now())
		if err != nil {
			return err
		}
		http.SetCookie(w, cookie)
		w.Header().Set("Location", "/")
		w.WriteHeader(http.StatusFound)
		return nil
	}
	// Escaped route segments stay opaque until their individual handlers decode them.
	if strings.HasPrefix(r.URL.Path, "/api/") {
		if !auth.Authorized(r, g.key) {
			return fail(401, "pairing_required")
		}
		if post && !auth.CSRF(r) {
			return fail(403, "csrf_header_required")
		}
	}
	if a, ok := g.assets[route]; get && ok {
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("ETag", a.etag)
		w.Header().Set("Vary", "Accept-Encoding")
		for _, tag := range strings.Split(r.Header.Get("If-None-Match"), ",") {
			tag = strings.TrimSpace(tag)
			if tag == "*" || strings.TrimPrefix(tag, "W/") == a.etag[2:] {
				w.WriteHeader(304)
				return nil
			}
		}
		q.sendBytes(200, a.data, a.mime, a.gzip)
		return nil
	}
	switch route {
	case "/api/events":
		if get {
			return g.events(q)
		}
	case "/api/sessions":
		if get {
			sessions, err := g.list(r.Context(), r.URL.Query().Has("refresh"))
			if err != nil {
				return err
			}
			q.send(200, object{"sessions": sessions})
			return nil
		}
		if post {
			return g.create(q)
		}
	case "/api/bootstrap":
		if get {
			return g.bootstrap(q)
		}
	case "/api/push/vapid-key":
		if get {
			q.send(200, object{"publicKey": g.push.PublicKey()})
			return nil
		}
	case "/api/push/subscribe", "/api/push/unsubscribe", "/api/push/test":
		if post {
			return g.pushAction(q, route)
		}
	}
	if id, ok := strings.CutPrefix(route, "/api/permission/"); post && ok && store.IsValidID(id) {
		return g.decide(q, id)
	}
	if rest, ok := strings.CutPrefix(route, "/api/session/"); ok {
		id, action, ok := strings.Cut(rest, "/")
		if ok && action != "" {
			return g.sessionAction(q, id, action)
		}
	}
	return fail(404, "unknown_route")
}

func (g *Gateway) sessionAction(q request, id, action string) error {
	r := q.r
	row, err := g.row(r.Context(), id)
	if err != nil {
		return err
	}
	files := g.files(row)
	if r.Method == http.MethodGet {
		switch {
		case action == "overview":
			data, err := files.Overview(r.Context(), row.CWD)
			if err != nil {
				return err
			}
			q.send(200, data)
		case action == "messages" || strings.HasPrefix(action, "tool/"):
			return g.history(q, row, action)
		case strings.HasPrefix(action, "artifact/") || strings.HasPrefix(action, "upload/"):
			prefix, escaped, _ := strings.Cut(action, "/")
			name, err := url.PathUnescape(escaped)
			if err != nil {
				return fail(400, "invalid_path")
			}
			if prefix == "artifact" && strings.HasSuffix(name, ".md") {
				b, err := files.Artifact(name)
				if err != nil {
					return err
				}
				q.send(200, object{"name": name, "text": string(b)})
				return nil
			}
			data, mime, err := files.Image(name, prefix == "upload")
			if err != nil {
				return err
			}
			h := q.w.Header()
			if prefix == "upload" {
				h.Set("Cache-Control", "private, max-age=3600")
			}
			if mime == "image/svg+xml" {
				h.Set("Content-Security-Policy", "sandbox")
			}
			h.Set("Content-Type", mime)
			h.Set("Content-Length", strconv.Itoa(len(data)))
			q.w.WriteHeader(200)
			_, _ = q.w.Write(data)
		default:
			return fail(404, "unknown_route")
		}
		return nil
	}
	if r.Method != http.MethodPost {
		return fail(404, "unknown_route")
	}
	body, err := q.body(action == "attachment")
	if err != nil {
		return err
	}
	if action == "attachment" {
		image, err := files.Save(str(body["name"]), str(body["mimeType"]), str(body["dataBase64"]))
		if err != nil {
			return err
		}
		q.send(201, image)
		return nil
	}
	data, err := g.change(r.Context(), row, action, body)
	if err != nil {
		return err
	}
	q.send(200, data)
	return nil
}

func (g *Gateway) pushAction(q request, route string) error {
	data, err := q.body(false)
	if err != nil {
		return err
	}
	switch route {
	case "/api/push/subscribe":
		raw, err := json.Marshal(data)
		if err != nil {
			return err
		}
		var sub push.Subscription
		if json.Unmarshal(raw, &sub) != nil {
			return push.ErrSubscription
		}
		if err := g.push.Subscribe(q.r.Context(), sub); err != nil {
			return err
		}
	case "/api/push/unsubscribe":
		if err := g.push.Unsubscribe(str(data["endpoint"])); err != nil {
			return err
		}
	case "/api/push/test":
		g.mu.Lock()
		if time.Since(g.pushTestAt) < time.Second {
			g.mu.Unlock()
			return fail(429, "push_test_rate_limited")
		}
		g.pushTestAt = time.Now()
		g.mu.Unlock()
		n, err := g.push.Test(str(data["endpoint"]))
		if err != nil {
			return err
		}
		q.send(202, object{"queued": n})
		return nil
	}
	q.send(200, object{})
	return nil
}
