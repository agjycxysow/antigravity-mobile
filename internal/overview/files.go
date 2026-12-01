// Package overview reads the documented conversation artifacts.
package overview

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/agjycxysow/antigravity-mobile/internal/acp"
	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

var ErrTooLarge = errors.New("File too large")
var ErrAttachmentTooLarge = errors.New("attachment_too_large")
var ErrImage = errors.New("invalid_image")

const uploadLimit = 4 * 1024 * 1024

var svg = regexp.MustCompile(`^\s*(?:<\?xml[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|/?>)`)
var uploadName = regexp.MustCompile(`^[a-f0-9-]{36}\.(?:png|jpg|webp|gif)$`)
var active = regexp.MustCompile(`(?i)(?:in.progress|running|pending|executing|streaming)$`)
var imageTypes = map[string]string{".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml"}
var uploadTypes = map[string]string{"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}

func imageType(name string) string { return imageTypes[strings.ToLower(filepath.Ext(name))] }

func matchesImage(b []byte, mime string) bool {
	switch mime {
	case "image/png":
		return bytes.HasPrefix(b, []byte{0x89, 'P', 'N', 'G'})
	case "image/jpeg":
		return bytes.HasPrefix(b, []byte{0xff, 0xd8, 0xff})
	case "image/webp":
		return len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP"
	case "image/gif":
		return bytes.HasPrefix(b, []byte("GIF87a")) || bytes.HasPrefix(b, []byte("GIF89a"))
	case "image/svg+xml":
		return svg.Match(b)
	default:
		return false
	}
}

type Session struct{ Brain, ID string }

func (s Session) child(names ...string) (string, error) {
	if !store.IsValidID(s.ID) {
		return "", store.ErrPath
	}
	return store.Child(s.Brain, append([]string{s.ID}, names...)...)
}

func (s Session) resource(action, name string) string {
	return "/api/session/" + s.ID + "/" + action + "/" + url.PathEscape(name)
}

// openRoot binds file operations to the selected conversation, even if a
// directory entry is replaced between validation and opening.
func (s Session) openRoot() (*os.Root, error) {
	path, err := s.child()
	if err != nil {
		return nil, err
	}
	brain, err := os.Lstat(s.Brain)
	if err != nil {
		return nil, err
	}
	if !brain.IsDir() {
		return nil, store.ErrPath
	}
	expected, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !expected.IsDir() {
		return nil, store.ErrPath
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	actual, err := root.Stat(".")
	if err != nil || !os.SameFile(expected, actual) {
		root.Close()
		if err != nil {
			return nil, err
		}
		return nil, store.ErrPath
	}
	return root, nil
}

func (s Session) open(names ...string) (*os.File, error) {
	if _, err := s.child(names...); err != nil {
		return nil, err
	}
	root, err := s.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return root.OpenFile(filepath.Join(names...), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}

func (s Session) read(limit int64, tail bool, names ...string) ([]byte, error) {
	fd, err := s.open(names...)
	if err != nil {
		return nil, err
	}
	defer fd.Close()
	info, err := fd.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, store.ErrPath
	}
	offset := max(info.Size()-limit, 0)
	if offset > 0 {
		if !tail {
			return nil, ErrTooLarge
		}
		if _, err := fd.Seek(offset, io.SeekStart); err != nil {
			return nil, err
		}
	}
	data, err := io.ReadAll(io.LimitReader(fd, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		if !tail {
			return nil, ErrTooLarge
		}
		data = data[:limit]
	}
	if offset != 0 {
		if _, rest, found := bytes.Cut(data, []byte{'\n'}); found {
			data = rest
		} else {
			data = nil
		}
	}
	return data, nil
}

func (s Session) Artifact(name string) ([]byte, error) {
	if !strings.HasSuffix(name, ".md") {
		return nil, store.ErrPath
	}
	return s.read(2*1024*1024, false, name)
}

type Attachment struct {
	ID       string `json:"id,omitempty"`
	Filename string `json:"filename"`
	Name     string `json:"name"`
	MIME     string `json:"mimeType"`
	Size     int    `json:"size,omitempty"`
	URL      string `json:"url"`
}

func (s Session) attachment(file, name, mime string) Attachment {
	return Attachment{Filename: file, Name: name, MIME: mime, URL: s.resource("upload", file)}
}

func (s Session) Save(name, mime, encoded string) (Attachment, error) {
	ext := uploadTypes[mime]
	if strings.TrimSpace(name) == "" || ext == "" {
		return Attachment{}, ErrImage
	}
	b, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return Attachment{}, ErrImage
	}
	if len(b) > uploadLimit {
		return Attachment{}, ErrAttachmentTooLarge
	}
	if base64.StdEncoding.EncodeToString(b) != encoded || !matchesImage(b, mime) {
		return Attachment{}, ErrImage
	}
	filename := UUID() + ext
	_, err = s.child("uploads", filename)
	if err != nil {
		return Attachment{}, err
	}
	if err := os.MkdirAll(s.Brain, 0700); err != nil {
		return Attachment{}, err
	}
	brain, err := os.Lstat(s.Brain)
	if err != nil {
		return Attachment{}, err
	}
	if !brain.IsDir() {
		return Attachment{}, store.ErrPath
	}
	sessionDir, err := s.child()
	if err != nil {
		return Attachment{}, err
	}
	if err := os.Mkdir(sessionDir, 0700); err != nil && !os.IsExist(err) {
		return Attachment{}, err
	}
	root, err := s.openRoot()
	if err != nil {
		return Attachment{}, err
	}
	defer root.Close()
	if err := root.Mkdir("uploads", 0700); err != nil && !os.IsExist(err) {
		return Attachment{}, err
	}
	relative := filepath.Join("uploads", filename)
	f, err := root.OpenFile(relative, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return Attachment{}, err
	}
	_, err = f.Write(b)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = root.Remove(relative)
		return Attachment{}, err
	}
	result := s.attachment(filename, name, mime)
	result.ID, result.Size = s.ID, len(b)
	return result, nil
}

func UUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&15 | 64
	b[8] = b[8]&63 | 128
	raw := hex.EncodeToString(b[:])
	return raw[:8] + "-" + raw[8:12] + "-" + raw[12:16] + "-" + raw[16:20] + "-" + raw[20:]
}

