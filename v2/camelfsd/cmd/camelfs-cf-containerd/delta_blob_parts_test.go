package main

import (
	"bytes"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// partGateway is the container DO's part-upload protocol in memory: POST .../parts, PUT .../parts/<n>,
// POST .../complete, DELETE .../parts, and the whole PUT. failPart makes that part answer 500 once; beginSt makes
// the begin answer that status; refuseComplete makes complete answer 422.
type partGateway struct {
	t              *testing.T
	mu             sync.Mutex
	hash           string
	size           int64
	parts          map[int][]byte
	whole          []byte
	stored         []byte
	begun          int
	aborted        int
	failPart       int
	inFlight       int32
	maxSeen        int32
	beginSt        int
	noParts        bool
	refuseComplete bool
	completeErr    bool  // complete fails in transport (no answer)
	partBytes      int64 // the plan's part size (0: blobPartBytes)
	planInFlight   int
}

func (g *partGateway) RoundTrip(r *http.Request) (*http.Response, error) {
	answer := func(code int, body string) (*http.Response, error) {
		return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
	}
	if r.Header.Get("X-Camelfs-Upload-Ticket") != "tkt" {
		return answer(403, "no ticket")
	}
	base := "/uploads/" + g.hash
	p := r.URL.Path
	switch {
	case r.Method == http.MethodPut && p == base:
		b, _ := io.ReadAll(r.Body)
		g.mu.Lock()
		g.whole, g.stored = b, b
		g.mu.Unlock()
		return answer(201, "stored")
	case g.noParts:
		return answer(404, "")
	case r.Method == http.MethodPost && p == base+"/parts":
		if r.Header.Get("X-Camelfs-Upload-Size") != strconv.FormatInt(g.size, 10) {
			return answer(403, "size")
		}
		g.mu.Lock()
		g.begun++
		g.parts = map[int][]byte{}
		g.mu.Unlock()
		if g.beginSt != 0 {
			return answer(g.beginSt, "busy")
		}
		pb := g.partBytes
		if pb == 0 {
			pb = blobPartBytes
		}
		inFlight := g.planInFlight
		if inFlight == 0 {
			inFlight = 4
		}
		n := (g.size + pb - 1) / pb
		return answer(201, `{"partBytes":`+strconv.FormatInt(pb, 10)+`,"parts":`+strconv.FormatInt(n, 10)+`,"inFlight":`+strconv.Itoa(inFlight)+`}`)
	case r.Method == http.MethodPut && strings.HasPrefix(p, base+"/parts/"):
		cur := atomic.AddInt32(&g.inFlight, 1)
		defer atomic.AddInt32(&g.inFlight, -1)
		for {
			m := atomic.LoadInt32(&g.maxSeen)
			if cur <= m || atomic.CompareAndSwapInt32(&g.maxSeen, m, cur) {
				break
			}
		}
		n, _ := strconv.Atoi(strings.TrimPrefix(p, base+"/parts/"))
		b, _ := io.ReadAll(r.Body)
		if int64(len(b)) != r.ContentLength {
			g.t.Errorf("part %d: %d bytes, Content-Length %d", n, len(b), r.ContentLength)
		}
		time.Sleep(5 * time.Millisecond) // let the other parts overlap
		g.mu.Lock()
		defer g.mu.Unlock()
		if n == g.failPart {
			g.failPart = 0
			return answer(500, "boom")
		}
		g.parts[n] = b
		return answer(200, "ok")
	case r.Method == http.MethodPost && p == base+"/complete":
		g.mu.Lock()
		defer g.mu.Unlock()
		if g.refuseComplete {
			return answer(422, "mismatch")
		}
		if g.completeErr {
			return nil, io.ErrUnexpectedEOF
		}
		var all []byte
		for i := 1; i <= len(g.parts); i++ {
			all = append(all, g.parts[i]...)
		}
		g.stored = all
		return answer(201, "stored")
	case r.Method == http.MethodDelete && p == base+"/parts":
		g.mu.Lock()
		g.aborted++
		g.mu.Unlock()
		return answer(200, "aborted")
	}
	return answer(404, "")
}

func bigBlob(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i*7 + i/4096)
	}
	return b
}

func TestDeltaBlobUploadSendsLargeFilesAsConcurrentParts(t *testing.T) {
	data := bigBlob(5*blobPartBytes + 12345)
	g := &partGateway{t: t, size: int64(len(data))}
	d, sess := uploadDaemon(t, g)
	hash, err := sess.deltaBlobs().put("dlt_1", data)
	if err != nil {
		t.Fatal(err)
	}
	g.hash = hash
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt"})
	if code != http.StatusOK || !strings.Contains(string(body), `"parts":6`) {
		t.Fatalf("upload: %d %s", code, body)
	}
	if !bytes.Equal(g.stored, data) || g.whole != nil || g.begun != 1 || g.aborted != 0 {
		t.Fatalf("stored equal=%v whole=%v begun=%d aborted=%d", bytes.Equal(g.stored, data), g.whole != nil, g.begun, g.aborted)
	}
	if g.maxSeen < 2 || g.maxSeen > blobPartsInFlight {
		t.Fatalf("parts in flight at once: %d (want 2..%d)", g.maxSeen, blobPartsInFlight)
	}
}

