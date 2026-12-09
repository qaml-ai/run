package main

import (
	"bytes"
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

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
	"golang.org/x/sys/unix"
)

// Delta blobs: a collected file of at least CollectOptions.BlobMinBytes does not travel inside the collect response
// (as base64 it would push the response past the Worker's 8 MiB read bound: one 7 MiB file is 9.3 MiB). The daemon
// keeps the exact bytes it collected, on the container's disk under the session's root-only state directory, and the
// Worker reads them in ranges with /delta_blob (or has them uploaded, /delta_blob_upload) while it stages that chunk.
// They go when the delta is acked, when the session unmounts, or when newer chunks push them out (deltaBlobKeep,
// deltaBlobKeepBytes): the Worker reads a chunk's blobs before it asks for the next chunk, and a blob that is gone is
// an error the Worker reports, never other bytes.
//
// A workspace whose writable layer is on the same disk can fill it. So that a full workspace still checkpoints, a
// blob the disk has no room for (ENOSPC) first pushes out the older chunks, then takes the room the session reserved
// at mount (deltaBlobReserveBytes, reserve), and last stays in memory, the bytes the collect already read
// (deltaBlobMemMax).

// deltaBlobKeep is how many collected chunks keep their blobs at once.
const deltaBlobKeep = 4

// deltaBlobKeepBytes, deltaBlobReserveBytes and deltaBlobMemMax are variables for tests only.

// deltaBlobKeepBytes bounds the bytes all kept chunks hold: older chunks go before a blob that would pass it (the
// newest chunk is never pushed out). Two chunks of one largest file, where four would hold 2 GiB.
var deltaBlobKeepBytes = 2 * cfcontainer.MaxDeltaFileBytes

// deltaBlobReserveBytes is the room a disk-backed workspace's session holds on the disk for the blobs of one chunk:
// one largest file, or a chunk of smaller ones (the Worker's 64 MiB maxBlobBytes).
var deltaBlobReserveBytes = cfcontainer.MaxDeltaFileBytes + 64<<20

// deltaBlobMemMax bounds the blobs kept in memory when the disk has no room left even after the reserve.
var deltaBlobMemMax = cfcontainer.MaxDeltaFileBytes

// deltaBlobRangeMax bounds one /delta_blob read: 6 MiB is 8 MiB of base64, the Worker's read bound.
const deltaBlobRangeMax = 6 << 20

var objectHashRE = regexp.MustCompile(`^[0-9a-f]{64}$`)

// keptBlob is one blob: a file under dir, or (no room on the disk) its bytes.
type keptBlob struct {
	path string
	data []byte
	size int64
}

type deltaBlobStore struct {
	mu         sync.Mutex
	dir        string
	order      []string                        // delta ids, oldest first
	files      map[string]map[string]*keptBlob // delta id -> object hash -> blob
	chunkBytes map[string]int64
	bytes      int64 // every kept blob
	memBytes   int64 // the blobs kept in memory
	// reservePath: the file holding deltaBlobReserveBytes of the disk ("" without a reserve); reserved: it is held.
	reservePath string
	reserved    bool
	// seq numbers every collected chunk (blobs or not) in collect order (collected), so that an ack can tell which
	// kept chunks were collected before the acked ones (dropAcked). Delta ids are random.
	seq     map[string]uint64
	nextSeq uint64
}

// deltaSeqMax bounds seq: chunks never acked (a one-shot client, a failed checkpoint) are forgotten oldest first.
const deltaSeqMax = 1024

func newDeltaBlobStore(dir string) *deltaBlobStore {
	return &deltaBlobStore{dir: dir, files: make(map[string]map[string]*keptBlob), chunkBytes: make(map[string]int64),
		seq: make(map[string]uint64)}
}

// collected records that the chunk deltaID was collected now, before any of its blobs is kept.
func (s *deltaBlobStore) collected(deltaID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.collectedLocked(deltaID)
}

