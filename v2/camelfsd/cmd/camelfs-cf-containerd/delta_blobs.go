package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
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

// blobUploadBaseURL is where the daemon sends a collected file's bytes for the Worker to store (the container DO's
// CamelfsBlobGateway, through the platform's outbound interception). A variable so tests can point it at a server.
var blobUploadBaseURL = "http://camelfs.internal/uploads"

// open returns the kept file of the blob and its size.
func (s *deltaBlobStore) open(deltaID, hash string) (*os.File, int64, error) {
	s.mu.Lock()
	p, ok := s.files[deltaID][hash]
	s.mu.Unlock()
	if !ok {
		return nil, 0, errDeltaBlobUnknown
	}
	f, err := os.Open(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, errDeltaBlobUnknown
		}
		return nil, 0, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	return f, info.Size(), nil
}

// handleDeltaBlobUpload sends one kept blob's raw bytes to the Worker's upload endpoint, which hashes them and stores
// them under their object hash only when they match (it never trusts the daemon's hash). The Worker names the blob
// and passes a one-time upload ticket it registered with the container DO; the tenant never sees the ticket. This
// replaces reading the blob in base64 ranges through /delta_blob, which a Worker without the endpoint still uses.
func (d *daemonServer) handleDeltaBlobUpload(w http.ResponseWriter, r *http.Request) {
	var req struct {
		VMID       string `json:"vmId"`
		DeltaID    string `json:"deltaId"`
		ObjectHash string `json:"objectHash"`
		Ticket     string `json:"ticket"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if !objectHashRE.MatchString(req.ObjectHash) || req.Ticket == "" || len(req.Ticket) > 256 {
		writeErr(w, http.StatusBadRequest, "invalid_request", "objectHash must be 64 hex digits and ticket is required")
		return
	}
	sess, ok := d.getSession(req.VMID)
	if !ok {
		writeErr(w, http.StatusGone, "vm_lost", "vm session not found")
		return
	}
	start := time.Now()
	f, size, err := sess.deltaBlobs().open(req.DeltaID, req.ObjectHash)
	if errors.Is(err, errDeltaBlobUnknown) {
		writeErr(w, http.StatusConflict, "delta_blob_unknown", "the collected file is no longer held; collect the workspace again")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "delta_blob_failed", err.Error())
		return
	}
	parts := 0
	var status int
	var lastErr error
	if size > blobPartBytes {
		// Past one part, the file goes as concurrent parts (one stream carries about 12 MB/s). A Worker without part
		// uploads, or a part upload that failed, falls back to the whole upload under the same ticket.
		var perr error
		parts, status, perr = d.uploadBlobParts(r.Context(), f, size, req.ObjectHash, req.Ticket)
		if perr != nil {
			parts = 0
			if status != http.StatusNotFound {
				log.Printf("camelfs: part upload of %s (%d bytes) failed, sending it whole: %v", req.ObjectHash, size, perr)
			}
		}
	}
	if parts == 0 {
		status, lastErr = d.uploadBlob(r.Context(), io.NewSectionReader(f, 0, size), size, req.ObjectHash, req.Ticket)
	}
	_ = f.Close()
	if lastErr == nil {
		writeJSON(w, http.StatusOK, map[string]any{"objectHash": req.ObjectHash, "size": size, "status": status, "parts": parts, "ms": time.Since(start).Milliseconds()})
		return
	}
	code := "blob_upload_failed"
	if status == http.StatusNotFound {
		code = "blob_upload_unsupported" // a container DO without the upload endpoint
	}
	writeErr(w, http.StatusBadGateway, code, fmt.Sprintf("upload of %d bytes answered %d: %v", size, status, lastErr))
}

// uploadBlob PUTs size bytes of body to the upload endpoint. It returns the HTTP status (0 when none arrived).
func (d *daemonServer) uploadBlob(ctx context.Context, body io.Reader, size int64, hash, ticket string) (int, error) {
	// The client's own 30 s bound is for small blob reads; an upload gets one scaled to its size (at least 1 MB/s).
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second+time.Duration(size/(1<<20))*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, blobUploadBaseURL+"/"+hash, body)
	if err != nil {
		return 0, err
	}
	req.ContentLength = size
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("X-Camelfs-Upload-Ticket", ticket)
	client := &http.Client{Transport: d.httpCli.Transport, CheckRedirect: d.httpCli.CheckRedirect}
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusCreated {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return resp.StatusCode, nil
	}
	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return resp.StatusCode, fmt.Errorf("%s", strings.TrimSpace(string(msg)))
}

// blobPartBytes is the part size of a part upload (the Worker's VERIFIED_BLOB_PART_BYTES, which it names when the
// upload begins); blobPartsInFlight how many parts go at once (its PART_UPLOAD_IN_FLIGHT).
const (
	blobPartBytes     = 8 << 20
	blobPartsInFlight = 4
	// blobPartBusyRetries: a part the container DO refused as busy (503: it holds too many parts) is sent again this
	// many times, blobPartBusyWait apart.
	blobPartBusyRetries = 100
	blobPartBusyWait    = 50 * time.Millisecond
)

// uploadBlobParts sends size bytes of f as concurrent parts: POST .../parts begins the upload (200: the object is
// stored already), PUT .../parts/<n> sends part n (answered once the Worker put and hashed it, so at most
// blobPartsInFlight parts are past the one being hashed), POST .../complete makes the object visible once the
// Worker verified every byte. It returns the parts sent (1 for an object already stored) and the last HTTP
// status; on failure it abandons the upload (DELETE .../parts) so the ticket can store the file whole.
func (d *daemonServer) uploadBlobParts(ctx context.Context, f *os.File, size int64, hash, ticket string) (int, int, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second+time.Duration(size/(1<<20))*time.Second)
	defer cancel()
	client := &http.Client{Transport: d.httpCli.Transport, CheckRedirect: d.httpCli.CheckRedirect}
	base := blobUploadBaseURL + "/" + hash
	call := func(method, url string, body io.Reader, length int64, header map[string]string) (int, string, error) {
		req, err := http.NewRequestWithContext(ctx, method, url, body)
		if err != nil {
			return 0, "", err
		}
		if body != nil {
			req.ContentLength = length
			req.Header.Set("Content-Type", "application/octet-stream")
		}
		req.Header.Set("X-Camelfs-Upload-Ticket", ticket)
		for k, v := range header {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			return 0, "", err
		}
		defer resp.Body.Close()
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return resp.StatusCode, strings.TrimSpace(string(msg)), nil
	}
	status, msg, err := call(http.MethodPost, base+"/parts", nil, 0, map[string]string{"X-Camelfs-Upload-Size": strconv.FormatInt(size, 10)})
	if err != nil {
		return 0, status, err
	}
	if status == http.StatusOK {
		return 1, status, nil // stored already
	}
	if status != http.StatusCreated {
		return 0, status, fmt.Errorf("begin answered %d: %s", status, msg)
	}
	var plan struct {
		PartBytes int64 `json:"partBytes"`
		Parts     int   `json:"parts"`
	}
	if err := json.Unmarshal([]byte(msg), &plan); err != nil || plan.PartBytes != blobPartBytes || int64(plan.Parts) != (size+blobPartBytes-1)/blobPartBytes {
		_, _, _ = call(http.MethodDelete, base+"/parts", nil, 0, nil)
		return 0, status, fmt.Errorf("begin answered an unexpected plan: %s", msg)
	}
	var (
		mu      sync.Mutex
		next    = 1
		failErr error
		failSt  int
		wg      sync.WaitGroup
	)
	for i := 0; i < blobPartsInFlight && i < plan.Parts; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				if failErr != nil || next > plan.Parts {
					mu.Unlock()
					return
				}
				n := next
				next++
				mu.Unlock()
				off := int64(n-1) * blobPartBytes
				length := min(blobPartBytes, size-off)
				var st int
				var m string
				var err error
				for try := 0; ; try++ {
					st, m, err = call(http.MethodPut, base+"/parts/"+strconv.Itoa(n), io.NewSectionReader(f, off, length), length, nil)
					if err != nil || st != http.StatusServiceUnavailable || try >= blobPartBusyRetries {
						break
					}
					select {
					case <-ctx.Done():
						err = ctx.Err()
					case <-time.After(blobPartBusyWait):
					}
					if err != nil {
						break
					}
				}
				if err == nil && st != http.StatusOK {
					err = fmt.Errorf("part %d answered %d: %s", n, st, m)
				}
				if err != nil {
					mu.Lock()
					if failErr == nil {
						failErr, failSt = err, st
					}
					mu.Unlock()
					cancel() // the parts still in flight fail too
					return
				}
			}
		}()
	}
	wg.Wait()
	if failErr != nil {
		// A fresh context: the upload's own was cancelled above.
		dctx, dcancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer dcancel()
		if req, err := http.NewRequestWithContext(dctx, http.MethodDelete, base+"/parts", nil); err == nil {
			req.Header.Set("X-Camelfs-Upload-Ticket", ticket)
			if resp, err := client.Do(req); err == nil {
				_ = resp.Body.Close()
			}
		}
		return 0, failSt, failErr
	}
	status, msg, err = call(http.MethodPost, base+"/complete", nil, 0, nil)
	if err != nil {
		return 0, status, err
	}
	if status != http.StatusOK && status != http.StatusCreated {
		return 0, status, fmt.Errorf("complete answered %d: %s", status, msg)
	}
	return plan.Parts, status, nil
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