func (s Session) Image(name string, upload bool) ([]byte, string, error) {
	names := []string{name}
	limit := int64(8 * 1024 * 1024)
	mime := imageType(name)
	if upload {
		names = []string{"uploads", name}
		limit = uploadLimit
	}
	if _, err := s.child(names...); err != nil {
		return nil, "", err
	}
	if mime == "" || (upload && mime == "image/svg+xml") || (!upload && mime == "image/gif") {
		return nil, "", ErrImage
	}
	data, err := s.read(limit, false, names...)
	if err != nil {
		return nil, "", err
	}
	if !matchesImage(data, mime) {
		return nil, "", ErrImage
	}
	return data, mime, nil
}

func (s Session) PromptAttachments(input any) ([]acp.Object, []Attachment, error) {
	items, ok := input.([]any)
	if !ok {
		return nil, nil, ErrImage
	}
	paths := make([]acp.Object, 0, len(items))
	attachments := make([]Attachment, 0, len(items))
	for _, raw := range items {
		item, _ := raw.(acp.Object)
		name, _ := item["name"].(string)
		file, _ := item["filename"].(string)
		want, _ := item["mimeType"].(string)
		if strings.TrimSpace(name) == "" {
			return nil, nil, ErrImage
		}
		_, mime, err := s.Image(file, true)
		if err != nil {
			return nil, nil, err
		}
		if mime != want {
			return nil, nil, ErrImage
		}
		path, err := s.child("uploads", file)
		if err != nil {
			return nil, nil, err
		}
		paths = append(paths, acp.Object{"type": "resource_link", "uri": (&url.URL{Scheme: "file", Path: path}).String(), "name": name, "mimeType": mime})
		attachments = append(attachments, s.attachment(file, name, mime))
	}
	return paths, attachments, nil
}

func (s Session) ReplayAttachment(link acp.Object) (Attachment, bool) {
	uri, _ := link["uri"].(string)
	u, err := url.Parse(uri)
	if err != nil || u.Scheme != "file" || u.Host != "" && u.Host != "localhost" || strings.Contains(strings.ToLower(u.EscapedPath()), "%2f") {
		return Attachment{}, false
	}
	name := filepath.Base(u.Path)
	if !uploadName.MatchString(name) {
		return Attachment{}, false
	}
	file, err := s.child("uploads", name)
	if err != nil || file != u.Path {
		return Attachment{}, false
	}
	if info, err := s.stat("uploads", name); err != nil || !info.Mode().IsRegular() {
		return Attachment{}, false
	}
	display, _ := link["name"].(string)
	if display == "" {
		display = name
	}
	return s.attachment(name, display, imageType(name)), true
}

func (s Session) Logs() (string, error) { return s.child(".system_generated", "logs") }

func (s Session) Stamp() (time.Time, error) {
	info, err := s.stat(".system_generated", "logs", "transcript.jsonl")
	if os.IsNotExist(err) {
		return time.Time{}, nil
	}
	if err != nil {
		return time.Time{}, err
	}
	if !info.Mode().IsRegular() {
		return time.Time{}, store.ErrPath
	}
	return info.ModTime(), nil
}

func (s Session) stat(names ...string) (os.FileInfo, error) {
	f, err := s.open(names...)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return f.Stat()
}

func (s Session) Transcript() ([]acp.Object, error) {
	rows := []acp.Object{}
	b, err := s.read(1024*1024, true, ".system_generated", "logs", "transcript.jsonl")
	if os.IsNotExist(err) {
		return rows, nil
	}
	if err != nil {
		return nil, err
	}
	for line := range bytes.SplitSeq(b, []byte{'\n'}) {
		var row acp.Object
		if json.Unmarshal(line, &row) != nil {
			continue
		}
		switch step := row["step_index"].(type) {
		case float64:
			if step <= -1 {
				continue
			}
		case string:
			var n float64
			if json.Unmarshal([]byte(step), &n) != nil || n <= -1 {
				continue
			}
		case nil:
			if _, present := row["step_index"]; !present {
				continue
			}
		case bool:
		default:
			continue
		}
		rows = append(rows, row)
	}
	return rows, nil
}

func (s Session) Active(stamp time.Time) (bool, error) {
	if stamp.IsZero() {
		return false, nil
	}
	if time.Since(stamp) < 6*time.Second {
		return true, nil
	}
	rows, err := s.Transcript()
	if err != nil || len(rows) == 0 {
		return false, err
	}
	status, _ := rows[len(rows)-1]["status"].(string)
	return active.MatchString(status), nil
}
