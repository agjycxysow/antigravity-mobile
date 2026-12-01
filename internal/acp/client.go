// Package acp speaks ACP JSON-RPC over the official CLI's standard streams.
package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/agjycxysow/antigravity-mobile/internal/config"
	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

type Object = map[string]any

type Session struct {
	ID        string `json:"sessionId"`
	Title     string `json:"title,omitempty"`
	CWD       string `json:"cwd"`
	UpdatedAt string `json:"updatedAt,omitempty"`
	Source    string `json:"source"`
}

type Events struct {
	Update     func(*Client, string, Object)
	Permission func(*Client, json.RawMessage, string, Object)
	Disconnect func(*Client)
}

type Command func(context.Context, string) *exec.Cmd

func OfficialCommand(ctx context.Context, source string) *exec.Cmd {
	args := []string{"acp"}
	if source != "antigravity-cli" {
		args = append(args, "--app-data-dir", source)
	}
	return exec.CommandContext(ctx, "agy", args...)
}

type Client struct {
	Source   string
	ctx      context.Context
	command  Command
	events   Events
	timeout  time.Duration
	restarts atomic.Int64
	counter  atomic.Int64
	mu       sync.Mutex
	proc     *process
	changed  chan struct{}
	ready    bool
	cache    []Session
	cachedAt time.Time
	listing  *listing
}

type listing struct {
	done chan struct{}
	rows []Session
	err  error
}

type process struct {
	cmd         *exec.Cmd
	stdin       io.WriteCloser
	done        chan struct{}
	mu          sync.Mutex
	writeMu     sync.Mutex
	pending     map[string]chan packet
	permissions map[string][]string
	loads       map[string][]Object
}

type packet struct {
	ID     json.RawMessage
	Method string
	Params json.RawMessage
	Result json.RawMessage
	Error  json.RawMessage
}

func newClient(ctx context.Context, source string, command Command, events Events, timeout time.Duration) *Client {
	return &Client{Source: source, ctx: ctx, command: command, events: events, timeout: timeout, changed: make(chan struct{})}
}

func (c *Client) signal() { close(c.changed); c.changed = make(chan struct{}) }

func (c *Client) run() {
	delay := 500 * time.Millisecond
	for c.ctx.Err() == nil {
		if c.connect() {
			delay = 500 * time.Millisecond
		}
		select {
		case <-time.After(delay):
			c.restarts.Add(1)
			delay = min(2*delay, 10*time.Second)
		case <-c.ctx.Done():
			return
		}
	}
}

func (c *Client) connect() bool {
	cmd := c.command(c.ctx, c.Source)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return false
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		_ = stdout.Close()
		return false
	}
	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		_ = stdin.Close()
		return false
	}
	p := &process{cmd: cmd, stdin: stdin, done: make(chan struct{}), pending: make(map[string]chan packet),
		permissions: make(map[string][]string), loads: make(map[string][]Object)}
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		defer close(p.done)
		defer p.kill()
		scan := bufio.NewScanner(stdout)
		scan.Buffer(make([]byte, 4096), 16*1024*1024)
		for scan.Scan() {
			var msg packet
			if json.Unmarshal(scan.Bytes(), &msg) != nil {
				return
			}
			p.receive(c, msg)
		}
	}()

	var initialized struct{ ProtocolVersion int }
	err = c.request(c.ctx, p, "initialize", Object{"protocolVersion": 1, "clientCapabilities": Object{}}, &initialized)
	ready := err == nil && initialized.ProtocolVersion == 1
	if ready {
		c.mu.Lock()
		c.proc, c.ready = p, true
		c.signal()
		c.mu.Unlock()
	} else {
		p.kill()
	}
	<-readDone
	_ = cmd.Wait()
	c.mu.Lock()
	c.proc, c.ready, c.cache = nil, false, nil
	c.signal()
	c.mu.Unlock()
	if c.events.Disconnect != nil {
		c.events.Disconnect(c)
	}
	return ready
}

func (p *process) kill() { _ = p.cmd.Process.Kill() }

func (c *Client) Ready() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ready
}

func (c *Client) Restarts() int64 { return c.restarts.Load() }

func (c *Client) connection(ctx context.Context) (*process, error) {
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	for {
		c.mu.Lock()
		p, changed := c.proc, c.changed
		c.mu.Unlock()
		if p != nil {
			return p, nil
		}
		select {
		case <-changed:
		case <-c.ctx.Done():
			return nil, c.ctx.Err()
		case <-ctx.Done():
			return nil, errors.New("ACP is unavailable")
		}
	}
}

func (p *process) write(ctx context.Context, msg Object) error {
	msg["jsonrpc"] = "2.0"
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	stop := context.AfterFunc(ctx, p.kill)
	defer stop()
	_, err = p.stdin.Write(append(data, '\n'))
	if err != nil {
		p.kill()
	}
	return err
}