func (s *deltaBlobStore) collectedLocked(deltaID string) {
	if _, ok := s.seq[deltaID]; ok {
		return
	}
	s.nextSeq++
	s.seq[deltaID] = s.nextSeq
	if len(s.seq) > deltaSeqMax {
		oldest, min := "", uint64(0)
		for id, n := range s.seq {
			if oldest == "" || n < min {
				oldest, min = id, n
			}
		}
		delete(s.seq, oldest)
	}
}

// objectHash is the repository's content address of a file: sha256 of "blob <size>\0" and the bytes.
func objectHash(data []byte) string {
	h := sha256.New()
	h.Write([]byte("blob " + strconv.Itoa(len(data)) + "\x00"))
	h.Write(data)
	return hex.EncodeToString(h.Sum(nil))
}

// put keeps data for deltaID and returns its object hash. On an error nothing of data is kept, and deltaID is in the
// store only if an earlier blob of it was.
func (s *deltaBlobStore) put(deltaID string, data []byte) (string, error) {
	hash := objectHash(data)
	size := int64(len(data))
	s.mu.Lock()
	defer s.mu.Unlock()
	byHash, known := s.files[deltaID]
	if _, ok := byHash[hash]; ok {
		return hash, nil
	}
	s.collectedLocked(deltaID)
	// Only a blob that was kept pushes older chunks out (a failed put changes nothing kept before it). A full disk
	// makes room inside keepLocked.
	kb, err := s.keepLocked(deltaID, hash, data)
	if err != nil {
		return "", err
	}
	if !known {
		byHash = make(map[string]*keptBlob)
		s.files[deltaID] = byHash
		s.order = append(s.order, deltaID)
	}
	byHash[hash] = kb
	s.chunkBytes[deltaID] += size
	s.bytes += size
	// Older chunks go: the Worker read them before it asked for this one. At most deltaBlobKeep chunks and
	// deltaBlobKeepBytes, and never the chunk being kept.
	for len(s.order) > 1 && s.order[0] != deltaID && (len(s.order) > deltaBlobKeep || s.bytes > deltaBlobKeepBytes) {
		s.dropLocked(s.order[0])
	}
	return hash, nil
}

func isNoSpace(err error) bool {
	return errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT)
}

// keepLocked stores one blob: on the disk, or, when the disk is full, in the room the older chunks and the reserve
// held, or in memory.
func (s *deltaBlobStore) keepLocked(deltaID, hash string, data []byte) (*keptBlob, error) {
	p, err := s.writeLocked(deltaID, hash, data)
	if err == nil || !isNoSpace(err) {
		return &keptBlob{path: p, size: int64(len(data))}, err
	}
	for _, id := range append([]string(nil), s.order...) {
		if id != deltaID {
			s.dropLocked(id)
		}
	}
	if p, err = s.writeLocked(deltaID, hash, data); err == nil || !isNoSpace(err) {
		return &keptBlob{path: p, size: int64(len(data))}, err
	}
	if s.reserved {
		_ = os.Remove(s.reservePath)
		s.reserved = false
		log.Printf(`{"event":"camelfs_delta_blob_reserve_used","bytes":%d}`, len(data))
		if p, err = s.writeLocked(deltaID, hash, data); err == nil || !isNoSpace(err) {
			return &keptBlob{path: p, size: int64(len(data))}, err
		}
	}
	if s.memBytes+int64(len(data)) <= deltaBlobMemMax {
		s.memBytes += int64(len(data))
		log.Printf(`{"event":"camelfs_delta_blob_in_memory","bytes":%d}`, len(data))
		return &keptBlob{data: data, size: int64(len(data))}, nil
	}
	return nil, err
}

