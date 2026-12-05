package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
)

type blobTransportFunc func(*http.Request) (*http.Response, error)

func (f blobTransportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestBlobFetcherUsesFixedHostWithoutCredentials(t *testing.T) {
	hash := objectHash([]byte("owned blob"))
	calls := 0
	client := &http.Client{Transport: blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Method != http.MethodGet || r.URL.String() != "http://camelfs.internal/objects/"+hash {
			t.Fatalf("unexpected blob request: %s %s", r.Method, r.URL)
		}
		if len(r.Header) != 0 || r.URL.User != nil {
			t.Fatal("blob request contains credentials or caller headers")
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("owned blob")), Header: http.Header{}}, nil
	})}
	// Old fields are deliberately ignored; neither URL nor credentials are part
	// of the mount contract or the fetcher. Only the tree's content hash is used.
	var mount mountRequest
	if err := json.Unmarshal([]byte(`{"vmId":"vm-test","tree":[{"path":"file","hash":"`+hash+`"}],"blobBaseUrl":"https://attacker.invalid/steal","internalToken":"must-not-leave-daemon"}`), &mount); err != nil {
		t.Fatal(err)
	}
	fetcher := &httpBlobFetcher{client: client}
	got, err := fetcher.FetchBlob(context.Background(), mount.Tree[0].BlobHash)
	if err != nil || string(got) != "owned blob" || calls != 1 {
		t.Fatalf("fixed blob fetch failed: calls=%d error=%v", calls, err)
	}
}

func TestBlobFetcherRejectsPathInjection(t *testing.T) {
	client := &http.Client{Transport: blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		t.Fatal("invalid hash reached transport")
		return nil, nil
	})}
	fetcher := &httpBlobFetcher{client: client}
	for _, hash := range []string{"../admin", strings.Repeat("a", 63), strings.Repeat("z", 64), strings.Repeat("A", 64), strings.Repeat("a", 64) + "?lineage=other"} {
		if _, err := fetcher.FetchBlob(context.Background(), hash); err == nil {
			t.Fatal("invalid hash accepted")
		}
	}
}

func TestDaemonBlobClientDoesNotFollowRedirects(t *testing.T) {
	daemon := newDaemonServer(t.TempDir())
	calls := 0
	daemon.httpCli.Transport = blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: http.StatusFound, Header: http.Header{"Location": {"https://attacker.invalid/steal"}}, Body: io.NopCloser(strings.NewReader("redirect"))}, nil
	})
	_, err := (&httpBlobFetcher{client: daemon.httpCli}).FetchBlob(context.Background(), strings.Repeat("b", 64))
	if err == nil || calls != 1 {
		t.Fatalf("blob client followed redirect: calls=%d error=%v", calls, err)
	}
}

// Bytes that do not hash to the blob's address are fetched again and never served (the platform's interception
// once delivered a right-sized body with a region out of order).
func TestBlobFetcherVerifiesContentHash(t *testing.T) {
	good := []byte("the workspace file's real bytes")
	hash := objectHash(good)
	bodies := []string{"the workspace file's REAL bytes", string(good)}
	calls := 0
	client := &http.Client{Transport: blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		body := bodies[min(calls, len(bodies)-1)]
		calls++
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
	})}
	before := blobHashMismatches.Load()
	got, err := (&httpBlobFetcher{client: client}).FetchBlob(context.Background(), hash)
	if err != nil || string(got) != string(good) || calls != 2 {
		t.Fatalf("corrupted blob not refetched: calls=%d got=%q err=%v", calls, got, err)
	}
	if n := blobHashMismatches.Load() - before; n != 1 {
		t.Fatalf("mismatches counted %d, want 1", n)
	}

	calls = 0
	bodies = []string{"never the right bytes"}
	if got, err := (&httpBlobFetcher{client: client}).FetchBlob(context.Background(), hash); err == nil || got != nil || calls != blobFetchAttempts {
		t.Fatalf("corrupted blob served: calls=%d got=%q err=%v", calls, got, err)
	}
	if n := blobHashMismatches.Load() - before; n != 1+int64(blobFetchAttempts) {
		t.Fatalf("mismatches counted %d, want %d", n, 1+blobFetchAttempts)
	}
}

func blobBatchFrame(hash string, data []byte, served bool) []byte {
	head := make([]byte, 73)
	copy(head, hash)
	head[64] = '0'
	if served {
		head[64] = '1'
		binary.BigEndian.PutUint64(head[65:], uint64(len(data)))
		return append(head, data...)
	}
	return head
}

// The batch endpoint: one POST, a frame per hash; a blob whose bytes do not match its hash is left out (the caller
// fetches it alone), and an older Worker's 404 means no batch endpoint.
func TestBlobFetcherBatch(t *testing.T) {
	a, b, c := []byte("first blob"), []byte("second blob"), []byte("third blob")
	ha, hb, hc := objectHash(a), objectHash(b), objectHash(c)
	var body []byte
	body = append(body, blobBatchFrame(ha, a, true)...)
	body = append(body, blobBatchFrame(hb, nil, false)...)
	body = append(body, blobBatchFrame(hc, []byte("third BLOB"), true)...)
	client := &http.Client{Transport: blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodPost || r.URL.String() != "http://camelfs.internal/objects/batch" {
			t.Fatalf("unexpected batch request: %s %s", r.Method, r.URL)
		}
		var req struct{ Hashes []string }
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Hashes) != 3 {
			t.Fatalf("batch body: %v %v", req, err)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewReader(body)), Header: http.Header{"X-Camelfs-Blob-Batch": {"1"}}}, nil
	})}
	before := blobHashMismatches.Load()
	got, err := (&httpBlobFetcher{client: client}).FetchBlobs(context.Background(), []string{ha, hb, hc})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || string(got[ha]) != string(a) {
		t.Fatalf("batch served %v", got)
	}
	if n := blobHashMismatches.Load() - before; n != 1 {
		t.Fatalf("mismatches counted %d, want 1", n)
	}

	old := &http.Client{Transport: blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}}, nil
	})}
	if _, err := (&httpBlobFetcher{client: old}).FetchBlobs(context.Background(), []string{ha}); !errors.Is(err, cfcontainer.ErrBatchUnsupported) {
		t.Fatalf("an older Worker's 404 is %v, want ErrBatchUnsupported", err)
	}

	for name, answer := range map[string][]byte{
		"foreign hash": blobBatchFrame(objectHash([]byte("other")), []byte("other"), true),
		"truncated":    blobBatchFrame(ha, a, true)[:80],
	} {
		bad := &http.Client{Transport: blobTransportFunc(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewReader(answer)), Header: http.Header{"X-Camelfs-Blob-Batch": {"1"}}}, nil
		})}
		if _, err := (&httpBlobFetcher{client: bad}).FetchBlobs(context.Background(), []string{ha}); err == nil {
			t.Fatalf("%s: malformed batch accepted", name)
		}
	}
	if _, err := (&httpBlobFetcher{client: old}).FetchBlobs(context.Background(), []string{"../x"}); err == nil {
		t.Fatal("invalid hash accepted")
	}
}
