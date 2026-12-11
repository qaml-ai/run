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
			// Live S3 Express rejects start-after with HTTP 501 and non-slash prefix with HTTP 400.
			if r.URL.Query().Has("start-after") {
				w.WriteHeader(http.StatusNotImplemented)
				_, _ = w.Write([]byte(`<Error><Code>NotImplemented</Code><Message>start-after is not supported</Message></Error>`))
				return
			}
			pfx := r.URL.Query().Get("prefix")
			if pfx != "" && !strings.HasSuffix(pfx, "/") {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`<Error><Code>InvalidArgument</Code><Message>prefix must end in /</Message></Error>`))
				return
			}
			items, _ := mem.List(r.Context(), pfx, "", 1000)
			type xmlItem struct {
				Key  string `xml:"Key"`
				Size int64  `xml:"Size"`
				ETag string `xml:"ETag"`
			}
			var out struct {
				XMLName  xml.Name  `xml:"ListBucketResult"`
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
	if _, err := es.PutIfMatch(ctx, "agents/a1/head.json", m1.ETag, []byte(`{"v":2}`), "application/json"); err != nil {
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

	if err := es.Delete(ctx, "agents/a1/head.json"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, _, err := es.Get(ctx, "agents/a1/head.json"); !errors.Is(err, ErrObjectNotFound) {
		t.Fatalf("expected ErrObjectNotFound after Delete, got %v", err)
	}
}

func TestS3ExpressListNoStartAfterUnorderedMultiPage(t *testing.T) {
	// Deliberately scrambled order matching real S3 Express directory bucket behavior across 3 pages.
	pages := [][]string{
		{"timers/0/k07.json", "timers/0/k02.json", "timers/0/k16.json", "timers/0/other.json"},
		{"timers/0/k06.json", "timers/0/k01.json", "timers/0/k10.json", "other/x.json"},
		{"timers/0/k04.json", "timers/0/k09.json", "timers/0/k03.json", "timers/0/k05.json", "timers/0/k08.json"},
	}
	var listCalls atomic.Int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("session") {
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprintf(w, `<CreateSessionResult><Credentials><SessionToken>tok</SessionToken><AccessKeyId>ak</AccessKeyId><SecretAccessKey>sk</SecretAccessKey><Expiration>%s</Expiration></Credentials></CreateSessionResult>`,
				time.Now().UTC().Add(15*time.Minute).Format(time.RFC3339))
			return
		}
		if r.URL.Query().Get("list-type") != "2" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.URL.Query().Has("start-after") {
			w.WriteHeader(http.StatusNotImplemented)
			_, _ = w.Write([]byte(`<Error><Code>NotImplemented</Code></Error>`))
			return
		}
		pfx := r.URL.Query().Get("prefix")
		if pfx != "" && !strings.HasSuffix(pfx, "/") {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`<Error><Code>InvalidArgument</Code></Error>`))
			return
		}

		listCalls.Add(1)
		pageIdx := 0
		if ct := r.URL.Query().Get("continuation-token"); ct != "" {
			pageIdx, _ = strconv.Atoi(strings.TrimPrefix(ct, "p"))
		}
		var matching []string
		for _, k := range pages[pageIdx] {
			if pfx == "" || strings.HasPrefix(k, pfx) {
				matching = append(matching, k)
			}
		}

		type xmlItem struct {
			Key  string `xml:"Key"`
			Size int64  `xml:"Size"`
			ETag string `xml:"ETag"`
		}
		var out struct {
			XMLName               xml.Name  `xml:"ListBucketResult"`
			Contents              []xmlItem `xml:"Contents"`
			IsTruncated           bool      `xml:"IsTruncated"`
			NextContinuationToken string    `xml:"NextContinuationToken,omitempty"`
		}
		for _, k := range matching {
			out.Contents = append(out.Contents, xmlItem{Key: k, Size: 12, ETag: `"e"`})
		}
		if pageIdx+1 < len(pages) {
			out.IsTruncated = true
			out.NextContinuationToken = fmt.Sprintf("p%d", pageIdx+1)
		}
		w.Header().Set("Content-Type", "application/xml")
		_ = xml.NewEncoder(w).Encode(out)
	}))
	defer srv.Close()

	es := NewS3ExpressObjectStore(S3ExpressConfig{
		Endpoint:  srv.URL,
		Bucket:    "camelrun--use1-az4--x-s3",
		Region:    "us-east-1",
		AccessKey: "ak",
		SecretKey: "sk",
	})
	ctx := context.Background()

	// 1. Non-trailing-slash prefix ("timers/0/k") with multi-page scan limit=3 -> exact sorted lexicographical order!
	var scanned []string
	after := ""
	for {
		page, err := es.List(ctx, "timers/0/k", after, 3)
		if err != nil {
			t.Fatalf("Express List(after=%q): %v", after, err)
		}
		for _, item := range page {
			scanned = append(scanned, item.Key)
			after = item.Key
		}
		if len(page) < 3 {
			break
		}
	}
	wantSorted := []string{
		"timers/0/k01.json", "timers/0/k02.json", "timers/0/k03.json",
		"timers/0/k04.json", "timers/0/k05.json", "timers/0/k06.json",
		"timers/0/k07.json", "timers/0/k08.json", "timers/0/k09.json",
		"timers/0/k10.json", "timers/0/k16.json",
	}
	if strings.Join(scanned, ",") != strings.Join(wantSorted, ",") {
		t.Fatalf("Express multi-page sorted scan mismatch:\ngot:  %v\nwant: %v", scanned, wantSorted)
	}
	if listCalls.Load() == 0 {
		t.Fatal("expected HTTP List calls")
	}

	// 2. Non-slash root prefix without any slash ("timers") also works without 400.
	allTimers, err := es.List(ctx, "timers", "", 0)
	if err != nil {
		t.Fatalf("Express List root non-slash prefix: %v", err)
	}
	if len(allTimers) != 12 {
		t.Fatalf("expected 12 keys under 'timers', got %d: %+v", len(allTimers), allTimers)
	}
	if !sort.SliceIsSorted(allTimers, func(i, j int) bool { return allTimers[i].Key < allTimers[j].Key }) {
		t.Fatalf("expected strictly sorted keys, got %+v", allTimers)
	}
}

