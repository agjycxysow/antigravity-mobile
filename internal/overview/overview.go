package overview

import (
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/agjycxysow/antigravity-mobile/internal/acp"
)

func first(values ...any) any {
	for _, v := range values {
		if v != nil && v != "" {
			return v
		}
	}
	return ""
}

func desktopText(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case []any:
		lines := make([]string, len(v))
		for i, item := range v {
			lines[i] = desktopText(item)
		}
		return strings.Join(lines, "\n")
	case acp.Object:
		if text, ok := v["text"].(string); ok {
			return text
		}
	case nil:
		return ""
	}
	b, _ := json.Marshal(value)
	return string(b)
}

func Normalize(entries []acp.Object) []acp.Object {
	rows := []acp.Object{}
	for _, entry := range entries {
		base := len(rows)
		add := func(kind string, value, title, status any) {
			row := maps.Clone(entry)
			row["kind"], row["text"], row["title"], row["status"] = kind, desktopText(value), first(title), first(status, entry["status"])
			rows = append(rows, row)
		}
		role := strings.ToLower(desktopText(first(entry["role"], entry["type"], entry["kind"])))
		if v := entry["thinking"]; v != nil && v != "" {
			add("thought", v, "", nil)
		}
		if v := first(entry["content"], entry["text"]); entry["content"] != nil || entry["text"] != nil {
			kind := "assistant"
			switch {
			case strings.Contains(role, "user") || strings.Contains(role, "human"):
				kind = "user"
			case strings.Contains(role, "thought") || strings.Contains(role, "thinking"):
				kind = "thought"
			case strings.Contains(role, "tool"):
				kind = "tool"
			}
			add(kind, v, entry["title"], nil)
		}
		calls, _ := entry["tool_calls"].([]any)
		for _, v := range calls {
			call, _ := v.(acp.Object)
			if call == nil {
				continue
			}
			fn, _ := call["function"].(acp.Object)
			add("tool", first(call["args"], fn["arguments"]), first(call["name"], fn["name"], "Tool"), call["status"])
		}
		if len(rows) == base {
			add("assistant", first(entry["status"], entry), "", nil)
		}
	}
	return rows
}

func (s Session) listNames(includeDir bool, names ...string) ([]string, error) {
	if _, err := s.child(names...); err != nil {
		return nil, err
	}
	root, err := s.openRoot()
	if os.IsNotExist(err) {
		return []string{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer root.Close()
	dir := "."
	if len(names) > 0 {
		dir = filepath.Join(names...)
	}
	entries, err := fs.ReadDir(root.FS(), dir)
	result := []string{}
	if os.IsNotExist(err) {
		return result, nil
	}

	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if entry.Type().IsRegular() || includeDir && entry.IsDir() {
			result = append(result, entry.Name())
		}
	}
	return result, nil
}

type gitFiles struct {
	Path      string `json:"path"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Patch     string `json:"patch"`
	Truncated bool   `json:"truncated,omitempty"`
}

type diffOutput struct {
	files     []gitFiles
	header    string
	current   gitFiles
	patch     strings.Builder
	hunk      bool
	truncated bool
}

const patchLimit = 256 * 1024

var destination = regexp.MustCompile(` ("b/.*"|b/.*)$`)

func gitPath(raw string) string {
	raw = strings.TrimSuffix(raw, "\t")
	if strings.HasPrefix(raw, `"`) {
		if decoded, err := strconv.Unquote(raw); err == nil {
			raw = decoded
		}
	}
	if strings.HasPrefix(raw, "a/") || strings.HasPrefix(raw, "b/") {
		return raw[2:]
	}
	return raw
}

func (d *diffOutput) line(line string) {
	if strings.HasPrefix(line, "diff --git ") {
		d.finish()
		d.header = line
		match := destination.FindStringSubmatch(strings.TrimSuffix(line, "\n"))
		d.current.Path = strings.TrimSuffix(line[11:], "\n")
		if match != nil {
			d.current.Path = gitPath(match[1])
		}
	}
	if d.header == "" {
		return
	}
	remaining := patchLimit - d.patch.Len()
	if len(line) > remaining {
		d.current.Truncated = true
		d.truncated = true
	}
	d.patch.WriteString(line[:min(len(line), remaining)])
	line = strings.TrimSuffix(line, "\n")
	if strings.HasPrefix(line, "@@") {
		d.hunk = true
	}
	if d.hunk {
		if strings.HasPrefix(line, "+") {
			d.current.Additions++
		}
		if strings.HasPrefix(line, "-") {
			d.current.Deletions++
		}
	} else if strings.HasPrefix(line, "+++ ") || strings.HasPrefix(line, "--- ") {
		if path := line[4:]; path != "/dev/null" {
			d.current.Path = gitPath(path)
		}
	}
}