func (c *Client) request(ctx context.Context, p *process, method string, params Object, result any, afterWrite ...func()) error {
	if method != "session/prompt" {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.timeout)
		defer cancel()
	}
	id := c.counter.Add(1)
	key := fmt.Sprint(id)
	reply := make(chan packet, 1)
	p.mu.Lock()
	p.pending[key] = reply
	p.mu.Unlock()
	defer func() { p.mu.Lock(); delete(p.pending, key); p.mu.Unlock() }()
	if err := p.write(ctx, Object{"id": id, "method": method, "params": params}); err != nil {
		return err
	}
	if len(afterWrite) > 0 {
		afterWrite[0]()
	}
	select {
	case msg := <-reply:
		if len(msg.Error) > 0 && string(msg.Error) != "null" {
			return errors.New("ACP request failed")
		}
		if result != nil {
			return json.Unmarshal(msg.Result, result)
		}
		return nil
	case <-p.done:
		return errors.New("ACP disconnected")
	case <-ctx.Done():
		if errors.Is(ctx.Err(), context.DeadlineExceeded) && method != "session/prompt" {
			p.kill()
		}
		return ctx.Err()
	}
}

func (p *process) receive(c *Client, msg packet) {
	key := string(msg.ID)
	switch msg.Method {
	case "session/update":
		var data struct {
			SessionID string
			Update    Object
		}
		if json.Unmarshal(msg.Params, &data) != nil || !store.IsValidID(data.SessionID) {
			return
		}
		p.mu.Lock()
		updates, loading := p.loads[data.SessionID]
		if loading {
			p.loads[data.SessionID] = append(updates, data.Update)
		}
		p.mu.Unlock()
		if !loading && c.events.Update != nil {
			c.events.Update(c, data.SessionID, data.Update)
		}
	case "session/request_permission":
		var data Object
		if key == "" || key == "null" || json.Unmarshal(msg.Params, &data) != nil {
			return
		}
		sessionID, _ := data["sessionId"].(string)
		if !store.IsValidID(sessionID) {
			return
		}
		var choices []string
		options, _ := data["options"].([]any)
		for _, item := range options {
			option, _ := item.(Object)
			if id, ok := option["optionId"].(string); ok {
				choices = append(choices, id)
			}
		}
		p.mu.Lock()
		p.permissions[key] = choices
		p.mu.Unlock()
		if c.events.Permission != nil {
			c.events.Permission(c, msg.ID, sessionID, data)
		}
	case "":
		p.mu.Lock()
		reply := p.pending[key]
		delete(p.pending, key)
		p.mu.Unlock()
		if reply != nil {
			reply <- msg
		}
	default:
		if key != "" && key != "null" {
			ctx, cancel := context.WithTimeout(c.ctx, c.timeout)
			defer cancel()
			_ = p.write(ctx, Object{"id": msg.ID, "error": Object{"code": -32601, "message": "Unsupported method"}})
		}
	}
}

