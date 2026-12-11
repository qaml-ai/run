package store

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestS3ExpressObjectStoreCreateSessionAndCAS(t *testing.T) {
	mem := NewMemObjectStore()
	var sessSeq atomic.Int64
	var expiredOnce atomic.Bool
	var conflictAs409 atomic.Bool
	var lastSessTok string
	var tokMu sync.Mutex

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("session") {
			if r.Header.Get("x-amz-create-session-mode") != "ReadWrite" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if !strings.Contains(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256") {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			n := sessSeq.Add(1)
			tok := fmt.Sprintf("sess-tok-%d", n)
			tokMu.Lock()
			lastSessTok = tok
			tokMu.Unlock()
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprintf(w, `<CreateSessionResult><Credentials><SessionToken>%s</SessionToken><AccessKeyId>AKID_%d</AccessKeyId><SecretAccessKey>SEC_%d</SecretAccessKey><Expiration>%s</Expiration></Credentials></CreateSessionResult>`,
				tok, n, n, time.Now().UTC().Add(15*time.Minute).Format(time.RFC3339))
			return
		}

		// Require valid session token on object requests
		gotTok := r.Header.Get("x-amz-s3session-token")
		tokMu.Lock()
		curTok := lastSessTok
		tokMu.Unlock()
		if gotTok == "" || gotTok != curTok {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`<Error><Code>ExpiredToken</Code></Error>`))
			return
		}
		if expiredOnce.CompareAndSwap(true, false) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`<Error><Code>ExpiredToken</Code></Error>`))
			return
		}

		if r.URL.Query().Get("list-type") == "2" {
			items, _ := mem.List(r.Context(), r.URL.Query().Get("prefix"), r.URL.Query().Get("start-after"), 100)
			type xmlItem struct {
				Key  string `xml:"Key"`
				Size int64  `xml:"Size"`
				ETag string `xml:"ETag"`
			}
			var out struct {
				XMLName xml.Name  `xml:"ListBucketResult"`
				Contents []xmlItem `xml:"Contents"`
			}
			for _, it := range items {
				out.Contents = append(out.Contents, xmlItem{Key: it.Key, Size: it.Size, ETag: it.ETag})
			}
			w.Header().Set("Content-Type", "application/xml")
			_ = xml.NewEncoder(w).Encode(out)
			return
		}

		key := strings.TrimPrefix(r.URL.Path, "/camelrun--use1-az4--x-s3/")
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, ErrPreconditionFailed) {
					if conflictAs409.Load() {
						w.WriteHeader(http.StatusConflict)
					} else {
						w.WriteHeader(http.StatusPreconditionFailed)
					}
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusOK)
				return
			}
			if etag := r.Header.Get("If-Match"); etag != "" {
				meta, err := mem.PutIfMatch(r.Context(), key, etag, body, r.Header.Get("Content-Type"))
				if errors.Is(err, ErrPreconditionFailed) {
					w.WriteHeader(http.StatusConflict) // Verify Express 409 conflict mapping!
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
			if errors.Is(err, ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Type", meta.ContentType)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodHead:
			meta, err := mem.Head(r.Context(), key)
			if errors.Is(err, ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			if ifm := r.Header.Get("If-Match"); ifm != "" {
				_, meta, err := mem.Get(r.Context(), key)
				if errors.Is(err, ErrObjectNotFound) {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				if meta.ETag != ifm {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
			}
			_ = mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()

	es := NewS3ExpressObjectStore(S3ExpressConfig{
		Endpoint:  srv.URL,
		Bucket:    "camelrun--use1-az4--x-s3",
		Region:    "us-east-1",
		AZID:      "use1-az4",
		AccessKey: "ak",
		SecretKey: "sk",
	})
	ctx := context.Background()
	m1, err := es.PutIfNotExists(ctx, "agents/a1/head.json", []byte(`{"v":1}`), "application/json")
	if err != nil {
		t.Fatalf("PutIfNotExists: %v", err)
	}
	// Duplicate PutIfNotExists returns 412 and maps to ErrPreconditionFailed; also test 409!
	if _, err := es.PutIfNotExists(ctx, "agents/a1/head.json", []byte(`{"v":2}`), "application/json"); !errors.Is(err, ErrPreconditionFailed) {
		t.Fatalf("expected ErrPreconditionFailed on 412, got %v", err)
	}
	conflictAs409.Store(true)
	if _, err := es.PutIfNotExists(ctx, "agents/a1/head.json", []byte(`{"v":2}`), "application/json"); !errors.Is(err, ErrPreconditionFailed) {
		t.Fatalf("expected ErrPreconditionFailed on 409, got %v", err)
	}
	if _, err := es.PutIfMatch(ctx, "agents/a1/head.json", "bad-etag", []byte(`{"v":2}`), "application/json"); !errors.Is(err, ErrPreconditionFailed) {
		t.Fatalf("expected ErrPreconditionFailed on stale If-Match 409, got %v", err)
	}
	m2, err := es.PutIfMatch(ctx, "agents/a1/head.json", m1.ETag, []byte(`{"v":2}`), "application/json")
	if err != nil {
		t.Fatalf("PutIfMatch: %v", err)
	}
	if es.CreateSessionCount() != 1 {
		t.Fatalf("expected session token cached across ops (count=1), got %d", es.CreateSessionCount())
	}

	// Simulate token expiration -> auto-refresh retry seamlessly
	expiredOnce.Store(true)
	got, _, err := es.Get(ctx, "agents/a1/head.json")
	if err != nil || string(got) != `{"v":2}` {
		t.Fatalf("Get after ExpiredToken refresh = (%q, %v)", string(got), err)
	}
	if es.CreateSessionCount() != 2 {
		t.Fatalf("expected session refresh bump count=2, got %d", es.CreateSessionCount())
	}

	// DeleteIfMatch rejects stale etag and accepts current etag
	if err := es.DeleteIfMatch(ctx, "agents/a1/head.json", m1.ETag); !errors.Is(err, ErrPreconditionFailed) {
		t.Fatalf("expected ErrPreconditionFailed on DeleteIfMatch stale etag, got %v", err)
	}
	if err := es.DeleteIfMatch(ctx, "agents/a1/head.json", m2.ETag); err != nil {
		t.Fatalf("DeleteIfMatch valid etag: %v", err)
	}
}

func TestAzureBlobObjectStoreSharedKeyCASAndLeases(t *testing.T) {
	const account = "camelrunprem"
	const container = "state"
	rawKey := []byte("0123456789abcdef0123456789abcdef")
	b64Key := base64.StdEncoding.EncodeToString(rawKey)

	mem := NewMemObjectStore()
	var leaseMu sync.Mutex
	leases := map[string]string{}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-ms-version") != azureAPIVersion {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		// Verify SharedKey HMAC signature matches Microsoft's specification!
		var msKeys []string
		msVals := map[string]string{}
		for k, vals := range r.Header {
			lk := strings.ToLower(k)
			if strings.HasPrefix(lk, "x-ms-") {
				msKeys = append(msKeys, lk)
				msVals[lk] = strings.TrimSpace(strings.Join(vals, ","))
			}
		}
		sort.Strings(msKeys)
		var ch strings.Builder
		for _, k := range msKeys {
			ch.WriteString(k + ":" + msVals[k] + "\n")
		}
		resPath := "/" + account + r.URL.EscapedPath()
		var cr strings.Builder
		cr.WriteString(resPath)
		q := r.URL.Query()
		if len(q) > 0 {
			var qk []string
			for k := range q {
				qk = append(qk, strings.ToLower(k))
			}
			sort.Strings(qk)
			for _, k := range qk {
				vals := append([]string(nil), q[k]...)
				sort.Strings(vals)
				cr.WriteString("\n" + k + ":" + strings.Join(vals, ","))
			}
		}
		cl := ""
		if r.Header.Get("Content-Length") != "" {
			cl = r.Header.Get("Content-Length")
		}
		s2s := strings.Join([]string{
			r.Method, "", "", cl, "", r.Header.Get("Content-Type"), "", "",
			r.Header.Get("If-Match"), r.Header.Get("If-None-Match"), "", r.Header.Get("Range"),
			strings.TrimSuffix(ch.String(), "\n"), cr.String(),
		}, "\n")
		mac := hmac.New(sha256.New, rawKey)
		_, _ = mac.Write([]byte(s2s))
		wantAuth := "SharedKey " + account + ":" + base64.StdEncoding.EncodeToString(mac.Sum(nil))
		if r.Header.Get("Authorization") != wantAuth {
			w.WriteHeader(http.StatusForbidden)
			return
		}

		if r.URL.Query().Get("comp") == "list" {
			items, _ := mem.List(r.Context(), r.URL.Query().Get("prefix"), r.URL.Query().Get("marker"), 1)
			all, _ := mem.List(r.Context(), r.URL.Query().Get("prefix"), "", 100)
			var filtered []ObjectMeta
			marker := r.URL.Query().Get("marker")
			for _, it := range all {
				if marker != "" && it.Key <= marker {
					continue
				}
				filtered = append(filtered, it)
			}
			_ = items
			nextMarker := ""
			if len(filtered) > 1 {
				nextMarker = filtered[0].Key
				filtered = filtered[:1]
			}
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprint(w, `<EnumerationResults><Blobs>`)
			for _, it := range filtered {
				_, _ = fmt.Fprintf(w, `<Blob><Name>%s</Name><Properties><Content-Length>%d</Content-Length><Etag>%s</Etag></Properties></Blob>`, it.Key, it.Size, it.ETag)
			}
			_, _ = fmt.Fprintf(w, `</Blobs><NextMarker>%s</NextMarker></EnumerationResults>`, nextMarker)
			return
		}

		key := strings.TrimPrefix(r.URL.Path, "/"+container+"/")
		if r.URL.Query().Get("comp") == "lease" {
			action := r.Header.Get("x-ms-lease-action")
			leaseMu.Lock()
			defer leaseMu.Unlock()
			switch action {
			case "acquire":
				if leases[key] != "" {
					w.WriteHeader(http.StatusConflict)
					return
				}
				lid := r.Header.Get("x-ms-proposed-lease-id")
				if lid == "" {
					lid = "lease-1"
				}
				leases[key] = lid
				w.Header().Set("x-ms-lease-id", lid)
				w.WriteHeader(http.StatusCreated)
			case "renew":
				if leases[key] == "" || leases[key] != r.Header.Get("x-ms-lease-id") {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.WriteHeader(http.StatusOK)
			case "release":
				delete(leases, key)
				w.WriteHeader(http.StatusOK)
			}
			return
		}

		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, ErrPreconditionFailed) {
					w.WriteHeader(http.StatusConflict)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusCreated)
				return
			}
			if etag := r.Header.Get("If-Match"); etag != "" {
				meta, err := mem.PutIfMatch(r.Context(), key, etag, body, r.Header.Get("Content-Type"))
				if errors.Is(err, ErrPreconditionFailed) {
					w.WriteHeader(http.StatusPreconditionFailed)
					return
				}
				w.Header().Set("ETag", meta.ETag)
				w.WriteHeader(http.StatusCreated)
				return
			}
			meta, _ := mem.Put(r.Context(), key, body, r.Header.Get("Content-Type"))
			w.Header().Set("ETag", meta.ETag)
			w.WriteHeader(http.StatusCreated)
		case http.MethodGet:
			data, meta, err := mem.Get(r.Context(), key)
			if errors.Is(err, ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Type", meta.ContentType)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodHead:
			meta, err := mem.Head(r.Context(), key)
			if errors.Is(err, ErrObjectNotFound) {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", meta.ETag)
			w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			_ = mem.Delete(r.Context(), key)
			w.WriteHeader(http.StatusAccepted)
		}
	}))
	defer srv.Close()

	az, err := NewAzureBlobObjectStore(AzureBlobConfig{
		Endpoint:   srv.URL,
		Account:    account,
		Key:        b64Key,
		Container:  container,
		Redundancy: "zrs",
		UseLeases:  true,
	})
	if err != nil {
		t.Fatalf("NewAzureBlobObjectStore: %v", err)
	}
	ctx := context.Background()
	m1, err := az.PutIfNotExists(ctx, "agents/a1/lease.json", []byte(`{"epoch":1}`), "application/json")
	if err != nil {
		t.Fatalf("PutIfNotExists: %v", err)
	}
	if _, err := az.PutIfNotExists(ctx, "agents/a1/lease.json", []byte(`{"epoch":2}`), "application/json"); !errors.Is(err, ErrPreconditionFailed) {
		t.Fatalf("expected ErrPreconditionFailed, got %v", err)
	}
	if _, err := az.PutIfMatch(ctx, "agents/a1/lease.json", m1.ETag, []byte(`{"epoch":2}`), "application/json"); err != nil {
		t.Fatalf("PutIfMatch: %v", err)
	}
	_, _ = az.Put(ctx, "agents/a1/z.json", []byte(`{}`), "application/json")
	listed, err := az.List(ctx, "agents/a1/", "", 10)
	if err != nil || len(listed) != 2 {
		t.Fatalf("paginated Azure List = (%d, %v)", len(listed), err)
	}
	lid, err := az.AcquireBlobLease(ctx, "agents/a1/lease.json", "my-lease", 15)
	if err != nil || lid != "my-lease" {
		t.Fatalf("AcquireBlobLease = (%q, %v)", lid, err)
	}
	if _, err := az.AcquireBlobLease(ctx, "agents/a1/lease.json", "other", 15); !errors.Is(err, ErrPreconditionFailed) {
		t.Fatalf("expected ErrPreconditionFailed on held lease, got %v", err)
	}
	if err := az.RenewBlobLease(ctx, "agents/a1/lease.json", lid); err != nil {
		t.Fatalf("RenewBlobLease: %v", err)
	}
	if err := az.ReleaseBlobLease(ctx, "agents/a1/lease.json", lid); err != nil {
		t.Fatalf("ReleaseBlobLease: %v", err)
	}
}

func TestTieredObjectStoreAsyncBillingSyncAndExpressZoneLoss(t *testing.T) {
	ctx := context.Background()
	hot := NewCountingObjectStore(NewMemObjectStore())
	cold := NewCountingObjectStore(NewMemObjectStore())

	tiered := NewTieredObjectStore(TieredConfig{
		Hot:             hot,
		Cold:            cold,
		Mode:            PromoteAsync,
		PromoteInterval: 50 * time.Millisecond,
		BillingSync:     true,
	})
	defer tiered.Close()
	tiered.PauseAsyncPromotion(true)

	// 1. Journal write goes Hot immediately, queued async in dirty map (not in Cold while paused).
	if _, err := tiered.Put(ctx, "agents/ag1/journal/seg1.json", []byte(`{"seq":1}`), "application/json"); err != nil {
		t.Fatal(err)
	}
	// 2. Billing write MUST promote synchronously to Cold EVEN when async promoter is paused!
	if _, err := tiered.PutIfNotExists(ctx, "outbox/settlements/run_1.json", []byte(`{"costUsd":0.05}`), "application/json"); err != nil {
		t.Fatal(err)
	}
	if _, err := tiered.PutIfNotExists(ctx, "tenants/t1/ledger/head.json", []byte(`{"balanceUsd":9.95}`), "application/json"); err != nil {
		t.Fatal(err)
	}

	if _, _, err := cold.Get(ctx, "agents/ag1/journal/seg1.json"); !errors.Is(err, ErrObjectNotFound) {
		t.Fatalf("expected unpromoted journal absent from Cold while paused, got %v", err)
	}
	if _, _, err := cold.Get(ctx, "outbox/settlements/run_1.json"); err != nil {
		t.Fatalf("expected billing settlement synchronously in Cold: %v", err)
	}
	if _, _, err := cold.Get(ctx, "tenants/t1/ledger/head.json"); err != nil {
		t.Fatalf("expected tenant ledger synchronously in Cold: %v", err)
	}

	// Simulate Express zone loss (wipe Hot completely) AFTER Flushing one item vs leaving one unpromoted:
	tiered.PauseAsyncPromotion(false)
	if err := tiered.Flush(ctx); err != nil {
		t.Fatal(err)
	}
	// Write a fresh un-promoted segment just before zone loss, then wipe Hot completely.
	tiered.PauseAsyncPromotion(true)
	_, _ = tiered.Put(ctx, "agents/ag1/journal/seg2_lost.json", []byte(`{"seq":2}`), "application/json")
	tiered2 := NewTieredObjectStore(TieredConfig{
		Hot:         NewMemObjectStore(), // Fresh wiped Express AZ
		Cold:        cold.Inner,
		Mode:        PromoteSync,
		BillingSync: true,
	})
	defer tiered2.Close()

	// Previously flushed segment + billing state survive Express zone loss & backfill Hot cleanly!
	d1, _, err := tiered2.Get(ctx, "agents/ag1/journal/seg1.json")
	if err != nil || string(d1) != `{"seq":1}` {
		t.Fatalf("expected Cold fallback + backfill for seg1, got (%q, %v)", string(d1), err)
	}
	b1, _, err := tiered2.Get(ctx, "outbox/settlements/run_1.json")
	if err != nil || string(b1) != `{"costUsd":0.05}` {
		t.Fatalf("expected billing outbox survival across Express zone loss, got (%q, %v)", string(b1), err)
	}
}