// TestAzureSharedKeyStringToSignSpec checks exact SharedKey signatures against hand-written
// Microsoft Azure Storage canonical strings (NOT derived from the client's own signing helper).
func TestAzureSharedKeyStringToSignSpec(t *testing.T) {
	const account = "camelrunprem"
	const container = "state"
	rawKey := []byte("0123456789abcdef0123456789abcdef")
	b64Key := base64.StdEncoding.EncodeToString(rawKey)

	hmacAuth := func(acct string, key []byte, expectedStringToSign string) string {
		m := hmac.New(sha256.New, key)
		_, _ = m.Write([]byte(expectedStringToSign))
		return "SharedKey " + acct + ":" + base64.StdEncoding.EncodeToString(m.Sum(nil))
	}

	type testCase struct {
		name        string
		endpoint    string
		account     string
		container   string
		call        func(ctx context.Context, az *AzureBlobObjectStore) error
		verifyReq   func(t *testing.T, r *http.Request, body []byte)
		respStatus  int
		respHeaders map[string]string
		respBody    string
		wantWireCL  string
	}

	cases := []testCase{
		{
			name:       "0-byte PUT signs empty Content-Length slot",
			endpoint:   "", // set per-server
			account:    account,
			container:  container,
			respStatus: http.StatusCreated,
			wantWireCL: "0",
			call: func(ctx context.Context, az *AzureBlobObjectStore) error {
				_, err := az.Put(ctx, "agents/a1/empty.bin", []byte{}, "application/octet-stream")
				return err
			},
			verifyReq: func(t *testing.T, r *http.Request, body []byte) {
				t.Helper()
				if len(body) != 0 {
					t.Fatalf("expected 0-byte body, got %d", len(body))
				}
				msDate := r.Header.Get("x-ms-date")
				// Hand-written spec string-to-sign: Content-Length slot (line 4) is EMPTY "", NOT "0".
				expectedS2S := "PUT\n" +
					"\n" + // Content-Encoding
					"\n" + // Content-Language
					"\n" + // Content-Length (MUST be empty when 0 since 2015-02-21)
					"\n" + // Content-MD5
					"application/octet-stream\n" + // Content-Type
					"\n" + // Date
					"\n" + // If-Modified-Since
					"\n" + // If-Match
					"\n" + // If-None-Match
					"\n" + // If-Unmodified-Since
					"\n" + // Range
					"x-ms-blob-type:BlockBlob\nx-ms-date:" + msDate + "\nx-ms-version:" + azureAPIVersion + "\n" +
					"/camelrunprem/state/agents/a1/empty.bin"
				want := hmacAuth(account, rawKey, expectedS2S)
				if got := r.Header.Get("Authorization"); got != want {
					t.Fatalf("0-byte PUT Authorization mismatch:\ngot:  %s\nwant: %s\nexpectedS2S:\n%q", got, want, expectedS2S)
				}
			},
		},
		{
			name:       "List GET signs sorted query params and empty Content-Length slot",
			account:    account,
			container:  container,
			respStatus: http.StatusOK,
			respHeaders: map[string]string{
				"Content-Type": "application/xml",
			},
			respBody:   `<EnumerationResults><Blobs></Blobs><NextMarker></NextMarker></EnumerationResults>`,
			wantWireCL: "0",
			call: func(ctx context.Context, az *AzureBlobObjectStore) error {
				_, err := az.List(ctx, "items/", "", 10)
				return err
			},
			verifyReq: func(t *testing.T, r *http.Request, body []byte) {
				t.Helper()
				if len(body) != 0 {
					t.Fatalf("expected empty GET body, got %d bytes", len(body))
				}
				if got := r.Header.Get("Content-Length"); got != "" {
					t.Fatalf("expected no Content-Length header on GET, got %q", got)
				}
				msDate := r.Header.Get("x-ms-date")
				expectedS2S := "GET\n\n\n\n\n\n\n\n\n\n\n\n" +
					"x-ms-date:" + msDate + "\n" +
					"x-ms-version:" + azureAPIVersion + "\n" +
					"/camelrunprem/state\ncomp:list\nmaxresults:10\nprefix:items/\nrestype:container"
				want := hmacAuth(account, rawKey, expectedS2S)
				if got := r.Header.Get("Authorization"); got != want {
					t.Fatalf("List GET Authorization mismatch:\ngot:  %s\nwant: %s\nexpectedS2S:\n%q", got, want, expectedS2S)
				}
			},
		},
		{
			name:       "non-empty PUT signs exact byte count",
			account:    account,
			container:  container,
			respStatus: http.StatusCreated,
			wantWireCL: "11",
			call: func(ctx context.Context, az *AzureBlobObjectStore) error {
				_, err := az.PutIfMatch(ctx, "agents/a1/data.txt", `"etag1"`, []byte("hello world"), "text/plain")
				return err
			},
			verifyReq: func(t *testing.T, r *http.Request, body []byte) {
				t.Helper()
				if string(body) != "hello world" {
					t.Fatalf("unexpected body %q", string(body))
				}
				msDate := r.Header.Get("x-ms-date")
				expectedS2S := "PUT\n" +
					"\n\n" +
					"11\n" +
					"\n" +
					"text/plain\n" +
					"\n\n" +
					`"etag1"` + "\n" +
					"\n\n\n" +
					"x-ms-blob-type:BlockBlob\nx-ms-date:" + msDate + "\nx-ms-version:" + azureAPIVersion + "\n" +
					"/camelrunprem/state/agents/a1/data.txt"
				want := hmacAuth(account, rawKey, expectedS2S)
				if got := r.Header.Get("Authorization"); got != want {
					t.Fatalf("non-empty PUT Authorization mismatch:\ngot:  %s\nwant: %s", got, want)
				}
			},
		},
		{
			name:       "Azurite path-style canonicalized resource preserves double account prefix",
			endpoint:   "/devstoreaccount1",
			account:    "devstoreaccount1",
			container:  container,
			respStatus: http.StatusCreated,
			wantWireCL: "0",
			call: func(ctx context.Context, az *AzureBlobObjectStore) error {
				_, err := az.PutIfNotExists(ctx, "agents/a1/head.json", []byte{}, "application/json")
				return err
			},
			verifyReq: func(t *testing.T, r *http.Request, _ []byte) {
				t.Helper()
				msDate := r.Header.Get("x-ms-date")
				expectedS2S := "PUT\n\n\n\n\napplication/json\n\n\n\n*\n\n\n" +
					"x-ms-blob-type:BlockBlob\nx-ms-date:" + msDate + "\nx-ms-version:" + azureAPIVersion + "\n" +
					"/devstoreaccount1/devstoreaccount1/state/agents/a1/head.json"
				want := hmacAuth("devstoreaccount1", rawKey, expectedS2S)
				if got := r.Header.Get("Authorization"); got != want {
					t.Fatalf("Azurite path-style Authorization mismatch:\ngot:  %s\nwant: %s", got, want)
				}
			},
		},
		{
			name:       "virtual-hosted container matching account keeps /account/container/blob",
			account:    "state",
			container:  "state",
			respStatus: http.StatusCreated,
			wantWireCL: "2",
			call: func(ctx context.Context, az *AzureBlobObjectStore) error {
				_, err := az.Put(ctx, "k.json", []byte("{}"), "application/json")
				return err
			},
			verifyReq: func(t *testing.T, r *http.Request, _ []byte) {
				t.Helper()
				msDate := r.Header.Get("x-ms-date")
				expectedS2S := "PUT\n\n\n2\n\napplication/json\n\n\n\n\n\n\n" +
					"x-ms-blob-type:BlockBlob\nx-ms-date:" + msDate + "\nx-ms-version:" + azureAPIVersion + "\n" +
					"/state/state/k.json"
				want := hmacAuth("state", rawKey, expectedS2S)
				if got := r.Header.Get("Authorization"); got != want {
					t.Fatalf("container==account Authorization mismatch:\ngot:  %s\nwant: %s", got, want)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var verified atomic.Bool
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if gotCL := strconv.FormatInt(r.ContentLength, 10); gotCL != tc.wantWireCL {
					t.Errorf("wire ContentLength = %q, want %q", gotCL, tc.wantWireCL)
				}
				tc.verifyReq(t, r, body)
				verified.Store(true)
				for k, v := range tc.respHeaders {
					w.Header().Set(k, v)
				}
				w.Header().Set("ETag", `"etag_ok"`)
				w.WriteHeader(tc.respStatus)
				if tc.respBody != "" {
					_, _ = w.Write([]byte(tc.respBody))
				}
			}))
			defer srv.Close()

			az, err := NewAzureBlobObjectStore(AzureBlobConfig{
				Endpoint:  srv.URL + tc.endpoint,
				Account:   tc.account,
				Key:       b64Key,
				Container: tc.container,
			})
			if err != nil {
				t.Fatalf("NewAzureBlobObjectStore: %v", err)
			}
			if err := tc.call(context.Background(), az); err != nil {
				t.Fatalf("operation failed: %v", err)
			}
			if !verified.Load() {
				t.Fatal("handler did not verify request")
			}
		})
	}
}

