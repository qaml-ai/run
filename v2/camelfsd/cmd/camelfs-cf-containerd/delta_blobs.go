package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"syscall"
)

// Delta blobs: a collected file of at least CollectOptions.BlobMinBytes does not travel inside the collect response
// (as base64 it would push the response past the Worker's 8 MiB read bound: one 7 MiB file is 9.3 MiB). The daemon
// keeps the exact bytes it collected, on the container's disk under the session's root-only state directory, and the
// Worker reads them in ranges with /delta_blob while it stages that chunk. They go when the delta is acked, when the
// session unmounts, or when newer chunks push them out (deltaBlobKeep): a commit never reads a chunk's blobs after
// it asked for the next chunk, and a blob that is gone is an error the Worker reports, never other bytes.

// deltaBlobKeep is how many collected chunks keep their blobs at once.
const deltaBlobKeep = 4

// deltaBlobRangeMax bounds one /delta_blob read: 6 MiB is 8 MiB of base64, the Worker's read bound.
const deltaBlobRangeMax = 6 << 20

var objectHashRE = regexp.MustCompile(`^[0-9a-f]{64}$`)

type deltaBlobStore struct {
	mu    sync.Mutex
	dir   string
	order []string                     // delta ids, oldest first
	files map[string]map[string]string // delta id -> object hash -> file
}

func newDeltaBlobStore(dir string) *deltaBlobStore {
	return &deltaBlobStore{dir: dir, files: make(map[string]map[string]string)}
}

// objectHash is the repository's content address of a file: sha256 of "blob <size>\0" and the bytes.
func objectHash(data []byte) string {
	h := sha256.New()
	h.Write([]byte("blob " + strconv.Itoa(len(data)) + "\x00"))
	h.Write(data)
	return hex.EncodeToString(h.Sum(nil))
}

// put keeps data for deltaID and returns its object hash.
func (s *deltaBlobStore) put(deltaID string, data []byte) (string, error) {
	hash := objectHash(data)
	s.mu.Lock()
	defer s.mu.Unlock()
	byHash, ok := s.files[deltaID]
	if !ok {
		byHash = make(map[string]string)
		s.files[deltaID] = byHash
		s.order = append(s.order, deltaID)
		for len(s.order) > deltaBlobKeep {
			s.dropLocked(s.order[0])
		}
	}
	if _, ok := byHash[hash]; ok {
		return hash, nil
	}
	dir := filepath.Join(s.dir, deltaID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	p := filepath.Join(dir, hash)
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return "", err
	}
	_, werr := f.Write(data)
	if err := f.Close(); werr == nil {
		werr = err
	}
	if werr != nil {
		_ = os.Remove(p)
		return "", werr
	}
	byHash[hash] = p
	return hash, nil
}

var errDeltaBlobUnknown = errors.New("delta blob unknown")

// read returns length bytes at offset of the blob, and the blob's size.
func (s *deltaBlobStore) read(deltaID, hash string, offset, length int64) ([]byte, int64, error) {
	s.mu.Lock()
	p, ok := s.files[deltaID][hash]
	s.mu.Unlock()
	if !ok {
		return nil, 0, errDeltaBlobUnknown
	}
	f, err := os.Open(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, errDeltaBlobUnknown // dropped meanwhile
		}
		return nil, 0, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, 0, err
	}
	size := info.Size()
	if offset < 0 || offset > size {
		return nil, size, fmt.Errorf("offset %d is outside the blob (%d bytes)", offset, size)
	}
	if length > size-offset {
		length = size - offset
	}
	buf := make([]byte, length)
	if _, err := f.ReadAt(buf, offset); err != nil && !errors.Is(err, io.EOF) {
		return nil, size, err
	}
	return buf, size, nil
}

func (s *deltaBlobStore) drop(ids []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, id := range ids {
		s.dropLocked(id)
	}
}

func (s *deltaBlobStore) dropLocked(id string) {
	if _, ok := s.files[id]; !ok {
		return
	}
	delete(s.files, id)
	for i, v := range s.order {
		if v == id {
			s.order = append(s.order[:i], s.order[i+1:]...)
			break
		}
	}
	_ = os.RemoveAll(filepath.Join(s.dir, id))
}

// deltaBlobs is the session's store, made on first use (sessions without blob collects never create the directory).
func (sess *vmSession) deltaBlobs() *deltaBlobStore {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.blobs == nil {
		sess.blobs = newDeltaBlobStore(filepath.Join(sess.baseDir, "state", "delta-blobs"))
	}
	return sess.blobs
}

func (d *daemonServer) handleDeltaBlob(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID       string `json:"vmId"`
		DeltaID    string `json:"deltaId"`
		ObjectHash string `json:"objectHash"`
		Offset     int64  `json:"offset"`
		Length     int64  `json:"length"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if !objectHashRE.MatchString(req.ObjectHash) || req.Length <= 0 || req.Length > deltaBlobRangeMax {
		writeErr(w, http.StatusBadRequest, "invalid_request", fmt.Sprintf("objectHash must be 64 hex digits and length 1..%d", deltaBlobRangeMax))
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	data, size, err := sess.deltaBlobs().read(req.DeltaID, req.ObjectHash, req.Offset, req.Length)
	if errors.Is(err, errDeltaBlobUnknown) {
		writeErr(w, http.StatusConflict, "delta_blob_unknown", "the collected file is no longer held; collect the workspace again")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "delta_blob_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"size": size, "offset": req.Offset, "base64": base64.StdEncoding.EncodeToString(data)})
}

// handleCheckDelta reports the paths of pending deltas that changed through the daemon (a file-tool write) since
// they were collected. The Worker leaves them out of the commit: the live workspace and the baseline already hold
// the newer bytes, and the newer write publishes them.
func (d *daemonServer) handleCheckDelta(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID     string   `json:"vmId"`
		DeltaIDs []string `json:"deltaIds"`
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
	stale, unknown := sess.fuse.StaleDeltaPaths(req.DeltaIDs)
	if stale == nil {
		stale = []string{}
	}
	if unknown == nil {
		unknown = []string{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"stale": stale, "unknown": unknown})
}
