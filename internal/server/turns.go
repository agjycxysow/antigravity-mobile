package server

import (
	"context"
	"os"
	"strings"

	"github.com/agjycxysow/antigravity-mobile/internal/acp"
	"github.com/agjycxysow/antigravity-mobile/internal/overview"
	"github.com/agjycxysow/antigravity-mobile/internal/push"
	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

func (g *Gateway) restoreSides() error {
	dir, err := store.Child(g.cfg.HomeDir, "btw")
	if err != nil {
		return err
	}
	files, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, file := range files {
		id, ok := strings.CutSuffix(file.Name(), ".json")
		if !ok || !file.Type().IsRegular() || !store.IsValidID(id) {
			continue
		}
		path, err := store.Child(dir, file.Name())
		if err != nil {
			return err
		}
		var s session
		if store.ReadJSON(path, &s) != nil || !store.IsValidID(s.SideID) || s.SideID == id ||
			g.pool.Clients[s.Source] == nil || s.Messages == nil {
			continue
		}
		valid := true
		for _, msg := range s.Messages {
			switch str(msg["kind"]) {
			case "tool":
			case "user", "assistant", "thought":
				_, valid = msg["text"].(string)
			default:
				valid = false
			}
			if !valid {
				break
			}
		}
		if !valid || g.sideIDs[s.SideID] {
			continue
		}
		s.stale = true
		g.sides[id], g.sideOwners[s.SideID], g.sideIDs[s.SideID] = &s, id, true
	}
	return nil
}

func (g *Gateway) saveSide(id string, state *session) error {
	dir, err := store.Child(g.cfg.HomeDir, "btw")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := store.Child(dir, id+".json")
	if err != nil {
		return err
	}
	return store.WriteJSON(file, state)
}

func required(v any) (string, error) {
	value := str(v)
	if strings.TrimSpace(value) == "" {
		return "", fail(400, "missing_value")
	}
	return value, nil
}

func (g *Gateway) change(ctx context.Context, row acp.Session, action string, data object) (object, error) {
	sideAction := strings.HasPrefix(action, "btw")
	client := g.pool.Clients[row.Source]
	id := row.ID
	g.mu.Lock()
	if action == "cancel" || action == "btw/cancel" {
		state := g.states[id]
		if sideAction {
			state = g.sides[id]
		}
		if state == nil || !state.running {
			g.mu.Unlock()
			return object{}, nil
		}
		sent := state.sent
		if sideAction {
			id = state.SideID
			client = g.pool.Clients[state.Source]
		}
		g.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-sent:
			return object{}, client.Cancel(ctx, id)
		}
	}
	lock := id
	if sideAction {
		lock = "btw/" + id
	}
	if g.reserved[lock] {
		g.mu.Unlock()
		return nil, fail(409, "turn_busy")
	}
	g.reserved[lock] = true
	g.mu.Unlock()
	defer func() { g.mu.Lock(); delete(g.reserved, lock); g.mu.Unlock() }()
	state, err := g.hydrate(ctx, row, !sideAction)
	if err != nil {
		return nil, err
	}
	g.mu.Lock()
	target := state
	if sideAction {
		target = g.sides[id]
	}
	busy := target != nil && target.running
	g.mu.Unlock()
	if busy {
		return nil, fail(409, "turn_busy")
	}
	switch action {
	case "prompt", "btw":
		text, err := required(data["text"])
		if err != nil {
			return nil, err
		}
		files := g.files(row)
		var paths []object
		var images []overview.Attachment
		if raw, ok := data["attachments"]; ok {
			paths, images, err = files.PromptAttachments(raw)
			if err != nil {
				return nil, err
			}
		}
		prompt := text
		if sideAction {
			target, prompt, err = g.side(ctx, row, client, state, text)
			if err != nil {
				return nil, err
			}
			client = g.pool.Clients[target.Source]
		} else {
			stamp, err := files.Stamp()
			if err != nil {
				return nil, err
			}
			g.mu.Lock()
			active, err := g.desktopActive(target, stamp)
			if active && err == nil {
				err = g.observe(target)
			}
			g.mu.Unlock()
			if err != nil {
				return nil, err
			}
			if active {
				return nil, fail(409, "desktop_busy")
			}
		}
		if err := g.startTurn(client, target, text, prompt, paths, images); err != nil {
			return nil, err
		}
	case "btw/reset":
		if target == nil {
			break
		}
		client = g.pool.Clients[target.Source]
		if _, err := client.Call(ctx, "session/close", object{"sessionId": target.SideID}); err != nil {
			return nil, err
		}
		file, err := store.Child(g.cfg.HomeDir, "btw", id+".json")
		if err != nil {
			return nil, err
		}
		if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
		g.mu.Lock()
		delete(g.sides, id)
		delete(g.sideOwners, target.SideID)
		g.publish("btw_reset", object{"sessionId": id, "scope": "btw"})
		g.mu.Unlock()
	case "mode", "model", "config":
		return g.changeConfig(ctx, client, state, action, data)
	default:
		return nil, fail(404, "unknown_route")
	}
	return object{"accepted": true}, nil
}

