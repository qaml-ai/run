package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// uploadDaemon is a daemon with one session (no mount: the upload reads only the session's blob store) whose blob
// client goes to transport.
func uploadDaemon(t *testing.T, transport http.RoundTripper) (*daemonServer, *vmSession) {
	t.Helper()
	d := newDaemonServer(t.TempDir())
	d.httpCli = &http.Client{Transport: transport}
	sess := &vmSession{vmID: "vm_up", baseDir: t.TempDir()}
	d.sessions["vm_up"] = sess
	return d, sess
}

func TestDeltaBlobUploadSendsTheKeptBytesWithTheTicket(t *testing.T) {
	data := bytes.Repeat([]byte("abc"), 700_000)
	var got []byte
	var gotTicket, gotURL string
	var gotLen int64
	d, sess := uploadDaemon(t, blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		gotURL, gotTicket, gotLen = r.URL.String(), r.Header.Get("X-Camelfs-Upload-Ticket"), r.ContentLength
		got, _ = io.ReadAll(r.Body)
		return &http.Response{StatusCode: http.StatusCreated, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}}, nil
	}))
	hash, err := sess.deltaBlobs().put("dlt_1", data)
	if err != nil {
		t.Fatal(err)
	}
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "tkt_secret"})
	if code != http.StatusOK {
		t.Fatalf("upload: %d %s", code, body)
	}
	if gotURL != "http://camelfs.internal/uploads/"+hash || gotTicket != "tkt_secret" || gotLen != int64(len(data)) || !bytes.Equal(got, data) {
		t.Fatalf("upload request: url=%s ticket=%q len=%d bytes equal=%v", gotURL, gotTicket, gotLen, bytes.Equal(got, data))
	}
	var res struct {
		Size int64 `json:"size"`
	}
	_ = json.Unmarshal(body, &res)
	if res.Size != int64(len(data)) {
		t.Fatalf("answer = %s", body)
	}
}

// The gateway refuses bytes that do not hash to the object (422): they are sent again, at most blobUploadAttempts
// times. A refused ticket or a gateway without the endpoint is final, and named so the Worker can fall back.
func TestDeltaBlobUploadRetriesOnlyMismatchedBytes(t *testing.T) {
	for _, tc := range []struct {
		name     string
		statuses []int
		wantCode int
		wantErr  string
		wantHits int
	}{
		{"mismatch then ok", []int{422, 201}, http.StatusOK, "", 2},
		{"mismatch every time", []int{422, 422, 422, 201}, http.StatusBadGateway, "blob_upload_failed", blobUploadAttempts},
		{"ticket refused", []int{403, 201}, http.StatusBadGateway, "blob_upload_failed", 1},
		{"old container DO", []int{404}, http.StatusBadGateway, "blob_upload_unsupported", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hits := 0
			d, sess := uploadDaemon(t, blobTransportFunc(func(r *http.Request) (*http.Response, error) {
				_, _ = io.Copy(io.Discard, r.Body)
				status := tc.statuses[hits]
				hits++
				return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader("why")), Header: http.Header{}}, nil
			}))
			hash, err := sess.deltaBlobs().put("dlt_1", []byte("payload"))
			if err != nil {
				t.Fatal(err)
			}
			code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_1", "objectHash": hash, "ticket": "t"})
			if code != tc.wantCode || hits != tc.wantHits || (tc.wantErr != "" && !strings.Contains(string(body), tc.wantErr)) {
				t.Fatalf("code=%d hits=%d body=%s", code, hits, body)
			}
		})
	}
}

func TestDeltaBlobUploadOfAnUnknownBlobIsAConflict(t *testing.T) {
	d, _ := uploadDaemon(t, blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		t.Fatal("nothing to upload")
		return nil, nil
	}))
	code, body := rawCall(t, d.handleDeltaBlobUpload, "/delta_blob_upload", map[string]any{"vmId": "vm_up", "deltaId": "dlt_x", "objectHash": strings.Repeat("a", 64), "ticket": "t"})
	if code != http.StatusConflict || !strings.Contains(string(body), "delta_blob_unknown") {
		t.Fatalf("code=%d body=%s", code, body)
	}
}

