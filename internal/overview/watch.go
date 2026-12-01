package overview

import (
	"context"
	"path/filepath"
	"time"

	"github.com/fsnotify/fsnotify"
)

// Watch retries when the desktop creates its logs directory after bootstrap.
// The boolean identifies changes delivered by the OS watcher.
func Watch(ctx context.Context, session Session, changed func(native bool)) {
	watcher, err := fsnotify.NewWatcher()
	if err == nil {
		defer watcher.Close()
	}
	var events <-chan fsnotify.Event
	var failures <-chan error
	var watched string
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	defer timer.Stop()
	var debounce <-chan time.Time
	add := func() {
		if watcher == nil || watched != "" {
			return
		}
		path, err := session.Logs()
		if err == nil && watcher.Add(path) == nil {
			watched, events, failures = path, watcher.Events, watcher.Errors
		}
	}
	add()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			add()
			changed(false)
		case e, ok := <-events:
			if !ok {
				events = nil
				continue
			}
			if e.Name == watched && e.Has(fsnotify.Remove|fsnotify.Rename) {
				watched = ""
			}
			if filepath.Base(e.Name) == "transcript.jsonl" && debounce == nil {
				timer.Reset(60 * time.Millisecond)
				debounce = timer.C
			}
		case _, ok := <-failures:
			if !ok {
				failures = nil
				continue
			}
			if watched != "" {
				_ = watcher.Remove(watched)
				watched = ""
			}
		case <-debounce:
			debounce = nil
			changed(true)
		}
	}
}
