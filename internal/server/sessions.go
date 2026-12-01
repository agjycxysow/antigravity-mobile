package server

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/agjycxysow/antigravity-mobile/internal/acp"
	"github.com/agjycxysow/antigravity-mobile/internal/config"
	"github.com/agjycxysow/antigravity-mobile/internal/overview"
	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

func str(v any) string { s, _ := v.(string); return s }

func merge(a, b object) object {
	out := make(object, len(a)+len(b))
	maps.Copy(out, a)
	maps.Copy(out, b)
	return out
}

func firstValue(a, b any) any {
	if a != nil {
		return a
	}
	return b
}

func (g *Gateway) files(row acp.Session) overview.Session {
	return overview.Session{Brain: g.cfg.Brain(row.Source), ID: row.ID}
}

func (g *Gateway) remember(rows []acp.Session, fromACP bool) []acp.Session {
	g.mu.Lock()
	defer g.mu.Unlock()
	pending := g.newOrder[:0]
	result := make([]acp.Session, 0, len(rows)+len(g.newOrder))
	if fromACP {
		for _, row := range rows {
			delete(g.newRows, row.ID)
		}
	}
	for _, id := range g.newOrder {
		if row, ok := g.newRows[id]; ok {
			pending = append(pending, id)
			result = append(result, row)
		}
	}
	g.newOrder = pending
	for _, row := range rows {
		g.rows[row.ID] = row
		if !g.sideIDs[row.ID] {
			result = append(result, row)
		}
	}
	return result
}

// warm refreshes the disk list and loads the first conversation in the background.
func (g *Gateway) warm() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.refreshing || g.ctx.Err() != nil {
		return
	}
	g.refreshing = true
	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		defer func() { g.mu.Lock(); g.refreshing = false; g.mu.Unlock() }()
		rows, err := g.list(g.ctx, true)
		if err == nil && len(rows) > 0 {
			_, _ = g.hydrate(g.ctx, rows[0], false)
		}
	}()
}

func (g *Gateway) list(ctx context.Context, fresh bool) ([]acp.Session, error) {
	file, err := store.Child(g.cfg.HomeDir, "sessions-cache.json")
	if err != nil {
		return nil, err
	}
	var saved []acp.Session
	if !fresh && !g.pool.Primary.HasCache() &&
		store.ReadJSON(file, &saved) == nil && saved != nil && slicesValid(saved, g.pool.Clients) {
		g.warm()
		return g.remember(saved, false), nil
	}
	rows, err := g.pool.List(ctx, fresh)
	if err != nil {
		return nil, err
	}
	g.listMu.Lock()
	defer g.listMu.Unlock()
	rows = g.remember(rows, true)
	if err := store.ReadJSON(file, &saved); err != nil || saved == nil || !slices.Equal(saved, rows) {
		if err := store.WriteJSON(file, rows); err != nil {
			return nil, err
		}
	}
	return rows, nil
}

func slicesValid(rows []acp.Session, clients map[string]*acp.Client) bool {
	for _, row := range rows {
		if !store.IsValidID(row.ID) || clients[row.Source] == nil || !filepath.IsAbs(row.CWD) {
			return false
		}
	}
	return true
}

func (g *Gateway) row(ctx context.Context, id string) (acp.Session, error) {
	g.mu.Lock()
	side, row := g.sideIDs[id], g.rows[id]
	g.mu.Unlock()
	if !store.IsValidID(id) || side {
		return row, fail(400, "invalid_session")
	}
	if row.ID == "" {
		if _, err := g.list(ctx, true); err != nil {
			return row, err
		}
		g.mu.Lock()
		side, row = g.sideIDs[id], g.rows[id]
		g.mu.Unlock()
	}
	if side {
		return row, fail(400, "invalid_session")
	}
	if row.ID == "" {
		return row, fail(404, "unknown_session")
	}
	return row, nil
}