func (c *Client) RespondPermission(ctx context.Context, id json.RawMessage, option string) bool {
	c.mu.Lock()
	p := c.proc
	c.mu.Unlock()
	if p == nil {
		return false
	}
	p.mu.Lock()
	found := false
	for _, choice := range p.permissions[string(id)] {
		if option == choice {
			found = true
			break
		}
	}
	if found {
		delete(p.permissions, string(id))
	}
	p.mu.Unlock()
	if !found {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	return p.write(ctx, Object{"id": id, "result": Object{"outcome": Object{"outcome": "selected", "optionId": option}}}) == nil
}

func (c *Client) ForgetPermission(id json.RawMessage) {
	c.mu.Lock()
	p := c.proc
	c.mu.Unlock()
	if p == nil {
		return
	}
	p.mu.Lock()
	delete(p.permissions, string(id))
	p.mu.Unlock()
}

func (c *Client) Call(ctx context.Context, method string, params Object) (Object, error) {
	p, err := c.connection(ctx)
	if err != nil {
		return nil, err
	}
	result := Object{}
	err = c.request(ctx, p, method, params, &result)
	if result == nil {
		result = Object{}
	}
	return result, err
}

func (c *Client) Prompt(ctx context.Context, id string, prompt []Object, sent chan struct{}) (Object, error) {
	notified := false
	markSent := func() {
		if !notified {
			close(sent)
			notified = true
		}
	}
	defer markSent()
	p, err := c.connection(ctx)
	if err != nil {
		return nil, err
	}
	result := Object{}
	err = c.request(ctx, p, "session/prompt", Object{"sessionId": id, "prompt": prompt}, &result, markSent)
	return result, err
}

func (c *Client) Load(ctx context.Context, id, cwd string) (Object, []Object, error) {
	p, err := c.connection(ctx)
	if err != nil {
		return nil, nil, err
	}
	p.mu.Lock()
	p.loads[id] = nil
	p.mu.Unlock()
	info := Object{}
	err = c.request(ctx, p, "session/load", SessionParams(id, cwd), &info)
	p.mu.Lock()
	updates := p.loads[id]
	delete(p.loads, id)
	p.mu.Unlock()
	if info == nil {
		info = Object{}
	}
	return info, updates, err
}

func SessionParams(id, cwd string) Object {
	data := Object{"cwd": cwd, "mcpServers": []any{}}
	if id != "" {
		data["sessionId"] = id
	}
	return data
}

func (c *Client) Cancel(ctx context.Context, id string) error {
	c.mu.Lock()
	p := c.proc
	c.mu.Unlock()
	if p == nil {
		return errors.New("ACP disconnected")
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	return p.write(ctx, Object{"method": "session/cancel", "params": Object{"sessionId": id}})
}

func (c *Client) HasCache() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cache != nil
}

func (c *Client) list(ctx context.Context, fresh bool) ([]Session, error) {
	c.mu.Lock()
	cached := c.cache
	wait := c.listing
	if wait == nil && (fresh || cached == nil || time.Since(c.cachedAt) > 15*time.Second) {
		wait = &listing{done: make(chan struct{})}
		c.listing = wait
		go c.refresh(wait)
	}
	c.mu.Unlock()
	if !fresh && cached != nil {
		return cached, nil
	}
	select {
	case <-wait.done:
		return wait.rows, wait.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *Client) refresh(wait *listing) {
	rows := []Session{}
	p, err := c.connection(c.ctx)
	if err == nil {
		cursor := ""
		seen := make(map[string]bool)
		for {
			params := Object{}
			if cursor != "" {
				params["cursor"] = cursor
			}
			var page struct {
				Sessions   []Session
				NextCursor string
			}
			err = c.request(c.ctx, p, "session/list", params, &page)
			if err != nil {
				break
			}
			for _, row := range page.Sessions {
				if store.IsValidID(row.ID) && filepath.IsAbs(row.CWD) {
					row.Source = c.Source
					rows = append(rows, row)
				}
			}
			cursor = page.NextCursor
			if cursor == "" {
				break
			}
			if seen[cursor] {
				err = errors.New("ACP repeated a session list cursor")
				break
			}
			seen[cursor] = true
		}
	}
	c.mu.Lock()
	if err == nil && c.proc == p {
		c.cache, c.cachedAt = rows, time.Now()
	}
	wait.rows, wait.err = rows, err
	c.listing = nil
	close(wait.done)
	c.mu.Unlock()
}

type Pool struct {
	Primary   *Client
	Clients   map[string]*Client
	secondary *Client
	cancel    context.CancelFunc
	wg        sync.WaitGroup
}

func Start(ctx context.Context, c config.Config, command Command, events Events, timeout time.Duration) *Pool {
	ctx, cancel := context.WithCancel(ctx)
	if command == nil {
		command = OfficialCommand
	}
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	p := &Pool{Primary: newClient(ctx, c.Source, command, events, timeout), Clients: make(map[string]*Client), cancel: cancel}
	p.Clients[c.Source] = p.Primary
	if c.Source == "antigravity" {
		if _, err := os.Stat(c.Brain("antigravity-cli")); err == nil {
			p.secondary = newClient(ctx, "antigravity-cli", command, events, timeout)
			p.Clients[p.secondary.Source] = p.secondary
		}
	}
	for _, client := range p.Clients {
		p.wg.Add(1)
		go func() { defer p.wg.Done(); client.run() }()
	}
	if p.secondary != nil {
		p.wg.Add(1)
		go func() { defer p.wg.Done(); _, _ = p.secondary.list(ctx, true) }()
	}
	return p
}

func (p *Pool) List(ctx context.Context, fresh bool) ([]Session, error) {
	primary, err := p.Primary.list(ctx, fresh)
	if err != nil {
		return nil, err
	}
	rows := append([]Session{}, primary...)
	if p.secondary != nil && p.secondary.Ready() {
		if fresh || p.secondary.HasCache() {
			additional, _ := p.secondary.list(ctx, fresh)
			rows = append(rows, additional...)
		} else {
			p.secondary.mu.Lock()
			if p.secondary.listing == nil {
				wait := &listing{done: make(chan struct{})}
				p.secondary.listing = wait
				go p.secondary.refresh(wait)
			}
			p.secondary.mu.Unlock()
		}
	}
	seen := make(map[string]bool)
	result := rows[:0]
	for _, row := range rows {
		if !seen[row.ID] {
			result = append(result, row)
			seen[row.ID] = true
		}
	}
	sort.SliceStable(result, func(i, j int) bool { return strings.Compare(result[i].UpdatedAt, result[j].UpdatedAt) > 0 })
	return result, nil
}

func (p *Pool) Close() { p.cancel(); p.wg.Wait() }
