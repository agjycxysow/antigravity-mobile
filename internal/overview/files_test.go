package overview

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/agjycxysow/antigravity-mobile/internal/store"
)

func TestArtifactConfinement(t *testing.T) {
	root := t.TempDir()
	brain := filepath.Join(root, "brain")
	s := Session{brain, "test-session"}
	if err := os.MkdirAll(filepath.Join(brain, s.ID), 0700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "notes.md")
	if err := os.WriteFile(outside, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(brain, s.ID, "alias.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, filepath.Join(brain, "linked-session")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, filepath.Join(brain, s.ID, "uploads")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../notes.md", "..%2Fnotes.md", "/notes.md", `..\notes.md`, "alias.md"} {
		if _, err := s.Artifact(name); !errors.Is(err, store.ErrPath) {
			t.Errorf("%q: %v", name, err)
		}
	}
	if _, err := (Session{brain, "linked-session"}).Artifact("notes.md"); !errors.Is(err, store.ErrPath) {
		t.Fatalf("Linked session: %v", err)
	}
	if _, err := s.Save("picture", "image/png", "iVBORw=="); !errors.Is(err, store.ErrPath) {
		t.Fatalf("Linked uploads: %v", err)
	}
	if err := os.WriteFile(filepath.Join(brain, s.ID, "safe.md"), []byte("inside"), 0600); err != nil {
		t.Fatal(err)
	}
	b, err := s.Artifact("safe.md")
	if err != nil || string(b) != "inside" {
		t.Fatalf("Local file: %q, %v", b, err)
	}
}