func (g *Gateway) side(ctx context.Context, row acp.Session, client *acp.Client, main *session, text string) (*session, string, error) {
	g.mu.Lock()
	side := g.sides[row.ID]
	resume := side != nil && side.stale
	g.mu.Unlock()
	if side == nil {
		data, err := client.Call(ctx, "session/new", acp.SessionParams("", row.CWD))
		if err != nil {
			return nil, "", err
		}
		id := str(data["sessionId"])
		if !store.IsValidID(id) || id == row.ID {
			return nil, "", fail(502, "gateway_error")
		}
		g.mu.Lock()
		g.sideIDs[id] = true
		g.mu.Unlock()
		if _, err := client.Call(ctx, "session/set_mode", object{"sessionId": id, "modeId": "plan"}); err != nil {
			_, _ = client.Call(g.ctx, "session/close", object{"sessionId": id})
			return nil, "", err
		}
		side = &session{Row: row, Source: row.Source, SideID: id, Messages: []object{}}
		g.mu.Lock()
		g.sides[row.ID], g.sideOwners[id] = side, row.ID
		g.mu.Unlock()
	} else if resume {
		client = g.pool.Clients[side.Source]
		if _, err := client.Call(ctx, "session/resume", acp.SessionParams(side.SideID, row.CWD)); err != nil {
			return nil, "", err
		}
		if _, err := client.Call(ctx, "session/set_mode", object{"sessionId": side.SideID, "modeId": "plan"}); err != nil {
			return nil, "", err
		}
		g.mu.Lock()
		side.stale = false
		g.mu.Unlock()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if side.Seeded {
		return side, text, nil
	}
	turns := make([]string, 0, 6)
	for i := len(main.Messages) - 1; i >= 0 && len(turns) < 6; i-- {
		m := main.Messages[i]
		if kind := str(m["kind"]); kind == "user" || kind == "assistant" {
			turns = append(turns, kind+": "+jsSlice(str(m["text"]), 700, true))
		}
	}
	for left, right := 0, len(turns)-1; left < right; left, right = left+1, right-1 {
		turns[left], turns[right] = turns[right], turns[left]
	}
	prompt := "Read-only side question. Main conversation: " + row.Title + "\nDirectory: " + row.CWD +
		"\nRecent context:\n" + strings.Join(turns, "\n") + "\nQuestion:\n" + text
	return side, prompt, nil
}

func (g *Gateway) changeConfig(ctx context.Context, client *acp.Client, state *session, action string, data object) (object, error) {
	row := state.Row
	params := object{"sessionId": row.ID}
	fields := []string{action + "Id"}
	method := "session/set_" + action
	if action == "config" {
		fields = []string{"configId", "value"}
		method = "session/set_config_option"
	}
	for _, field := range fields {
		value, err := required(data[field])
		if err != nil {
			return nil, err
		}
		params[field] = value
	}
	result, err := client.Call(ctx, method, params)
	if err != nil {
		return nil, err
	}
	if action == "config" {
		result = object{"configOptions": result["configOptions"]}
	} else {
		result, err = client.Call(ctx, "session/resume", acp.SessionParams(row.ID, row.CWD))
		if err != nil {
			return nil, err
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	state = g.states[row.ID]
	state.info = merge(state.info, result)
	g.publish("config", object{"sessionId": row.ID, "scope": "main", "info": state.info})
	return state.info, nil
}

func (g *Gateway) startTurn(client *acp.Client, state *session, text, prompt string, paths []object, images []overview.Attachment) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if err := g.ctx.Err(); err != nil {
		return err
	}
	id := state.Row.ID
	message := object{"kind": "user", "text": text}
	if len(images) > 0 {
		message["attachments"] = images
	}
	index := len(state.Messages)
	if state.SideID != "" {
		id = state.SideID
		owner := g.sideOwners[id]
		next := *state
		next.Messages = append(next.Messages, message)
		next.Seeded = true
		if err := g.saveSide(owner, &next); err != nil {
			return err
		}
		state.Seeded = true
	}
	state.running = true
	sent := make(chan struct{})
	state.sent = sent
	state.Messages = append(state.Messages, message)
	g.publish("turn_start", g.scope(id))
	g.publish("message", merge(g.scope(id), object{"index": index, "message": summary(message, index)}))
	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		result, err := client.Prompt(g.ctx, id, append([]object{{"type": "text", "text": prompt}}, paths...), sent)
		if err != nil {
			result = object{"stopReason": "error"}
		}
		g.mu.Lock()
		state.running = false
		scope := g.scope(id)
		if state.SideID == "" {
			stamp, err := g.files(state.Row).Stamp()
			if err == nil {
				state.stamp, state.ownStamp = stamp, stamp
			}
		}
		for key, p := range g.permissions {
			if p.card["sessionId"] == scope["sessionId"] && p.card["scope"] == scope["scope"] {
				p.client.ForgetPermission(p.id)
				g.finishPermission(key, p)
			}
		}
		if state.SideID != "" && g.saveSide(str(scope["sessionId"]), state) != nil {
			result = object{"stopReason": "error", "error": "side_save_failed"}
		}
		g.publish("turn_done", merge(scope, result))
		g.mu.Unlock()
		title := "Response ready"
		if reason := str(result["stopReason"]); reason == "error" || reason == "cancelled" {
			title = "Response interrupted"
		}
		g.push.Notify(push.Notification{Title: title, SessionID: str(scope["sessionId"])})
	}()
	return nil
}
