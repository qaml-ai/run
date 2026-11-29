package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

type blobTransportFunc func(*http.Request) (*http.Response, error)

func (f blobTransportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestBlobFetcherUsesFixedHostWithoutCredentials(t *testing.T) {
	hash := strings.Repeat("a", 64)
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
