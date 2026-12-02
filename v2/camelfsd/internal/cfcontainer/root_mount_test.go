package cfcontainer

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// The root daemon mounts FUSE itself and never runs a mount helper: the image's programs are
// outside its trust boundary. A fusermount3 or fusermount first on PATH must never run.
func TestRootMountNeverRunsMountHelper(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root")
	}
	requireFuse(t)
	bin := t.TempDir()
	marker := filepath.Join(bin, "helper-ran")
	for _, name := range []string{"fusermount3", "fusermount"} {
		script := "#!/bin/sh\necho " + name + " >> " + marker + "\nexit 1\n"
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	store := newFakeBlobStore()
	data := []byte("root mount\n")
	manifest := []TreeEntry{{Path: "a.txt", Type: "file", Mode: 0o644, Size: uint64(len(data)), BlobHash: store.put(data)}}
	for _, ro := range []bool{false, true} {
		base := t.TempDir()
		sess, err := MountWithConfig(context.Background(), manifest, store, filepath.Join(base, "state"), filepath.Join(base, "ws"), MountConfig{ReadOnly: ro})
		if err != nil {
			t.Fatalf("root mount (readOnly=%v): %v", ro, err)
		}
		guardFuse(t, sess)
		if got, err := os.ReadFile(filepath.Join(base, "ws", "a.txt")); err != nil || string(got) != string(data) {
			t.Fatalf("read through root mount: %q, %v", got, err)
		}
		if err := sess.Close(); err != nil {
			t.Fatalf("close: %v", err)
		}
	}
	if ran, err := os.ReadFile(marker); err == nil {
		t.Fatalf("root mount ran an image mount helper: %s", ran)
	}
}
