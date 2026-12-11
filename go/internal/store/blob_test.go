package store_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/qaml-ai/run/go/internal/store"
)

func runObjectStoreSuite(t *testing.T, s store.ObjectStore) {
	t.Helper()
	ctx := context.Background()

	meta, err := s.Put(ctx, "agents/a1/blob.txt", []byte("hello world"), "text/plain")
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if meta.Size != 11 || meta.ETag == "" {
		t.Fatalf("unexpected Put meta: %+v", meta)
	}

	got, getMeta, err := s.Get(ctx, "agents/a1/blob.txt")
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if string(got) != "hello world" || getMeta.ETag != meta.ETag {
		t.Fatalf("Get mismatch: %q %+v", got, getMeta)
	}

	headMeta, err := s.Head(ctx, "agents/a1/blob.txt")
	if err != nil {
		t.Fatalf("Head: %v", err)
	}
	if headMeta.Size != 11 || headMeta.ETag != meta.ETag {
		t.Fatalf("Head mismatch: %+v", headMeta)
	}

	rc, _, err := s.GetRange(ctx, "agents/a1/blob.txt", 6, 5)
	if err != nil {
		t.Fatalf("GetRange: %v", err)
	}
	part, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil {
		t.Fatalf("ReadAll range: %v", err)
	}
	if string(part) != "world" {
		t.Fatalf("GetRange got %q, want world", part)
	}

	// PutIfNotExists must fail on existing key.
	if _, err := s.PutIfNotExists(ctx, "agents/a1/blob.txt", []byte("dup"), "text/plain"); !errors.Is(err, store.ErrPreconditionFailed) {
		t.Fatalf("PutIfNotExists existing err = %v, want ErrPreconditionFailed", err)
	}
	meta2, err := s.PutIfNotExists(ctx, "agents/a1/new.txt", []byte("fresh"), "text/plain")
	if err != nil {
		t.Fatalf("PutIfNotExists fresh: %v", err)
	}

	// PutIfMatch rejects wrong ETag and accepts right ETag.
	if _, err := s.PutIfMatch(ctx, "agents/a1/new.txt", `"wrong"`, []byte("bad"), "text/plain"); !errors.Is(err, store.ErrPreconditionFailed) {
		t.Fatalf("PutIfMatch wrong etag err = %v, want ErrPreconditionFailed", err)
	}
	if _, err := s.PutIfMatch(ctx, "agents/a1/new.txt", meta2.ETag, []byte("updated"), "text/plain"); err != nil {
		t.Fatalf("PutIfMatch valid etag: %v", err)
	}

	if err := s.Delete(ctx, "agents/a1/new.txt"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, _, err := s.Get(ctx, "agents/a1/new.txt"); !errors.Is(err, store.ErrObjectNotFound) {
		t.Fatalf("Get deleted err = %v, want ErrObjectNotFound", err)
	}
	if err := s.Delete(ctx, "agents/a1/nonexistent"); err != nil {
		t.Fatalf("Delete idempotent err = %v", err)
	}
}

func TestMemAndFSObjectStores(t *testing.T) {
	runObjectStoreSuite(t, store.NewMemObjectStore())

	fsStore, err := store.NewFSObjectStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewFSObjectStore: %v", err)
	}
	runObjectStoreSuite(t, fsStore)
}

func TestS3ObjectStoreSigV4(t *testing.T) {
	mem := store.NewMemObjectStore()
	var mu sync.Mutex
	var authHeaders []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		mu.Lock()
		authHeaders = append(authHeaders, auth)
		mu.Unlock()
		if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 Credential=AKIA_TEST/") ||
			!strings.Contains(auth, "SignedHeaders=") ||
			!strings.Contains(auth, "Signature=") ||
			r.Header.Get("X-Amz-Date") == "" ||
			r.Header.Get("X-Amz-Content-Sha256") == "" {
			http.Error(w, "bad sigv4 headers", http.StatusForbidden)
			return
		}
		// Path: /test-bucket/<key>
		key := strings.TrimPrefix(r.URL.Path, "/test-bucket/")
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			if etag := r.Header.Get("If-Match"); etag != "" {
				meta, err := mem.PutIfMatch(r.Context(), key, etag, body, r.Header.Get("Content-Type"))
				if errors.Is(err, store.ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			meta, _ := mem.Put(r.Context(), key, body, r.Header.Get("Content-Type"))
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			data, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Type", meta.ContentType)
			if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
				var start, end int
				parts := strings.Split(strings.TrimPrefix(rng, "bytes="), "-")
				if len(parts) == 2 {
					_, _ = parseRange(parts[0], parts[1], len(data), &start, &end)
					sub := data[start : end+1]
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(sub)
					return
				}
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodHead:
			_, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, store.ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Type", meta.ContentType)
			w.Header().Set("Content-Length", itoa64(meta.Size))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			_ = mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()

	s3 := store.NewS3ObjectStore(srv.URL, "test-bucket", "us-east-1", "AKIA_TEST", "SECRET_TEST")
	runObjectStoreSuite(t, s3)

	if len(authHeaders) == 0 {
		t.Fatal("expected SigV4 requests recorded")
	}
	// Verify empty slice vs bytes works cleanly
	if _, err := s3.Put(context.Background(), "empty.bin", []byte{}, "application/octet-stream"); err != nil {
		t.Fatalf("Put empty: %v", err)
	}
	got, _, err := s3.Get(context.Background(), "empty.bin")
	if err != nil || !bytes.Equal(got, []byte{}) {
		t.Fatalf("Get empty = %v, %v", got, err)
	}
}

func parseRange(sStart, sEnd string, total int, start, end *int) (bool, error) {
	*start = 0
	for i := 0; i < len(sStart); i++ {
		*start = *start*10 + int(sStart[i]-'0')
	}
	if sEnd == "" {
		*end = total - 1
	} else {
		*end = 0
		for i := 0; i < len(sEnd); i++ {
			*end = *end*10 + int(sEnd[i]-'0')
		}
	}
	return true, nil
}

func itoa64(v int64) string {
	if v == 0 {
		return "0"
	}
	var buf [32]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}