func (g *Gateway) hydrate(ctx context.Context, row acp.Session, mutation bool) (*session, error) {
	files := g.files(row)
	stamp, err := files.Stamp()
	if err != nil {
		return nil, err
	}
	g.mu.Lock()
	previous := g.states[row.ID]
	l := g.loading[row.ID]
	if l == nil && previous != nil && (previous.running || !mutation && g.reserved[row.ID] ||
		!previous.stale && previous.stamp.Equal(stamp)) {
		g.mu.Unlock()
		return previous, nil
	}
	if l == nil && g.ctx.Err() == nil {
		l = &load{done: make(chan struct{})}
		g.loading[row.ID] = l
		g.wg.Add(1)
		go g.load(row, stamp, l)
	}
	g.mu.Unlock()
	if l == nil {
		return nil, g.ctx.Err()
	}
	select {
	case <-l.done:
		return l.state, l.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (g *Gateway) load(row acp.Session, stamp time.Time, l *load) {
	defer g.wg.Done()
	files := g.files(row)
	info, updates, err := g.pool.Clients[row.Source].Load(g.ctx, row.ID, row.CWD)
	state := &session{Row: row, Source: row.Source, info: info, stamp: stamp, Messages: []object{}, desktopEntries: []object{}}
	if err == nil {
		for _, update := range updates {
			content, _ := update["content"].(object)
			if update["sessionUpdate"] == "user_message_chunk" && content["type"] == "resource_link" {
				if n := len(state.Messages); n > 0 && state.Messages[n-1]["kind"] == "user" {
					if image, ok := files.ReplayAttachment(content); ok {
						user := state.Messages[n-1]
						images, _ := user["attachments"].([]overview.Attachment)
						user["attachments"] = append(images, image)
					}
				}
				continue
			}
			state.record(update)
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if err == nil {
		if previous := g.states[row.ID]; previous != nil {
			state.ownStamp = previous.ownStamp
			state.desktopEntries = previous.desktopEntries
			state.desktopBusy = previous.desktopBusy
			state.observed = previous.observed
		}
		g.states[row.ID] = state
	}
	delete(g.loading, row.ID)
	l.state, l.err = state, err
	close(l.done)
}

func (s *session) record(update object) object {
	if kind := map[string]string{"user_message_chunk": "user", "agent_thought_chunk": "thought", "agent_message_chunk": "assistant"}[str(update["sessionUpdate"])]; kind != "" {
		content, _ := update["content"].(object)
		text, ok := content["text"].(string)
		if !ok {
			return nil
		}
		index := len(s.Messages) - 1
		if index >= 0 && s.Messages[index]["kind"] == kind {
			s.Messages[index] = object{"kind": kind, "text": str(s.Messages[index]["text"]) + text,
				"attachments": s.Messages[index]["attachments"]}
			if s.Messages[index]["attachments"] == nil {
				delete(s.Messages[index], "attachments")
			}
			return object{"index": index, "append": text}
		}
		if strings.TrimSpace(text) == "" {
			return nil
		}
		s.Messages = append(s.Messages, object{"kind": kind, "text": text})
	} else {
		switch str(update["sessionUpdate"]) {
		case "tool_call", "tool_call_update":
			id := str(update["toolCallId"])
			if id == "" {
				return nil
			}
			index := s.tool(id)
			var previous object
			if index >= 0 {
				previous = s.Messages[index]
			}
			msg := merge(previous, update)
			msg["kind"] = "tool"
			if toolKind := firstValue(update["kind"], previous["toolKind"]); toolKind != nil {
				msg["toolKind"] = toolKind
			}
			if index >= 0 {
				s.Messages[index] = msg
				return object{"index": index, "message": msg}
			}
			s.Messages = append(s.Messages, msg)
		default:
			return nil
		}
	}
	index := len(s.Messages) - 1
	return object{"index": index, "message": s.Messages[index]}
}

func (s *session) tool(id string) int {
	for i := len(s.Messages) - 1; i >= 0; i-- {
		msg := s.Messages[i]
		if msg["kind"] == "tool" && msg["toolCallId"] == id {
			return i
		}
	}
	return -1
}

func jsSlice(s string, count int, tail bool) string {
	runes := utf16.Encode([]rune(s))
	if len(runes) <= count {
		return s
	}
	if tail {
		return string(utf16.Decode(runes[len(runes)-count:]))
	}
	return string(utf16.Decode(runes[:count]))
}

func summary(msg object, index int) object {
	result := merge(msg, object{"index": index})
	if args := firstValue(msg["rawInput"], msg["args"]); msg["kind"] == "tool" && args != nil {
		var buf bytes.Buffer
		encoder := json.NewEncoder(&buf)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(args); err != nil {
			panic(err)
		}
		text := strings.TrimSuffix(buf.String(), "\n")
		if len(text) > 512 {
			delete(result, "rawInput")
			delete(result, "args")
			result["argsTruncated"], result["argsBytes"], result["argsPreview"] = true, len(text), jsSlice(text, 160, false)
		}
	}
	return result
}

func integer(raw string, fallback, minValue, maxValue int) int {
	num, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	if err != nil || math.IsNaN(num) || math.IsInf(num, 0) {
		return fallback
	}
	return int(math.Max(float64(minValue), math.Min(float64(maxValue), num)))
}

func page(messages []object, limit, before int) object {
	oldest := max(0, before-limit)
	result := make([]object, 0, before-oldest)
	for i := oldest; i < before; i++ {
		result = append(result, summary(messages[i], i))
	}
	return object{"messages": result, "oldestIndex": oldest, "totalMessages": len(messages), "hasMore": oldest > 0}
}

func (g *Gateway) bootstrap(q request) error {
	query := q.r.URL.Query()
	rows, err := g.list(q.r.Context(), query.Has("refresh"))
	if err != nil {
		return err
	}
	id := query.Get("session")
	if id == "" && len(rows) > 0 {
		id = rows[0].ID
	}
	limit := integer(query.Get("limit"), 30, 1, 500)
	var state *session
	if id != "" {
		row, err := g.row(q.r.Context(), id)
		if err != nil {
			return err
		}
		state, err = g.hydrate(q.r.Context(), row, false)
		if err != nil {
			return err
		}
	}
	g.mu.Lock()
	var main, side []object
	payload := object{"active": nil}
	cardList := []object{}
	sideRunning := false
	if state != nil {
		state = g.states[id]
		if g.ctx.Err() == nil {
			g.watch(state.Row)
		}
		if err := g.observe(state); err != nil {
			g.mu.Unlock()
			return err
		}
		main = state.Messages
		payload = object{"active": g.rows[id], "info": state.info, "running": state.running,
			"desktopBusy": state.desktopBusy, "desktopEntries": state.desktopEntries}
		for _, p := range g.permissions {
			if p.card["sessionId"] == id {
				cardList = append(cardList, p.card)
			}
		}
		if s := g.sides[id]; s != nil {
			side, sideRunning = s.Messages, s.running
		}
	}
	payload = merge(payload, page(main, limit, len(main)))
	payload["btw"] = merge(page(side, limit, len(side)), object{"running": sideRunning})
	payload["sessions"], payload["cursor"] = rows, g.cursor()
	g.mu.Unlock()
	payload["permissions"], payload["fallbackUrl"] = cardList, config.ReadFallbackRemoteURL(g.cfg, id)
	payload["pushEnabled"], payload["vapidPublicKey"] = true, g.push.PublicKey()
	q.send(200, payload)
	return nil
}

func (g *Gateway) create(q request) error {
	body, err := q.body(false)
	if err != nil {
		return err
	}
	cwd, err := os.Getwd()
	if err != nil {
		return err
	}
	if value, ok := body["cwd"]; ok {
		cwd = str(value)
		if strings.TrimSpace(cwd) == "" {
			return fail(400, "missing_value")
		}
	}
	if !filepath.IsAbs(cwd) {
		return fail(400, "invalid_directory")
	}
	info, err := os.Stat(cwd)
	if err != nil || !info.IsDir() {
		return fail(400, "invalid_directory")
	}
	client := g.pool.Primary
	data, err := client.Call(q.r.Context(), "session/new", acp.SessionParams("", cwd))
	if err != nil {
		return err
	}
	id := str(data["sessionId"])
	if !store.IsValidID(id) {
		return fail(502, "gateway_error")
	}
	row := acp.Session{ID: id, Title: "New Session", UpdatedAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), CWD: cwd, Source: client.Source}
	stamp, err := g.files(row).Stamp()
	if err != nil {
		return err
	}
	g.mu.Lock()
	g.newRows[id], g.rows[id] = row, row
	g.newOrder = append(g.newOrder, id)
	g.states[id] = &session{Row: row, Source: row.Source, info: data, stamp: stamp, ownStamp: stamp, Messages: []object{}, desktopEntries: []object{}}
	g.mu.Unlock()
	q.send(201, row)
	return nil
}

func (g *Gateway) history(q request, row acp.Session, action string) error {
	query := q.r.URL.Query()
	scope := "main"
	if query.Has("scope") {
		scope = query.Get("scope")
	}
	if scope != "main" && scope != "btw" {
		return fail(400, "invalid_scope")
	}
	if scope == "main" {
		if _, err := g.hydrate(q.r.Context(), row, false); err != nil {
			return err
		}
	}
	g.mu.Lock()
	state := g.states[row.ID]
	if scope == "btw" {
		state = g.sides[row.ID]
	}
	if state == nil {
		state = &session{}
	}
	if action == "messages" {
		before := integer(query.Get("before"), len(state.Messages), 0, len(state.Messages))
		result := page(state.Messages, integer(query.Get("limit"), 30, 1, 200), before)
		g.mu.Unlock()
		q.send(200, result)
		return nil
	}
	id, err := url.PathUnescape(strings.TrimPrefix(action, "tool/"))
	if err != nil {
		g.mu.Unlock()
		return fail(400, "invalid_path")
	}
	index := state.tool(id)
	if index < 0 {
		g.mu.Unlock()
		return fail(404, "unknown_tool")
	}
	tool := state.Messages[index]
	result := object{"toolCallId": id, "title": tool["title"], "name": tool["name"], "status": tool["status"],
		"args": firstValue(tool["rawInput"], tool["args"])}
	g.mu.Unlock()
	q.send(200, result)
	return nil
}
