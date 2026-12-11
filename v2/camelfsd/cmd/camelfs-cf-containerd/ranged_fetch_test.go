package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/qaml-ai/camelrun-next/camelfsd/internal/cfcontainer"
)

func TestRangedFetcherIndexAndRanges(t *testing.T) {
	data := []byte("0123456789abcdefghij")
	hash := objectHash(data)
	var seen []string
	client := &http.Client{Transport: blobTransportFunc(func(r *http.Request) (*http.Response, error) {
		seen = append(seen, r.Method+" "+r.URL.String()+" "+r.Header.Get("Range"))
		resp := &http.Response{Header: http.Header{}, Body: io.NopCloser(strings.NewReader(""))}
		switch {
		case r.URL.Path == "/objects/"+hash+"/chunks":
			resp.StatusCode = http.StatusOK
			resp.Body = io.NopCloser(strings.NewReader(`{"v":1,"hash":"` + hash + `","size":20,"chunkBytes":4096,"chunks":["` + strings.Repeat("a", 64) + `"]}`))
		case r.URL.Path == "/objects/"+hash && r.Header.Get("Range") == "bytes=5-9":
			resp.StatusCode = http.StatusPartialContent
			resp.Header.Set("Content-Range", "bytes 5-9/20")
			resp.Body = io.NopCloser(strings.NewReader(string(data[5:10])))
		case r.URL.Path == "/objects/"+hash && r.Header.Get("Range") == "bytes=0-3":
			// An older Worker ignores Range and answers the whole blob.
			resp.StatusCode = http.StatusOK
			resp.Body = io.NopCloser(strings.NewReader(string(data)))
		case r.URL.Path == "/objects/"+hash && r.Header.Get("Range") == "bytes=10-19":
			// A range answer for other bytes.
			resp.StatusCode = http.StatusPartialContent
			resp.Header.Set("Content-Range", "bytes 0-9/20")
			resp.Body = io.NopCloser(strings.NewReader(string(data[:10])))
		case r.URL.Path == "/objects/"+hash && r.Header.Get("Range") == "bytes=1-8":
			// A short body.
			resp.StatusCode = http.StatusPartialContent
			resp.Header.Set("Content-Range", "bytes 1-8/20")
			resp.Body = io.NopCloser(strings.NewReader("123"))
		default:
			resp.StatusCode = http.StatusNotFound
		}
		return resp, nil
	})}
	f := &httpBlobFetcher{client: client}
	ix, err := f.FetchChunkIndex(context.Background(), hash)
	if err != nil || ix.Version != 1 || ix.Hash != hash || ix.Size != 20 || len(ix.Chunks) != 1 {
		t.Fatalf("index %+v, %v", ix, err)
	}
	if _, err := f.FetchChunkIndex(context.Background(), objectHash([]byte("other"))); !errors.Is(err, cfcontainer.ErrNoChunkIndex) {
		t.Fatalf("a 404 index: %v, want ErrNoChunkIndex", err)
	}
	got, err := f.FetchRange(context.Background(), hash, 5, 5)
	if err != nil || string(got) != "56789" {
		t.Fatalf("range %q, %v", got, err)
	}
	for _, c := range []struct{ off, n int64 }{{0, 4}, {10, 10}, {1, 8}} {
		if _, err := f.FetchRange(context.Background(), hash, c.off, c.n); err == nil {
			t.Fatalf("range %d+%d: a wrong answer was accepted", c.off, c.n)
		}
	}
	for _, bad := range []string{"../x", strings.Repeat("A", 64)} {
		if _, err := f.FetchChunkIndex(context.Background(), bad); err == nil {
			t.Fatal("invalid hash accepted")
		}
		if _, err := f.FetchRange(context.Background(), bad, 0, 1); err == nil {
			t.Fatal("invalid hash accepted")
		}
	}
	if !strings.HasPrefix(seen[0], "GET http://camelfs.internal/objects/"+hash+"/chunks") {
		t.Fatalf("index request %q", seen[0])
	}
}

func TestValidHashCases(t *testing.T) {
	good := strings.Repeat("09af", 16)
	if !validHash(good) {
		t.Fatalf("validHash(%q) = false, want true", good)
	}
	for _, bad := range []string{
		"",
		strings.Repeat("a", 63),
		strings.Repeat("a", 65),
		strings.Repeat("A", 64),
		strings.Repeat("g", 64),
		"0123/" + strings.Repeat("a", 59),
	} {
		if validHash(bad) {
			t.Fatalf("validHash(%q) = true, want false", bad)
		}
	}
}

func BenchmarkValidHash(b *testing.B) {
	good := strings.Repeat("0123456789abcdef", 4)
	b.ReportAllocs()
	for b.Loop() {
		if !validHash(good) {
			b.Fatal("unexpected")
		}
	}
}