func (s *deltaBlobStore) writeLocked(deltaID, hash string, data []byte) (string, error) {
	dir := filepath.Join(s.dir, deltaID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	p := filepath.Join(dir, hash)
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err == nil {
		_, err = f.Write(data)
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err == nil {
			return p, nil
		}
		_ = os.Remove(p)
	}
	_ = os.Remove(dir) // the chunk's directory, when this was to be its first blob (only an empty one goes)
	return "", err
}

// reserve holds deltaBlobReserveBytes of the disk for this session's blobs (best effort: a disk without that room
// keeps none), and holds it again once no blob is kept.
func (s *deltaBlobStore) reserve() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reservePath = filepath.Join(filepath.Dir(s.dir), "delta-blob-reserve")
	s.reserveLocked()
}

func (s *deltaBlobStore) reserveLocked() {
	if s.reservePath == "" || s.reserved {
		return
	}
	f, err := os.OpenFile(s.reservePath, os.O_WRONLY|os.O_CREATE|syscall.O_NOFOLLOW, 0o600)
	if err == nil {
		err = unix.Fallocate(int(f.Fd()), 0, 0, deltaBlobReserveBytes)
		_ = f.Close()
	}
	if err != nil {
		_ = os.Remove(s.reservePath)
		log.Printf(`{"event":"camelfs_delta_blob_reserve_failed","error":%q}`, err.Error())
		return
	}
	s.reserved = true
}

var errDeltaBlobUnknown = errors.New("delta blob unknown")

func (s *deltaBlobStore) get(deltaID, hash string) (*keptBlob, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	kb, ok := s.files[deltaID][hash]
	return kb, ok
}

// read returns length bytes at offset of the blob, and the blob's size.
func (s *deltaBlobStore) read(deltaID, hash string, offset, length int64) ([]byte, int64, error) {
	r, size, err := s.open(deltaID, hash)
	if err != nil {
		return nil, 0, err
	}
	defer r.Close()
	if offset < 0 || offset > size {
		return nil, size, fmt.Errorf("offset %d is outside the blob (%d bytes)", offset, size)
	}
	if length > size-offset {
		length = size - offset
	}
	buf := make([]byte, length)
	if _, err := r.ReadAt(buf, offset); err != nil && !errors.Is(err, io.EOF) {
		return nil, size, err
	}
	return buf, size, nil
}

// dropAcked drops the chunks the Worker acked, and every chunk collected before the last of them: the Worker stages
// a VM's chunks in collect order and never reads a chunk older than one it acked. That includes a chunk it collected
// ahead and then left for the next batch (lineage-do.ts collectWorkspaceDelta), which is never acked itself: the next
// batch's ack lets it go, even when that batch kept no blob. With nothing kept the reserve is held again.
func (s *deltaBlobStore) dropAcked(ids []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var last uint64
	for _, id := range ids {
		if n, ok := s.seq[id]; ok && n > last {
			last = n
		}
	}
	for _, id := range ids {
		s.dropLocked(id)
	}
	if last > 0 {
		for _, id := range append([]string(nil), s.order...) {
			if n, ok := s.seq[id]; ok && n <= last {
				s.dropLocked(id)
			}
		}
		for id, n := range s.seq {
			if n <= last {
				delete(s.seq, id)
			}
		}
	}
	if len(s.order) == 0 {
		s.reserveLocked()
	}
}

// drop drops the chunks ids (an error's cleanup: nothing older goes).
func (s *deltaBlobStore) drop(ids []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, id := range ids {
		s.dropLocked(id)
	}
	if len(s.order) == 0 {
		s.reserveLocked() // the blobs the reserve gave room to are gone
	}
}

