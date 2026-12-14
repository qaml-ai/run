package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"path"
	"syscall"
	"unicode/utf8"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/safepath"
)

const (
	tmpListEntries = 50_000 // listFiles default
	tmpListBytes   = 1 << 20
)

type tmpListEntry struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
	Kind string `json:"kind"`
}

type tmpListing struct {
	Entries   []tmpListEntry `json:"entries"`
	Truncated bool           `json:"truncated"`
}

func (d *daemonServer) handleTmpList(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID       string `json:"vmId"`
		Path       string `json:"path"`
		Recursive  bool   `json:"recursive"`
		MaxEntries int    `json:"maxEntries"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	if req.Path == "" {
		req.Path = "."
	}
	if !fs.ValidPath(req.Path) {
		writeErr(w, http.StatusBadRequest, "invalid_request", "invalid tmp path")
		return
	}
	root, err := safepath.OpenRoot(sess.tmpDir())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "tmp_list_failed", "cannot open tmp")
		return
	}
	defer root.Close()

	// Reopen every directory beneath the pinned root, even if bash replaces it
	// between reads. Count skipped names too so a directory of links is bounded.
	out := tmpListing{Entries: []tmpListEntry{}}
	envelope, _ := json.Marshal(out)
	remaining := tmpListBytes - len(envelope) - 1 // encoder newline
	left := tmpListEntries
	if req.MaxEntries > 0 {
		left = min(left, req.MaxEntries)
	}
	queue := []string{""}
walk:
	for len(queue) > 0 {
		dir := queue[0]
		queue = queue[1:]
		children, err := root.ReadDirLimit(path.Join(req.Path, dir), left+1)
		if err != nil {
			if dir != "" {
				out.Truncated = true
				continue
			}
			switch {
			case errors.Is(err, fs.ErrNotExist):
				writeErr(w, http.StatusNotFound, "not_found", "tmp directory not found")
			case errors.Is(err, syscall.ELOOP), errors.Is(err, syscall.ENOTDIR):
				writeErr(w, http.StatusBadRequest, "invalid_request", "invalid tmp directory")
			default:
				writeErr(w, http.StatusInternalServerError, "tmp_list_failed", "cannot list tmp directory")
			}
			return
		}
		for _, child := range children {
			if left == 0 {
				out.Truncated = true
				break walk
			}
			left--
			if !utf8.ValidString(child.Name()) || !(child.IsDir() || child.Type().IsRegular()) {
				continue
			}
			entry := tmpListEntry{Path: path.Join(dir, child.Name()), Kind: "file"}
			if child.IsDir() {
				entry.Kind = "directory"
				if req.Recursive {
					queue = append(queue, entry.Path)
				}
			} else {
				info, _ := child.Info() // safepath snapshots metadata in ReadDirLimit
				entry.Size = info.Size()
			}
			encoded, _ := json.Marshal(entry)
			remaining -= len(encoded) + 1 // comma, conservatively include the first
			if remaining < 0 {
				out.Truncated = true
				break walk
			}
			out.Entries = append(out.Entries, entry)
		}
	}
	writeJSON(w, http.StatusOK, out)
}
