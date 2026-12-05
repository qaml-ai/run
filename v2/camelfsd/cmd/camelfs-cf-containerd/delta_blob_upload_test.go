package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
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