func (s *deltaBlobStore) dropLocked(id string) {
	byHash, ok := s.files[id]
	if !ok {
		return
	}
	for _, kb := range byHash {
		if kb.data != nil {
			s.memBytes -= kb.size
		}
	}
	s.bytes -= s.chunkBytes[id]
	delete(s.chunkBytes, id)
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

// blobReader is a kept blob, open for reading.
type blobReader interface {
	io.Reader
	io.ReaderAt
	io.Closer
}

type memBlob struct{ *bytes.Reader }

func (memBlob) Close() error { return nil }

// open returns the kept blob and its size.
func (s *deltaBlobStore) open(deltaID, hash string) (blobReader, int64, error) {
	kb, ok := s.get(deltaID, hash)
	if !ok {
		return nil, 0, errDeltaBlobUnknown
	}
	if kb.data != nil {
		return memBlob{bytes.NewReader(kb.data)}, kb.size, nil
	}
	f, err := os.Open(kb.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, 0, errDeltaBlobUnknown // dropped meanwhile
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
			if status != http.StatusNotFound && status != http.StatusServiceUnavailable { // no part uploads / another is open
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

// blobPartBytes is the part size of a part upload (the Worker's VERIFIED_BLOB_PART_BYTES): files past it go as
// parts. blobPartsInFlight is how many parts go at once (the Worker's PART_UPLOAD_IN_FLIGHT, which bounds it too).
// The Worker names both when the upload begins; the daemon takes a part size within blobPartMin..blobPartMax.
const (
	blobPartBytes     = 8 << 20
	blobPartsInFlight = 4
	blobPartMin       = 5 << 20 // R2's smallest part but the last
	blobPartMax       = 16 << 20
)

// uploadBlobParts sends size bytes of f as concurrent parts: POST .../parts begins the upload (200: the object is
// stored already), PUT .../parts/<n> sends part n (answered once the Worker put and hashed it, so no part is more than
// the window past the one being hashed), POST .../complete makes the object visible once the Worker verified every
// byte. It returns the parts sent (1 for an object already stored) and the last HTTP status. Any refusal is final
// (the caller sends the file whole); after the upload began, a failure abandons it (DELETE .../parts) first.
func (d *daemonServer) uploadBlobParts(ctx context.Context, f io.ReaderAt, size int64, hash, ticket string) (int, int, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second+time.Duration(size/(1<<20))*time.Second)
	defer cancel()
	client := &http.Client{Transport: d.httpCli.Transport, CheckRedirect: d.httpCli.CheckRedirect}
	base := blobUploadBaseURL + "/" + hash
	call := func(ctx context.Context, method, url string, body io.Reader, length int64, header map[string]string) (int, string, error) {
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
	abandon := func() {
		// A fresh context: the upload's own may be cancelled or past its deadline.
		dctx, dcancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer dcancel()
		_, _, _ = call(dctx, http.MethodDelete, base+"/parts", nil, 0, nil)
	}
	status, msg, err := call(ctx, http.MethodPost, base+"/parts", nil, 0, map[string]string{"X-Camelfs-Upload-Size": strconv.FormatInt(size, 10)})
	if err != nil {
		abandon() // the begin may have reached the Worker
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
		InFlight  int   `json:"inFlight"`
	}
	if err := json.Unmarshal([]byte(msg), &plan); err != nil || plan.PartBytes < blobPartMin || plan.PartBytes > blobPartMax ||
		int64(plan.Parts) != (size+plan.PartBytes-1)/plan.PartBytes {
		abandon()
		return 0, status, fmt.Errorf("begin answered an unexpected plan: %s", msg)
	}
	workers := blobPartsInFlight
	if plan.InFlight > 0 && plan.InFlight < workers {
		workers = plan.InFlight
	}
	var (
		mu      sync.Mutex
		next    = 1
		failErr error
		failSt  int
		wg      sync.WaitGroup
	)
	for i := 0; i < workers && i < plan.Parts; i++ {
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
				off := int64(n-1) * plan.PartBytes
				length := min(plan.PartBytes, size-off)
				st, m, err := call(ctx, http.MethodPut, base+"/parts/"+strconv.Itoa(n), io.NewSectionReader(f, off, length), length, nil)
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
		abandon()
		return 0, failSt, failErr
	}
	status, msg, err = call(ctx, http.MethodPost, base+"/complete", nil, 0, nil)
	if err == nil && status != http.StatusOK && status != http.StatusCreated {
		err = fmt.Errorf("complete answered %d: %s", status, msg)
	}
	if err != nil {
		abandon()
		return 0, status, err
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