func (d *diffOutput) finish() {
	if d.header == "" {
		return
	}
	d.current.Patch = d.patch.String()
	d.files = append(d.files, d.current)
	d.header, d.current, d.hunk = "", gitFiles{}, false
	d.patch.Reset()
}

type gitBuffer struct {
	text         strings.Builder
	lineFragment []byte
	diff         *diffOutput
	truncated    bool
	droppedTail  bool
	received     int
}

const gitOutputLimit = 16 * 1024 * 1024

func (b *gitBuffer) Write(data []byte) (int, error) {
	remaining := patchLimit - b.text.Len()
	b.text.Write(data[:min(len(data), remaining)])
	if len(data) > remaining {
		b.truncated = true
	}
	if b.diff != nil {
		accepted := min(len(data), gitOutputLimit-b.received)
		b.received += accepted
		if accepted < len(data) {
			b.droppedTail = true
		}
		rest := data[:accepted]
		for len(rest) > 0 {
			line, after, end := bytes.Cut(rest, []byte{'\n'})
			b.lineFragment = append(b.lineFragment, line...)
			if !end {
				break
			}
			b.lineFragment = append(b.lineFragment, '\n')
			b.diff.line(string(b.lineFragment))
			b.lineFragment = b.lineFragment[:0]
			rest = after
		}
	}
	return len(data), nil
}

func gitRead(ctx context.Context, cwd string, out *gitBuffer, args ...string) bool {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"}, args...)...)
	cmd.Dir = cwd
	cmd.Stdout = out
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_NOSYSTEM=1")
	return cmd.Run() == nil
}

func (s Session) Overview(ctx context.Context, cwd string) (acp.Object, error) {
	files, err := s.listNames(false)
	if err != nil {
		return nil, err
	}
	artifacts := []string{}
	media, previews := []acp.Object{}, []acp.Object{}
	for _, name := range files {
		if strings.HasSuffix(name, ".md") {
			artifacts = append(artifacts, name)
		}
		if mime := imageType(name); mime != "" && mime != "image/gif" {
			info, err := s.stat(name)
			if err != nil {
				return nil, err
			}
			media = append(media, acp.Object{"name": name, "mimeType": mime, "size": info.Size(), "url": s.resource("artifact", name)})
		}
	}
	subagents, err := s.listNames(true, ".system_generated", "subagents")
	if err != nil {
		return nil, err
	}
	steps, err := s.listNames(true, ".system_generated", "steps")
	if err != nil {
		return nil, err
	}
	entries, err := s.Transcript()
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		calls, _ := entry["tool_calls"].([]any)
		for _, raw := range calls {
			call, _ := raw.(acp.Object)
			fn, _ := call["function"].(acp.Object)
			if first(call["name"], fn["name"]) != "invoke_subagent" {
				continue
			}
			args, _ := first(call["args"], fn["arguments"]).(acp.Object)
			name := desktopText(first(args["name"], call["id"], "invoke_subagent"))
			if !slices.Contains(subagents, name) {
				subagents = append(subagents, name)
			}
			text := []rune(desktopText(first(args["prompt"], args["task"], entry["content"])))
			previews = append(previews, acp.Object{"name": name, "text": string(text[:min(len(text), 400)]), "status": first(entry["status"])})
		}
	}
	diff := diffOutput{files: []gitFiles{}}
	patch, status := gitBuffer{diff: &diff}, gitBuffer{}
	statusDone := make(chan bool, 1)
	go func() { statusDone <- gitRead(ctx, cwd, &status, "status", "--porcelain", "--ignore-submodules=all") }()
	diffOK := gitRead(ctx, cwd, &patch, "diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--")
	statusOK := <-statusDone
	if len(patch.lineFragment) > 0 {
		diff.line(string(patch.lineFragment))
	}
	if patch.droppedTail && diff.header != "" {
		diff.current.Truncated = true
	}
	diff.finish()
	return acp.Object{"artifacts": artifacts, "mediaArtifacts": media, "subagentPreviews": previews, "subagents": subagents, "steps": steps,
		"git": acp.Object{"files": diff.files, "status": status.text.String(), "diff": patch.text.String(), "truncated": diff.truncated || patch.truncated || status.truncated, "available": diffOK && statusOK}}, nil
}
