package store

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

var ErrPath = errors.New("Invalid path")
var idPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)

func IsValidID(id string) bool { return idPattern.MatchString(id) }

// Child checks each component, including ancestors between root and the file.
func Child(root string, names ...string) (string, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	current := root
	for _, name := range names {
		if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "\\/%") ||
			!utf8.ValidString(name) || strings.ContainsFunc(name, func(r rune) bool { return r < ' ' }) {
			return "", ErrPath
		}
		current = filepath.Join(current, name)
		info, err := os.Lstat(current)
		if err == nil && info.Mode()&os.ModeSymlink != 0 {
			return "", ErrPath
		}
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
	}
	// Resolve the root separately so macOS aliases such as /var work.
	realRoot, rootErr := filepath.EvalSymlinks(root)
	realPath, pathErr := filepath.EvalSymlinks(current)
	if rootErr == nil && pathErr == nil {
		relative, err := filepath.Rel(realRoot, realPath)
		if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			return "", ErrPath
		}
	}
	return current, nil
}

func ReadJSON(file string, value any) error {
	data, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, value)
}

func WriteJSON(file string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return Write(file, data, 0600, false)
}

// Write publishes a complete file. Exclusive publication preserves an existing file.
func Write(file string, data []byte, mode fs.FileMode, exclusive bool) error {
	tmp, err := os.CreateTemp(filepath.Dir(file), ".write-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	err = tmp.Chmod(mode)
	if err == nil {
		_, err = tmp.Write(data)
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if exclusive {
		return os.Link(tmp.Name(), file)
	}
	return os.Rename(tmp.Name(), file)
}