func TestBinaryDeltaFramingCarriesRawBytes(t *testing.T) {
	a, b := []byte("first file"), bytes.Repeat([]byte{0, 255, 7}, 1000)
	offA, lenA, offB, lenB := int64(0), int64(len(a)), int64(len(a)), int64(len(b))
	out := map[string]any{
		"puts": []map[string]any{
			{"path": "a.txt", "mode": 0o644, "offset": offA, "length": lenA},
			{"path": "b.bin", "mode": 0o644, "offset": offB, "length": lenB},
		},
		"deletes": []string{"gone"},
		"deltaId": "dlt_1",
	}
	rec := httptest.NewRecorder()
	writeBinaryDelta(rec, out, [][]byte{a, b})
	body := rec.Body.Bytes()
	if rec.Header().Get("Content-Type") != binaryDeltaContentType || rec.Header().Get("Content-Length") != strconv.Itoa(len(body)) {
		t.Fatalf("headers: %v", rec.Header())
	}
	n := int(binary.BigEndian.Uint32(body[:4]))
	var header struct {
		Puts []struct {
			Path   string `json:"path"`
			Offset int64  `json:"offset"`
			Length int64  `json:"length"`
		} `json:"puts"`
		DeltaID string `json:"deltaId"`
	}
	if err := json.Unmarshal(body[4:4+n], &header); err != nil {
		t.Fatal(err)
	}
	data := body[4+n:]
	if header.DeltaID != "dlt_1" || len(header.Puts) != 2 || len(data) != len(a)+len(b) {
		t.Fatalf("header=%+v data=%d", header, len(data))
	}
	for i, want := range [][]byte{a, b} {
		p := header.Puts[i]
		if !bytes.Equal(data[p.Offset:p.Offset+p.Length], want) {
			t.Fatalf("put %s bytes differ", p.Path)
		}
	}
}

// One batch call uploads every listed blob with its own ticket, in parallel, and answers each one's outcome: a blob no
// longer held is delta_blob_unknown, bytes refused once (422) are sent again, and a gateway without the endpoint is
// blob_upload_unsupported.
func TestDeltaBlobUploadBatchUploadsEachWithItsTicket(t *testing.T) {
	var mu sync.Mutex
	got := map[string]string{} // ticket -> bytes
	refusedOnce := false
	d, sess := uploadDaemon(t, blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		ticket := r.Header.Get("X-Camelfs-Upload-Ticket")
		if ticket == "t_old" {
			return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}}, nil
		}
		if ticket == "t_b" && !refusedOnce {
			refusedOnce = true
			return &http.Response{StatusCode: http.StatusUnprocessableEntity, Body: io.NopCloser(strings.NewReader("mismatch")), Header: http.Header{}}, nil
		}
		got[ticket] = string(b)
		return &http.Response{StatusCode: http.StatusCreated, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}}, nil
	}))
	ha, _ := sess.deltaBlobs().put("dlt_1", []byte("alpha"))
	hb, _ := sess.deltaBlobs().put("dlt_1", []byte("bravo"))
	hc, _ := sess.deltaBlobs().put("dlt_2", []byte("charlie"))
	code, body := rawCall(t, d.handleDeltaBlobUploadBatch, "/delta_blob_upload_batch", map[string]any{"vmId": "vm_up", "items": []map[string]any{
		{"deltaId": "dlt_1", "objectHash": ha, "ticket": "t_a"},
		{"deltaId": "dlt_1", "objectHash": hb, "ticket": "t_b"},
		{"deltaId": "dlt_9", "objectHash": hc, "ticket": "t_c"},
		{"deltaId": "dlt_2", "objectHash": hc, "ticket": "t_old"},
	}})
	if code != http.StatusOK {
		t.Fatalf("batch: %d %s", code, body)
	}
	var res struct {
		Results []struct {
			ObjectHash string `json:"objectHash"`
			OK         bool   `json:"ok"`
			Code       string `json:"code"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &res); err != nil || len(res.Results) != 4 {
		t.Fatalf("answer = %s", body)
	}
	want := []struct {
		ok   bool
		code string
	}{{true, ""}, {true, ""}, {false, "delta_blob_unknown"}, {false, "blob_upload_unsupported"}}
	for i, w := range want {
		if res.Results[i].OK != w.ok || res.Results[i].Code != w.code {
			t.Fatalf("result %d = %+v, want ok=%v code=%q", i, res.Results[i], w.ok, w.code)
		}
	}
	if got["t_a"] != "alpha" || got["t_b"] != "bravo" {
		t.Fatalf("uploaded = %v", got)
	}
}
