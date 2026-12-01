package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/agjycxysow/antigravity-mobile/internal/acp"
	"github.com/agjycxysow/antigravity-mobile/internal/overview"
	"github.com/agjycxysow/antigravity-mobile/internal/push"
)

type frame struct {
	n    int64
	data string
}

type subscriber struct {
	frames chan frame
	bytes  int
}

func (g *Gateway) cursor() string { return g.epoch + "." + strconv.FormatInt(g.sequence, 10) }

func (g *Gateway) publish(kind string, fields object) {
	g.sequence++
	fields["type"] = kind
	data, err := json.Marshal(fields)
	if err != nil {
		panic(err)
	}
	event := frame{g.sequence, "id: " + g.cursor() + "\ndata: " + string(data) + "\n\n"}
	g.replay = append(g.replay, event)
	g.replayBytes += len(event.data)
	for len(g.replay) > 2048 || g.replayBytes > 2*1024*1024 {
		g.replayBytes -= len(g.replay[0].data)
		g.replay[0] = frame{}
		g.replay = g.replay[1:]
	}
	for sub := range g.subscribers {
		if sub.bytes+len(event.data) <= 1024*1024 {
			select {
			case sub.frames <- event:
				sub.bytes += len(event.data)
				continue
			default:
			}
		}
		close(sub.frames)
		delete(g.subscribers, sub)
	}
}

func (g *Gateway) events(q request) error {
	_, ok := q.w.(http.Flusher)
	if !ok {
		return fail(502, "stream_unavailable")
	}
	ctx := q.r.Context()
	q.w.Header().Set("Content-Type", "text/event-stream")
	q.w.Header().Set("X-Accel-Buffering", "no")
	sub := &subscriber{frames: make(chan frame, 64)}
	g.mu.Lock()
	g.subscribers[sub] = struct{}{}
	last := q.r.Header.Get("Last-Event-ID")
	if last == "" {
		last = q.r.URL.Query().Get("since")
	}
	var replay []frame
	if last != "" {
		epoch, n, _ := strings.Cut(last, ".")
		seq, err := strconv.ParseInt(n, 10, 64)
		oldest := g.sequence + 1
		if len(g.replay) > 0 {
			oldest = g.replay[0].n
		}
		if err != nil || epoch != g.epoch || seq < oldest-1 || seq > g.sequence {
			replay = []frame{{data: "data: {\"type\":\"resync\"}\n\n"}}
		} else {
			for _, e := range g.replay {
				if e.n > seq {
					replay = append(replay, e)
				}
			}
		}
	}
	g.mu.Unlock()
	defer func() { g.mu.Lock(); delete(g.subscribers, sub); g.mu.Unlock() }()
	controller := http.NewResponseController(q.w)
	deliver := func(data string) bool {
		_ = controller.SetWriteDeadline(time.Now().Add(5 * time.Second))
		if _, err := fmt.Fprint(q.w, data); err != nil {
			return false
		}
		if err := controller.Flush(); err != nil {
			return false
		}
		_ = controller.SetWriteDeadline(time.Time{})
		return true
	}
	if !deliver(": connected\n\n") {
		return nil
	}
	for _, e := range replay {
		if !deliver(e.data) {
			return nil
		}
	}
	heartbeat := time.NewTicker(g.heartbeat)
	defer heartbeat.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-g.ctx.Done():
			return nil
		case event, ok := <-sub.frames:
			if !ok {
				return nil
			}
			g.mu.Lock()
			sub.bytes -= len(event.data)
			g.mu.Unlock()
			if !deliver(event.data) {
				return nil
			}
		case now := <-heartbeat.C:
			if !deliver(fmt.Sprintf("data: {\"type\":\"ping\",\"ts\":%d}\n\n", now.UnixMilli())) {
				return nil
			}
		}
	}
}

func (g *Gateway) scope(id string) object {
	if owner := g.sideOwners[id]; owner != "" {
		return object{"sessionId": owner, "scope": "btw"}
	}
	return object{"sessionId": id, "scope": "main"}
}