func TestDeltaBlobUploadFallsBackToWholeWithoutPartUploads(t *testing.T) {
	data := bigBlob(blobPartBytes + 1)
	g := &partGateway{t: t, size: int64(len(data)), noParts: true}
	d, sess := uploadDaemon(t, g)
	hash, _ := sess.deltaBlobs().put("dlt_1", data)
	g.hash = hash
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt"})
	if code != http.StatusOK || !bytes.Equal(g.whole, data) {
		t.Fatalf("upload: %d %s whole=%d", code, body, len(g.whole))
	}
}

func TestDeltaBlobUploadAbandonsAFailedPartUploadAndSendsWhole(t *testing.T) {
	data := bigBlob(3 * blobPartBytes)
	g := &partGateway{t: t, size: int64(len(data)), failPart: 2}
	d, sess := uploadDaemon(t, g)
	hash, _ := sess.deltaBlobs().put("dlt_1", data)
	g.hash = hash
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt"})
	if code != http.StatusOK || g.aborted != 1 || !bytes.Equal(g.whole, data) || !strings.Contains(string(body), `"parts":0`) {
		t.Fatalf("upload: %d %s aborted=%d whole=%d", code, body, g.aborted, len(g.whole))
	}
}

func TestDeltaBlobUploadOfAStoredObjectSendsNoParts(t *testing.T) {
	data := bigBlob(blobPartBytes + 1)
	var puts int32
	d, sess := uploadDaemon(t, blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method == http.MethodPut {
			atomic.AddInt32(&puts, 1)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("exists")), Header: http.Header{}}, nil
	}))
	hash, _ := sess.deltaBlobs().put("dlt_1", data)
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt"})
	if code != http.StatusOK || puts != 0 {
		t.Fatalf("upload: %d %s puts=%d", code, body, puts)
	}
}

func TestDeltaBlobUploadSendsWholeWhenAnotherPartUploadIsOpen(t *testing.T) {
	data := bigBlob(2*blobPartBytes + 1)
	g := &partGateway{t: t, size: int64(len(data)), beginSt: http.StatusServiceUnavailable}
	d, sess := uploadDaemon(t, g)
	hash, _ := sess.deltaBlobs().put("dlt_1", data)
	g.hash = hash
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt"})
	if code != http.StatusOK || !bytes.Equal(g.whole, data) || len(g.parts) != 0 {
		t.Fatalf("upload: %d %s whole=%d parts=%d", code, body, len(g.whole), len(g.parts))
	}
}

func TestDeltaBlobUploadAbandonsWhenCompleteIsRefused(t *testing.T) {
	data := bigBlob(2*blobPartBytes + 1)
	g := &partGateway{t: t, size: int64(len(data)), refuseComplete: true}
	d, sess := uploadDaemon(t, g)
	hash, _ := sess.deltaBlobs().put("dlt_1", data)
	g.hash = hash
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt"})
	if code != http.StatusOK || g.aborted != 1 || !bytes.Equal(g.whole, data) {
		t.Fatalf("upload: %d %s aborted=%d whole=%d", code, body, g.aborted, len(g.whole))
	}
}

func TestDeltaBlobUploadFollowsThePlansPartSizeAndWindow(t *testing.T) {
	for _, tc := range []struct {
		partBytes int64
		inFlight  int
		wantMax   int32
	}{
		{5 << 20, 2, 2},
		{16 << 20, 4, 4},
		{8 << 20, 1, 1},
	} {
		data := bigBlob(int(3*tc.partBytes + 77))
		g := &partGateway{t: t, size: int64(len(data)), partBytes: tc.partBytes, planInFlight: tc.inFlight}
		d, sess := uploadDaemon(t, g)
		hash, _ := sess.deltaBlobs().put("dlt_1", data)
		g.hash = hash
		code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt"})
		if code != http.StatusOK || !strings.Contains(string(body), `"parts":4`) || !bytes.Equal(g.stored, data) || g.whole != nil {
			t.Fatalf("partBytes %d: %d %s stored=%v whole=%v", tc.partBytes, code, body, bytes.Equal(g.stored, data), g.whole != nil)
		}
		if g.maxSeen > tc.wantMax {
			t.Fatalf("partBytes %d inFlight %d: %d parts in flight", tc.partBytes, tc.inFlight, g.maxSeen)
		}
	}
}

func TestDeltaBlobUploadRefusesAPlanOutsideItsBounds(t *testing.T) {
	data := bigBlob(3 * blobPartBytes)
	g := &partGateway{t: t, size: int64(len(data)), partBytes: 1 << 20}
	d, sess := uploadDaemon(t, g)
	hash, _ := sess.deltaBlobs().put("dlt_1", data)
	g.hash = hash
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt"})
	if code != http.StatusOK || g.aborted != 1 || !bytes.Equal(g.whole, data) || len(g.parts) != 0 {
		t.Fatalf("upload: %d %s aborted=%d whole=%d parts=%d", code, body, g.aborted, len(g.whole), len(g.parts))
	}
}

func TestDeltaBlobUploadAbandonsWhenCompleteFailsInTransport(t *testing.T) {
	data := bigBlob(2*blobPartBytes + 1)
	g := &partGateway{t: t, size: int64(len(data)), completeErr: true}
	d, sess := uploadDaemon(t, g)
	hash, _ := sess.deltaBlobs().put("dlt_1", data)
	g.hash = hash
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt"})
	if code != http.StatusOK || g.aborted != 1 || !bytes.Equal(g.whole, data) {
		t.Fatalf("upload: %d %s aborted=%d whole=%d", code, body, g.aborted, len(g.whole))
	}
}