func TestAzureBlobObjectStoreCASListAndErrorCodes(t *testing.T) {
	const account = "camelrunprem"
	const container = "state"
	rawKey := []byte("0123456789abcdef0123456789abcdef")
	b64Key := base64.StdEncoding.EncodeToString(rawKey)

	mem := NewMemObjectStore()
	var seenMarkers []string
	var serverPageCap atomic.Int64
	serverPageCap.Store(5000)
	var nextErrMode atomic.Value
	nextErrMode.Store("")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-ms-version") != azureAPIVersion || !strings.HasPrefix(r.Header.Get("Authorization"), "SharedKey "+account+":") {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.URL.Query().Get("comp") == "list" {
			all, _ := mem.List(r.Context(), r.URL.Query().Get("prefix"), "", 1000)
			maxRes, _ := strconv.Atoi(r.URL.Query().Get("maxresults"))
			if maxRes <= 0 {
				maxRes = 5000
			}
			if capLimit := int(serverPageCap.Load()); capLimit > 0 && maxRes > capLimit {
				maxRes = capLimit
			}
			marker := r.URL.Query().Get("marker")
			offset := 0
			if marker != "" {
				seenMarkers = append(seenMarkers, marker)
				if !strings.HasPrefix(marker, "opaque:") {
					// Real Azure rejects key names passed directly as opaque markers!
					w.Header().Set("x-ms-error-code", "InvalidMarker")
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				offset, _ = strconv.Atoi(strings.TrimPrefix(marker, "opaque:"))
			}
			if offset > len(all) {
				offset = len(all)
			}
			end := offset + maxRes
			nextMarker := ""
			if end < len(all) {
				nextMarker = fmt.Sprintf("opaque:%d", end)
			} else {
				end = len(all)
			}
			page := all[offset:end]
			w.Header().Set("Content-Type", "application/xml")
			_, _ = fmt.Fprint(w, `<EnumerationResults><Blobs>`)
			for _, it := range page {
				_, _ = fmt.Fprintf(w, `<Blob><Name>%s</Name><Properties><Content-Length>%d</Content-Length><Etag>%s</Etag></Properties></Blob>`, it.Key, it.Size, it.ETag)
			}
			_, _ = fmt.Fprintf(w, `</Blobs><NextMarker>%s</NextMarker></EnumerationResults>`, nextMarker)
			return
		}

		key := strings.TrimPrefix(r.URL.Path, "/"+container+"/")
		switch r.Method {
		case http.MethodPut:
			if mode := nextErrMode.Swap("").(string); mode != "" {
				switch mode {
				case "409_invalid_blob_type":
					w.Header().Set("x-ms-error-code", "InvalidBlobType")
					w.WriteHeader(http.StatusConflict)
				}
				return
			}
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("If-None-Match") == "*" {
				meta, err := mem.PutIfNotExists(r.Context(), key, body, r.Header.Get("Content-Type"))
				if errors.Is(err, ErrPreconditionFailed) {
					w.Header().Set("x-ms-error-code", "BlobAlreadyExists")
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
					w.Header().Set("x-ms-error-code", "ConditionNotMet")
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
		Endpoint:  srv.URL,
		Account:   account,
		Key:       b64Key,
		Container: container,
	})
	if err != nil {
		t.Fatalf("NewAzureBlobObjectStore: %v", err)
	}
	ctx := context.Background()

	// 1. 0-byte Put & If-None-Match / If-Match error code mapping
	if _, err := az.Put(ctx, "empty/zero.bin", []byte{}, "application/octet-stream"); err != nil {
		t.Fatalf("0-byte Put failed: %v", err)
	}
	m1, err := az.PutIfNotExists(ctx, "agents/a1/lease.json", []byte(`{"epoch":1}`), "application/json")
	if err != nil {
		t.Fatalf("PutIfNotExists: %v", err)
	}
	if _, err := az.PutIfNotExists(ctx, "agents/a1/lease.json", []byte(`{"epoch":2}`), "application/json"); !errors.Is(err, ErrPreconditionFailed) {
		t.Fatalf("expected ErrPreconditionFailed on BlobAlreadyExists 409, got %v", err)
	}

	// Non-conditional 409 MUST NOT be mapped to ErrPreconditionFailed.
	nextErrMode.Store("409_invalid_blob_type")
	if _, err := az.PutIfNotExists(ctx, "agents/a1/other.json", []byte(`{}`), "application/json"); err == nil || errors.Is(err, ErrPreconditionFailed) {
		t.Fatalf("409 InvalidBlobType must not map to ErrPreconditionFailed, got %v", err)
	}

	if _, err := az.PutIfMatch(ctx, "agents/a1/lease.json", m1.ETag, []byte(`{"epoch":2}`), "application/json"); err != nil {
		t.Fatalf("PutIfMatch: %v", err)
	}

	// 2. Intra-call multi-page NextMarker continuation when server caps page size to 3.
	for i := 0; i < 10; i++ {
		_, _ = az.Put(ctx, fmt.Sprintf("items/k%02d.json", i), []byte(`{}`), "application/json")
	}
	serverPageCap.Store(3)
	seenMarkers = nil
	allItems, err := az.List(ctx, "items/", "", 10)
	if err != nil {
		t.Fatalf("List multi-page: %v", err)
	}
	if len(allItems) != 10 {
		t.Fatalf("expected 10 items, got %d: %v", len(allItems), allItems)
	}
	if len(seenMarkers) != 3 {
		t.Fatalf("expected 3 intra-call opaque NextMarker continuations, got %v", seenMarkers)
	}

	// 3. B3 regression: inserting a key between two paginated List calls must NOT be skipped by any marker cache.
	serverPageCap.Store(2)
	for _, k := range []string{"gap/k00.json", "gap/k02.json", "gap/k04.json", "gap/k06.json"} {
		_, _ = az.Put(ctx, k, []byte(`{}`), "application/json")
	}
	page1, err := az.List(ctx, "gap/", "", 2)
	if err != nil || len(page1) != 2 || page1[0].Key != "gap/k00.json" || page1[1].Key != "gap/k02.json" {
		t.Fatalf("page1 = %+v err=%v", page1, err)
	}
	// Insert key between lastKey (gap/k02.json) and old NextMarker target (gap/k04.json).
	if _, err := az.Put(ctx, "gap/k03.json", []byte(`{"new":true}`), "application/json"); err != nil {
		t.Fatalf("Put gap/k03.json: %v", err)
	}
	page2, err := az.List(ctx, "gap/", page1[len(page1)-1].Key, 2)
	if err != nil {
		t.Fatalf("page2: %v", err)
	}
	if len(page2) != 2 || page2[0].Key != "gap/k03.json" || page2[1].Key != "gap/k04.json" {
		t.Fatalf("expected [gap/k03.json gap/k04.json] on page2 (no stale marker skip!), got %+v", page2)
	}
}

func TestRangeOverflow(t *testing.T) {
	fs, err := NewFSObjectStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []ObjectStore{NewMemObjectStore(), fs} {
		ctx := context.Background()
		if _, err := s.Put(ctx, "k", []byte("abc"), ""); err != nil {
			t.Fatal(err)
		}
		rd, _, err := s.GetRange(ctx, "k", 1, 1<<63-1)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(rd)
		rd.Close()
		if err != nil || string(data) != "bc" {
			t.Fatal(err, string(data))
		}
	}
}

func TestS3ListRequiresProgress(t *testing.T) {
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if n.Add(1) > 2 {
			w.WriteHeader(500)
			return
		}
		w.Write([]byte(`<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>`))
	}))
	defer srv.Close()
	s := NewS3ObjectStore(srv.URL, "bucket", "auto", "test", "test")
	if _, err := s.List(context.Background(), "", "", 0); err == nil || n.Load() != 2 {
		t.Fatal(err, n.Load())
	}
}
