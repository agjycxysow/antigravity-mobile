package server

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/agjycxysow/antigravity-mobile/internal/auth"
	"github.com/agjycxysow/antigravity-mobile/internal/config"
)

type fixture struct {
	t                   *testing.T
	g                   *Gateway
	http                *httptest.Server
	client              *http.Client
	cookie              *http.Cookie
	home, repo, session string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	gemini := filepath.Join(root, ".gemini")
	c := config.Config{HomeDir: filepath.Join(root, "state"), Gemini: gemini, Source: "antigravity"}
	session := filepath.Join(c.Brain("antigravity"), "main")
	for _, dir := range []string{repo, session, c.Brain("antigravity-cli")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	sessions := []object{
		{"sessionId": "main", "cwd": repo, "title": "Main", "updatedAt": "2026-11-21"},
		{"sessionId": "second", "cwd": repo, "title": "Second", "updatedAt": "2026-11-19"},
	}
	data, err := json.Marshal(sessions)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "antigravity-sessions.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	mock, err := filepath.Abs("../../tests/mock-acp.mjs")
	if err != nil {
		t.Fatal(err)
	}
	command := func(ctx context.Context, source string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, "node", mock, root, source)
		cmd.Env = append(os.Environ(), "AGY_MOBILE_MOCK_HISTORY=505", "AGY_MOBILE_MOCK_LIST_PAGE_SIZE=1")
		return cmd
	}
	g, err := New(context.Background(), c, Options{Command: command, Heartbeat: 100 * time.Millisecond, RPCTimeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(g.Close)
	s := httptest.NewTLSServer(g)
	t.Cleanup(s.Close)
	httpClient := s.Client()
	httpClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &fixture{t: t, g: g, http: s, client: httpClient, home: root, repo: repo, session: session}
}

func (f *fixture) req(method, route string, value any, headers map[string]string, authn, csrf bool) *http.Response {
	f.t.Helper()
	var body io.Reader
	if value != nil {
		data, err := json.Marshal(value)
		if err != nil {
			f.t.Fatal(err)
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, f.http.URL+route, body)
	if err != nil {
		f.t.Fatal(err)
	}
	if authn {
		req.AddCookie(f.cookie)
	}
	if csrf {
		req.Header.Set("X-AGY-Client", "1")
	}
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	response, err := f.client.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	return response
}

func (f *fixture) expect(res *http.Response, code int) []byte {
	f.t.Helper()
	defer res.Body.Close()
	var reader io.Reader = res.Body
	if res.Header.Get("Content-Encoding") == "gzip" {
		gz, err := gzip.NewReader(reader)
		if err != nil {
			f.t.Fatal(err)
		}
		defer gz.Close()
		reader = gz
	}
	b, err := io.ReadAll(reader)
	if err != nil {
		f.t.Fatal(err)
	}
	if res.StatusCode != code {
		f.t.Fatalf("%s %s: got %d, want %d (%s)", res.Request.Method, res.Request.URL.Path, res.StatusCode, code, b)
	}
	return b
}

func (f *fixture) json(method, route string, data any, status int) object {
	f.t.Helper()
	res := f.req(method, route, data, nil, true, true)
	return parseObject(f.t, f.expect(res, status))
}

func parseObject(t *testing.T, b []byte) object {
	t.Helper()
	var data object
	if err := json.Unmarshal(b, &data); err != nil {
		t.Fatal(err)
	}
	return data
}

func (f *fixture) pair() {
	f.t.Helper()
	code, err := auth.IssuePairingToken(f.g.cfg.HomeDir)
	if err != nil {
		f.t.Fatal(err)
	}
	response := f.req("GET", "/pair?code="+code, nil, nil, false, false)
	cookies := response.Cookies()
	f.expect(response, 302)
	if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteLaxMode ||
		cookies[0].MaxAge != 2592000 || cookies[0].Path != "/" {
		f.t.Fatal("Missing secure 30-day pairing cookie")
	}
	f.cookie = cookies[0]
	f.expect(f.req("GET", "/pair?code="+code, nil, nil, false, false), 403)
}

type eventStream struct {
	ctx context.Context
	in  <-chan object
}

func (f *fixture) stream(query string, headers map[string]string) eventStream {
	f.t.Helper()
	res := f.req("GET", "/api/events"+query, nil, headers, true, false)
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/event-stream" {
		f.expect(res, 200)
		f.t.Fatal("Missing SSE headers")
	}
	ctx, cancel := context.WithCancel(context.Background())
	out := make(chan object, 64)
	go func() {
		defer close(out)
		scan := bufio.NewScanner(res.Body)
		scan.Buffer(make([]byte, 4096), 2*1024*1024)
		id := ""
		for scan.Scan() {
			line := scan.Text()
			if value, ok := strings.CutPrefix(line, "id: "); ok {
				id = value
			}
			if value, ok := strings.CutPrefix(line, "data: "); ok {
				var msg object
				if json.Unmarshal([]byte(value), &msg) != nil {
					return
				}
				msg["eventId"] = id
				id = ""
				select {
				case out <- msg:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	f.t.Cleanup(func() { cancel(); _ = res.Body.Close() })
	return eventStream{ctx, out}
}

func (s eventStream) next(t *testing.T, kind string, match func(object) bool) object {
	t.Helper()
	timer := time.NewTimer(4 * time.Second)
	defer timer.Stop()
	for {
		select {
		case e, ok := <-s.in:
			if !ok {
				t.Fatal("SSE stream closed")
			}
			if e["type"] == kind && (match == nil || match(e)) {
				return e
			}
		case <-timer.C:
			t.Fatalf("SSE did not deliver %s", kind)
		}
	}
}

const mainAPI = "/api/session/main/"

func TestGatewayProtocol(t *testing.T) {
	f := newFixture(t)
	health := f.req("GET", "/api/health", nil, nil, false, false)
	if got := parseObject(t, f.expect(health, 200)); got["runtime"] != "go" || got["version"] != "0.4.0" || got["tsnetUrl"] != "" {
		t.Fatalf("Health: %v", got)
	}
	f.expect(f.req("GET", "/api/bootstrap", nil, nil, false, false), 401)
	f.expect(f.req("POST", "/api/push/test", nil, nil, false, true), 401)
	f.pair()
	f.expect(f.req("POST", mainAPI+"prompt", object{"text": "hello"}, nil, true, false), 403)
	f.expect(f.req("POST", "/api/push/test", nil, nil, true, false), 403)
	sw := f.req("GET", "/sw.js", nil, map[string]string{"Accept-Encoding": "gzip"}, false, false)
	swData := string(f.expect(sw, 200))
	if strings.Contains(swData, "__SW_CACHE_VERSION__") || !strings.Contains(swData, "notificationclick") || sw.Header.Get("Content-Encoding") != "gzip" {
		t.Fatal("Embedded service worker was not hashed and compressed")
	}
	etag := sw.Header.Get("ETag")
	if !strings.HasPrefix(etag, `W/"`) {
		t.Fatal("Missing weak ETag")
	}
	f.expect(f.req("GET", "/sw.js", nil, map[string]string{"If-None-Match": strings.TrimPrefix(etag, "W/")}, false, false), 304)
	f.expect(f.req("GET", "/fallback-userscript/antigravity-mobile.user.js", nil, nil, false, false), 200)

	got := f.req("GET", "/api/bootstrap?session=main&limit=3", nil, map[string]string{"Accept-Encoding": "gzip"}, true, false)
	snapshot := parseObject(t, f.expect(got, 200))
	if got.Header.Get("Content-Encoding") != "gzip" || got.Header.Get("Vary") != "Accept-Encoding" ||
		snapshot["totalMessages"] != float64(507) || snapshot["oldestIndex"] != float64(504) ||
		snapshot["hasMore"] != true || snapshot["pushEnabled"] != true {
		t.Fatal("Invalid bootstrap compression or pagination")
	}
	messages := snapshot["messages"].([]any)
	tool := messages[2].(object)
	if len(messages) != 3 || tool["argsTruncated"] != true || tool["argsBytes"] != float64(561) || tool["rawInput"] != nil ||
		tool["toolCallId"] != "history/504" {
		t.Fatalf("Invalid tool summary: %v", tool)
	}
	if public := f.json("GET", "/api/push/vapid-key", nil, 200)["publicKey"]; public != snapshot["vapidPublicKey"] {
		t.Fatal("Mismatched VAPID key")
	}
	if queued := f.json("POST", "/api/push/test", object{}, 202)["queued"]; queued != float64(0) {
		t.Fatal("Queued a test for an absent device")
	}
	f.expect(f.req("POST", "/api/push/subscribe", object{"endpoint": "https://127.0.0.1/"}, nil, true, true), 400)

	res := f.req("GET", mainAPI+"messages?before=504&limit=2", nil, map[string]string{"Accept-Encoding": "gzip;q=0, identity"}, true, false)
	earlier := parseObject(t, f.expect(res, 200))
	if res.Header.Get("Content-Encoding") != "" || earlier["oldestIndex"] != float64(502) || len(earlier["messages"].([]any)) != 2 {
		t.Fatal("Incorrect history or gzip negotiation")
	}
	detail := f.json("GET", mainAPI+"tool/history%2F504", nil, 200)
	if detail["args"].(object)["file"] != strings.Repeat("x", 550) {
		t.Fatal("Lazy tool did not return original arguments")
	}
	f.json("GET", mainAPI+"tool/history%2F504?scope=btw", nil, 404)
	list := f.json("GET", "/api/sessions?refresh=1", nil, 200)["sessions"].([]any)
	if len(list) != 3 || list[1].(object)["source"] != "antigravity-cli" || list[2].(object)["sessionId"] != "second" {
		t.Fatalf("ACP pool did not merge paginated sources: %v", list)
	}
	f.json("POST", "/api/sessions", object{"cwd": f.repo}, 201)
	f.json("POST", mainAPI+"mode", object{"modeId": "plan"}, 200)
	f.json("POST", mainAPI+"model", object{"modelId": "model-b"}, 200)
	f.json("POST", mainAPI+"config", object{"configId": "thought_level", "value": "high"}, 200)

	img := []byte{137, 80, 78, 71, 13, 10, 26, 10, 12}
	attachment := f.json("POST", mainAPI+"attachment", object{"name": "Picture.png", "mimeType": "image/png",
		"dataBase64": base64.StdEncoding.EncodeToString(img)}, 201)
	upload := f.req("GET", str(attachment["url"]), nil, nil, true, false)
	if b := f.expect(upload, 200); !bytes.Equal(b, img) || upload.Header.Get("Cache-Control") != "private, max-age=3600" {
		t.Fatal("Incorrect uploaded image or cache policy")
	}
	f.expect(f.req("GET", mainAPI+"artifact/..%2Fsecret.md", nil, nil, true, false), 400)

	events := f.stream("?since="+str(snapshot["cursor"]), nil)
	events.next(t, "ping", nil)
	f.json("POST", mainAPI+"prompt", object{"text": "ask-permission", "attachments": []any{attachment}}, 200)
	p := events.next(t, "permission", nil)
	card := p["card"].(object)
	permissionRoute := "/api/permission/" + str(card["id"])
	f.json("POST", permissionRoute, object{"optionId": "invalid"}, 400)
	f.json("POST", permissionRoute, object{"optionId": "allow"}, 200)
	events.next(t, "permission_done", nil)
	done := events.next(t, "turn_done", nil)
	if done["stopReason"] != "end_turn" {
		t.Fatalf("Turn: %v", done)
	}
	wire, err := os.ReadFile(filepath.Join(f.home, "wire.jsonl"))
	if err != nil || !bytes.Contains(wire, []byte("file://")) || !bytes.Contains(wire, []byte(str(attachment["filename"]))) {
		t.Fatal("ACP did not receive image resource link")
	}
	replay := f.stream("?since=invalid", map[string]string{"Last-Event-ID": str(p["eventId"])})
	replayed := replay.next(t, "turn_done", nil)
	if replayed["eventId"] != done["eventId"] {
		t.Fatal("SSE replay cursor changed")
	}
	f.stream("?since=wrong.0", nil).next(t, "resync", nil)

	f.json("POST", mainAPI+"prompt", object{"text": "hold"}, 200)
	f.json("POST", mainAPI+"prompt", object{"text": "blocked"}, 409)
	f.json("POST", mainAPI+"cancel", nil, 200)
	if last := events.next(t, "turn_done", nil); last["stopReason"] != "cancelled" {
		t.Fatalf("Cancel: %v", last)
	}
	f.json("POST", mainAPI+"btw", object{"text": "side question"}, 200)
	sidePermission := events.next(t, "permission", func(e object) bool { return e["scope"] == "btw" })
	sideCard := sidePermission["card"].(object)
	if sideCard["sessionId"] != "main" {
		t.Fatal("Side approval is not routed to its owner")
	}
	f.json("POST", "/api/permission/"+str(sideCard["id"]), object{"optionId": "allow"}, 200)
	events.next(t, "turn_done", func(e object) bool { return e["scope"] == "btw" })
	side := f.json("GET", mainAPI+"messages?scope=btw", nil, 200)
	if side["messages"].([]any)[0].(object)["text"] != "side question" {
		t.Fatal("Side history missing")
	}
	f.json("POST", mainAPI+"btw", object{"text": "hold"}, 200)
	f.json("POST", mainAPI+"btw/cancel", nil, 200)
	events.next(t, "turn_done", func(e object) bool { return e["scope"] == "btw" && e["stopReason"] == "cancelled" })
	f.json("POST", mainAPI+"btw/reset", nil, 200)
	events.next(t, "btw_reset", nil)
}

func write(t *testing.T, file, data string) {
	t.Helper()
	if err := os.WriteFile(file, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v %s", args, err, b)
	}
}

func TestOverviewAndDesktopWatcher(t *testing.T) {
	f := newFixture(t)
	f.pair()
	git(t, f.repo, "init", "-q")
	write(t, filepath.Join(f.repo, "file a.txt"), "line before\n")
	write(t, filepath.Join(f.repo, "file z.txt"), "old\n")
	git(t, f.repo, "add", ".")
	write(t, filepath.Join(f.repo, "file a.txt"), strings.Repeat("large line\n", 26000))
	write(t, filepath.Join(f.repo, "file z.txt"), "new one\nnew two\n")
	write(t, filepath.Join(f.session, "notes.md"), "# Notes")
	write(t, filepath.Join(f.session, "figure.svg"), `<svg xmlns="http://www.w3.org/2000/svg"/>`)
	logs := filepath.Join(f.session, ".system_generated", "logs")
	transcript := filepath.Join(logs, "transcript.jsonl")
	f.json("GET", "/api/bootstrap?session=main", nil, 200)
	events := f.stream("", nil)
	overview := f.json("GET", mainAPI+"overview", nil, 200)
	if overview["artifacts"].([]any)[0] != "notes.md" || len(overview["mediaArtifacts"].([]any)) != 1 {
		t.Fatal("Artifact list incorrect")
	}
	changes := overview["git"].(object)
	files := changes["files"].([]any)
	big, small := files[0].(object), files[1].(object)
	if changes["available"] != true || changes["truncated"] != true || len(files) != 2 || big["truncated"] != true ||
		len(str(big["patch"])) != 256*1024 || small["path"] != "file z.txt" || small["additions"] != float64(2) ||
		small["deletions"] != float64(1) {
		t.Fatal("Git diff was not bounded per file")
	}
	if note := f.json("GET", mainAPI+"artifact/notes.md", nil, 200); note["text"] != "# Notes" {
		t.Fatal("Markdown body incorrect")
	}
	svg := f.req("GET", mainAPI+"artifact/figure.svg", nil, nil, true, false)
	f.expect(svg, 200)
	if svg.Header.Get("Content-Security-Policy") != "sandbox" {
		t.Fatal("SVG must be sandboxed")
	}

	// The directory did not exist at bootstrap, so the first change is found by polling.
	if err := os.MkdirAll(logs, 0700); err != nil {
		t.Fatal(err)
	}
	write(t, transcript, `{"step_index":1,"role":"user","content":"Desktop question","status":"running"}`+"\n")
	events.next(t, "desktop", func(e object) bool { return e["desktopBusy"] == true })
	f.json("POST", mainAPI+"prompt", object{"text": "should be blocked"}, 409)
	// Wait for the polling edge, then require the next event within half its period.
	// The first edge already registered the fsnotify watch on the new directory.
	start := time.Now()
	file, err := os.OpenFile(transcript, os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = file.WriteString(`{"step_index":2,"role":"assistant","thinking":"Checking","status":"running","tool_calls":[{"name":"invoke_subagent","args":{"name":"Review","prompt":"Review the patch"}}]}` + "\n")
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		t.Fatal(err)
	}
	live := events.next(t, "desktop", nil)
	if elapsed := time.Since(start); elapsed >= 500*time.Millisecond {
		t.Fatalf("Desktop event missed the fsnotify window: %v", elapsed)
	}
	rows := live["entries"].([]any)
	if len(rows) != 3 || rows[1].(object)["kind"] != "thought" || rows[2].(object)["kind"] != "tool" {
		t.Fatal("Desktop entries were not normalized")
	}
	overview = f.json("GET", mainAPI+"overview", nil, 200)
	if previews := overview["subagentPreviews"].([]any); len(previews) != 1 || previews[0].(object)["name"] != "Review" {
		t.Fatal("Desktop subagent preview missing")
	}
}