func (g *Gateway) update(client *acp.Client, id string, raw object) {
	g.mu.Lock()
	defer g.mu.Unlock()
	state := g.states[id]
	if owner := g.sideOwners[id]; owner != "" {
		state = g.sides[owner]
	}
	if state == nil || state.Source != client.Source {
		return
	}
	kind := str(raw["sessionUpdate"])
	if state.running && kind == "user_message_chunk" {
		return
	}
	if kind == "config_option_update" {
		state.info = merge(state.info, object{"configOptions": raw["configOptions"]})
		fields := g.scope(id)
		fields["info"] = state.info
		g.publish("config", fields)
		return
	}
	if patch := state.record(raw); patch != nil {
		if msg, ok := patch["message"].(object); ok {
			patch["message"] = summary(msg, patch["index"].(int))
		}
		g.publish("message", merge(g.scope(id), patch))
	}
}

func (g *Gateway) permission(client *acp.Client, id json.RawMessage, sessionID string, data object) {
	g.mu.Lock()
	scope := g.scope(sessionID)
	key := overview.UUID()
	card := merge(scope, object{"id": key, "toolCall": data["toolCall"], "options": data["options"]})
	g.permissions[key] = permission{client, id, card}
	g.publish("permission", merge(scope, object{"card": card}))
	g.mu.Unlock()
	g.push.Notify(push.Notification{Title: "Tool approval needed", SessionID: str(card["sessionId"])})
}

func (g *Gateway) finishPermission(key string, p permission) {
	delete(g.permissions, key)
	g.publish("permission_done", merge(p.card, nil))
}

func (g *Gateway) disconnect(client *acp.Client) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for key, p := range g.permissions {
		if p.client == client {
			g.finishPermission(key, p)
		}
	}
	for _, state := range g.states {
		if state.Source == client.Source {
			state.stale = true
		}
	}
	for _, state := range g.sides {
		if state.Source == client.Source {
			state.stale = true
		}
	}
}

func (g *Gateway) decide(q request, id string) error {
	data, err := q.body(false)
	if err != nil {
		return err
	}
	g.mu.Lock()
	p, ok := g.permissions[id]
	g.mu.Unlock()
	if !ok {
		return fail(404, "permission_expired")
	}
	if !p.client.RespondPermission(q.r.Context(), p.id, str(data["optionId"])) {
		return fail(400, "invalid_option")
	}
	g.mu.Lock()
	if _, ok := g.permissions[id]; ok {
		g.finishPermission(id, p)
	}
	g.mu.Unlock()
	q.send(200, object{})
	return nil
}

func (g *Gateway) desktopActive(s *session, stamp time.Time) (bool, error) {
	if s.Source != "antigravity" || s.running || s.ownStamp.Equal(stamp) {
		return false, nil
	}
	return g.files(s.Row).Active(stamp)
}

func (g *Gateway) observe(s *session) error {
	if s.Source != "antigravity" || s.running {
		return nil
	}
	files := g.files(s.Row)
	stamp, err := files.Stamp()
	if err != nil {
		return err
	}
	if stamp.Equal(s.observed) && !s.desktopBusy {
		return nil
	}
	active, err := g.desktopActive(s, stamp)
	if err != nil {
		return err
	}
	if active != s.desktopBusy || active && !stamp.Equal(s.observed) {
		if active {
			rows, err := files.Transcript()
			if err != nil {
				return err
			}
			s.desktopEntries = overview.Normalize(rows[max(0, len(rows)-40):])
		}
		s.desktopBusy = active
		g.publish("desktop", object{"sessionId": s.Row.ID, "scope": "main", "desktopBusy": active, "entries": s.desktopEntries})
	}
	s.observed = stamp
	return nil
}

func (g *Gateway) watch(row acp.Session) {
	if row.ID == g.watched {
		return
	}
	if g.unwatch != nil {
		g.unwatch()
	}
	g.watched = row.ID
	if row.Source != "antigravity" {
		return
	}
	ctx, cancel := context.WithCancel(g.ctx)
	g.unwatch = cancel
	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		overview.Watch(ctx, g.files(row), func(_ bool) {
			g.mu.Lock()
			defer g.mu.Unlock()
			if ctx.Err() == nil {
				if state := g.states[row.ID]; state != nil && g.observe(state) != nil {
					g.publish("resync", object{})
				}
			}
		})
	}()
}

func (g *Gateway) monitor() {
	defer g.wg.Done()
	timer := time.NewTicker(time.Second)
	defer timer.Stop()
	for {
		select {
		case <-g.ctx.Done():
			return
		case <-timer.C:
			g.mu.Lock()
			if len(g.subscribers) > 0 {
				for id, state := range g.states {
					if id != g.watched && g.observe(state) != nil {
						g.publish("resync", object{})
					}
				}
			}
			g.mu.Unlock()
		}
	}
}
