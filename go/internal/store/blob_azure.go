package store

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	azureAPIVersion = "2023-11-03"
	azureMarkerCap  = 256
	azureMarkerTTL  = 5 * time.Minute
)

// ErrAzureLeaseConflict indicates an Azure Blob native lease conflict/mismatch (409/412 Lease* error code),
// kept distinct from ETag CAS ErrPreconditionFailed.
var ErrAzureLeaseConflict = errors.New("azure blob lease conflict")

// AzureBlobConfig configures an Azure Blob Storage Block Blob ObjectStore.
type AzureBlobConfig struct {
	Endpoint  string // Optional Azurite/mock or https://<account>.blob.core.windows.net
	Account   string
	Key       string // Base64 SharedKey
	Container string
	Client    *http.Client
}

type azureMarkerKey struct {
	prefix  string
	lastKey string
}

type azureMarkerEntry struct {
	nextMarker string
	storedAt   time.Time
}

// AzureBlobObjectStore implements ObjectStore using Azure Blob Storage REST SharedKey auth,
// conditional ETag writes (`If-None-Match: *` and `If-Match`), and server-side NextMarker continuation.
type AzureBlobObjectStore struct {
	cfg      AzureBlobConfig
	keyBytes []byte
	client   *http.Client

	markerMu sync.Mutex
	markers  map[azureMarkerKey]azureMarkerEntry
}

// NewAzureBlobObjectStore constructs an AzureBlobObjectStore.
func NewAzureBlobObjectStore(cfg AzureBlobConfig) (*AzureBlobObjectStore, error) {
	if cfg.Account == "" {
		return nil, errors.New("azure blob account is required")
	}
	if cfg.Container == "" {
		return nil, errors.New("azure blob container is required")
	}
	if cfg.Endpoint == "" {
		cfg.Endpoint = fmt.Sprintf("https://%s.blob.core.windows.net", cfg.Account)
	}
	cfg.Endpoint = strings.TrimRight(cfg.Endpoint, "/")
	rawKey, err := base64.StdEncoding.DecodeString(cfg.Key)
	if err != nil {
		return nil, fmt.Errorf("decode azure shared key: %w", err)
	}
	cli := cfg.Client
	if cli == nil {
		cli = &http.Client{Timeout: 30 * time.Second}
	}
	return &AzureBlobObjectStore{
		cfg:      cfg,
		keyBytes: rawKey,
		client:   cli,
		markers:  make(map[azureMarkerKey]azureMarkerEntry),
	}, nil
}

func (s *AzureBlobObjectStore) buildBlobURL(key string, query url.Values) (string, error) {
	base, err := url.Parse(s.cfg.Endpoint)
	if err != nil {
		return "", err
	}
	prefix := strings.TrimRight(base.Path, "/") + "/" + url.PathEscape(s.cfg.Container)
	clean := strings.TrimPrefix(key, "/")
	if clean == "" {
		base.Path = prefix
	} else {
		parts := strings.Split(clean, "/")
		for i, p := range parts {
			parts[i] = url.PathEscape(p)
		}
		base.Path = prefix + "/" + strings.Join(parts, "/")
	}
	if len(query) > 0 {
		base.RawQuery = query.Encode()
	}
	return base.String(), nil
}

func buildAzureStringToSign(req *http.Request, account string, contentLen int64, contentType, ifMatch, ifNoneMatch string, query url.Values) string {
	// Per Azure Storage SharedKey spec (x-ms-version >= 2015-02-21):
	// when Content-Length is 0, the Content-Length slot in StringToSign MUST be empty string "".
	clSign := ""
	if contentLen > 0 {
		clSign = strconv.FormatInt(contentLen, 10)
	}

	var msKeys []string
	msVals := make(map[string]string)
	for k, vals := range req.Header {
		lk := strings.ToLower(k)
		if strings.HasPrefix(lk, "x-ms-") {
			msKeys = append(msKeys, lk)
			msVals[lk] = strings.TrimSpace(strings.Join(vals, ","))
		}
	}
	sort.Strings(msKeys)
	var ch strings.Builder
	for _, k := range msKeys {
		ch.WriteString(k)
		ch.WriteByte(':')
		ch.WriteString(msVals[k])
		ch.WriteByte('\n')
	}

	// CanonicalizedResource: "/" + account + EscapedPath() + sorted lowercased query params.
	// Works uniformly for virtual-hosted URLs (/account/container/blob) AND Azurite path-style
	// URLs (/devstoreaccount1/devstoreaccount1/container/blob).
	escapedPath := req.URL.EscapedPath()
	if escapedPath == "" {
		escapedPath = "/"
	}
	var cr strings.Builder
	cr.WriteByte('/')
	cr.WriteString(account)
	cr.WriteString(escapedPath)
	if len(query) > 0 {
		byLower := make(map[string][]string, len(query))
		for k, vals := range query {
			lk := strings.ToLower(k)
			byLower[lk] = append(byLower[lk], vals...)
		}
		qKeys := make([]string, 0, len(byLower))
		for lk := range byLower {
			qKeys = append(qKeys, lk)
		}
		sort.Strings(qKeys)
		for _, lk := range qKeys {
			vals := append([]string(nil), byLower[lk]...)
			sort.Strings(vals)
			cr.WriteByte('\n')
			cr.WriteString(lk)
			cr.WriteByte(':')
			cr.WriteString(strings.Join(vals, ","))
		}
	}

	return strings.Join([]string{
		req.Method,
		"", // Content-Encoding
		"", // Content-Language
		clSign,
		"", // Content-MD5
		contentType,
		"", // Date (x-ms-date used)
		"", // If-Modified-Since
		ifMatch,
		ifNoneMatch,
		"", // If-Unmodified-Since
		req.Header.Get("Range"),
		strings.TrimSuffix(ch.String(), "\n"),
		cr.String(),
	}, "\n")
}

func (s *AzureBlobObjectStore) signSharedKey(req *http.Request, contentLen int64, contentType, ifMatch, ifNoneMatch string, query url.Values) {
	dateHeader := time.Now().UTC().Format(http.TimeFormat)
	req.Header.Set("x-ms-date", dateHeader)
	req.Header.Set("x-ms-version", azureAPIVersion)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if ifMatch != "" {
		req.Header.Set("If-Match", ifMatch)
	}
	if ifNoneMatch != "" {
		req.Header.Set("If-None-Match", ifNoneMatch)
	}
	if contentLen > 0 || req.Method == http.MethodPut || req.Method == http.MethodPost {
		req.ContentLength = contentLen
		req.Header.Set("Content-Length", strconv.FormatInt(contentLen, 10))
	}

	stringToSign := buildAzureStringToSign(req, s.cfg.Account, contentLen, contentType, ifMatch, ifNoneMatch, query)
	mac := hmac.New(sha256.New, s.keyBytes)
	_, _ = mac.Write([]byte(stringToSign))
	sig := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	req.Header.Set("Authorization", fmt.Sprintf("SharedKey %s:%s", s.cfg.Account, sig))
}

func (s *AzureBlobObjectStore) doRequest(ctx context.Context, method, key string, query url.Values, body []byte, contentType, ifMatch, ifNoneMatch string, extra map[string]string) (*http.Response, error) {
	for attempt := 0; attempt < 5; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		rawURL, err := s.buildBlobURL(key, query)
		if err != nil {
			return nil, err
		}
		var br io.Reader
		if body != nil {
			br = bytes.NewReader(body)
		}
		req, err := http.NewRequestWithContext(ctx, method, rawURL, br)
		if err != nil {
			return nil, err
		}
		for k, v := range extra {
			if v != "" {
				req.Header.Set(k, v)
			}
		}
		s.signSharedKey(req, int64(len(body)), contentType, ifMatch, ifNoneMatch, query)
		resp, err := s.client.Do(req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable {
			_ = resp.Body.Close()
			if attempt == 4 {
				return nil, fmt.Errorf("azure blob %s %s: status %d after retries", method, key, resp.StatusCode)
			}
			backoff := time.Duration(10*(1<<attempt)+rand.Intn(15)) * time.Millisecond
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil, ctx.Err()
			case <-timer.C:
			}
			continue
		}
		return resp, nil
	}
	return nil, errors.New("azure blob request exceeded retry budget")
}

type azureErrorXML struct {
	Code    string `xml:"Code"`
	Message string `xml:"Message"`
}

func parseAzureErrorCode(resp *http.Response, body []byte) string {
	if code := strings.TrimSpace(resp.Header.Get("x-ms-error-code")); code != "" {
		return code
	}
	if len(body) > 0 {
		var parsed azureErrorXML
		if xml.Unmarshal(body, &parsed) == nil && parsed.Code != "" {
			return strings.TrimSpace(parsed.Code)
		}
	}
	return ""
}

func (s *AzureBlobObjectStore) Put(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	return s.putCond(ctx, key, data, contentType, "", "")
}

func (s *AzureBlobObjectStore) PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	return s.putCond(ctx, key, data, contentType, "", "*")
}

func (s *AzureBlobObjectStore) PutIfMatch(ctx context.Context, key, etag string, data []byte, contentType string) (ObjectMeta, error) {
	return s.putCond(ctx, key, data, contentType, etag, "")
}

func (s *AzureBlobObjectStore) putCond(ctx context.Context, key string, data []byte, contentType, ifMatch, ifNoneMatch string) (ObjectMeta, error) {
	resp, err := s.doRequest(ctx, http.MethodPut, key, nil, data, contentType, ifMatch, ifNoneMatch, map[string]string{
		"x-ms-blob-type": "BlockBlob",
	})
	if err != nil {
		return ObjectMeta{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return ObjectMeta{
			Key:         key,
			Size:        int64(len(data)),
			ETag:        resp.Header.Get("ETag"),
			ContentType: contentType,
		}, nil
	}

	errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	code := parseAzureErrorCode(resp, errBody)

	switch resp.StatusCode {
	case http.StatusPreconditionFailed:
		if strings.HasPrefix(code, "Lease") {
			return ObjectMeta{}, fmt.Errorf("%w: %s", ErrAzureLeaseConflict, code)
		}
		return ObjectMeta{}, ErrPreconditionFailed
	case http.StatusConflict:
		if strings.HasPrefix(code, "Lease") {
			return ObjectMeta{}, fmt.Errorf("%w: %s", ErrAzureLeaseConflict, code)
		}
		if ifNoneMatch == "*" && code == "BlobAlreadyExists" {
			return ObjectMeta{}, ErrPreconditionFailed
		}
		return ObjectMeta{}, fmt.Errorf("azure PUT %s: status 409 (%s)", key, code)
	case http.StatusNotFound:
		if ifMatch != "" {
			return ObjectMeta{}, ErrPreconditionFailed
		}
	}
	return ObjectMeta{}, fmt.Errorf("azure PUT %s: status %d (%s)", key, resp.StatusCode, code)
}

func (s *AzureBlobObjectStore) Get(ctx context.Context, key string) ([]byte, ObjectMeta, error) {
	resp, err := s.doRequest(ctx, http.MethodGet, key, nil, nil, "", "", "", nil)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, ObjectMeta{}, ErrObjectNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, ObjectMeta{}, fmt.Errorf("azure GET %s: status %d", key, resp.StatusCode)
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	return data, ObjectMeta{
		Key:         key,
		Size:        int64(len(data)),
		ETag:        resp.Header.Get("ETag"),
		ContentType: resp.Header.Get("Content-Type"),
	}, nil
}

func (s *AzureBlobObjectStore) GetRange(ctx context.Context, key string, offset, limit int64) (io.ReadCloser, ObjectMeta, error) {
	extra := map[string]string{}
	if limit > 0 {
		extra["Range"] = fmt.Sprintf("bytes=%d-%d", offset, offset+limit-1)
	} else if offset > 0 {
		extra["Range"] = fmt.Sprintf("bytes=%d-", offset)
	}
	resp, err := s.doRequest(ctx, http.MethodGet, key, nil, nil, "", "", "", extra)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	if resp.StatusCode == http.StatusNotFound {
		_ = resp.Body.Close()
		return nil, ObjectMeta{}, ErrObjectNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_ = resp.Body.Close()
		return nil, ObjectMeta{}, fmt.Errorf("azure GET range %s: status %d", key, resp.StatusCode)
	}
	return resp.Body, ObjectMeta{
		Key:         key,
		Size:        resp.ContentLength,
		ETag:        resp.Header.Get("ETag"),
		ContentType: resp.Header.Get("Content-Type"),
	}, nil
}

func (s *AzureBlobObjectStore) Head(ctx context.Context, key string) (ObjectMeta, error) {
	resp, err := s.doRequest(ctx, http.MethodHead, key, nil, nil, "", "", "", nil)
	if err != nil {
		return ObjectMeta{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return ObjectMeta{}, ErrObjectNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ObjectMeta{}, fmt.Errorf("azure HEAD %s: status %d", key, resp.StatusCode)
	}
	sz, _ := strconv.ParseInt(resp.Header.Get("Content-Length"), 10, 64)
	return ObjectMeta{
		Key:         key,
		Size:        sz,
		ETag:        resp.Header.Get("ETag"),
		ContentType: resp.Header.Get("Content-Type"),
	}, nil
}

func (s *AzureBlobObjectStore) Delete(ctx context.Context, key string) error {
	resp, err := s.doRequest(ctx, http.MethodDelete, key, nil, nil, "", "", "", nil)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("azure DELETE %s: status %d", key, resp.StatusCode)
	}
	return nil
}

type azureEnumerationResults struct {
	Blobs struct {
		Blob []struct {
			Name       string `xml:"Name"`
			Properties struct {
				ContentLength int64  `xml:"Content-Length"`
				ETag          string `xml:"Etag"`
				ContentType   string `xml:"Content-Type"`
			} `xml:"Properties"`
		} `xml:"Blob"`
	} `xml:"Blobs"`
	NextMarker string `xml:"NextMarker"`
}

func (s *AzureBlobObjectStore) lookupListMarker(prefix, startAfter string) (string, bool) {
	if startAfter == "" {
		return "", false
	}
	s.markerMu.Lock()
	defer s.markerMu.Unlock()
	ent, ok := s.markers[azureMarkerKey{prefix: prefix, lastKey: startAfter}]
	if !ok {
		return "", false
	}
	if time.Since(ent.storedAt) > azureMarkerTTL {
		delete(s.markers, azureMarkerKey{prefix: prefix, lastKey: startAfter})
		return "", false
	}
	return ent.nextMarker, true
}

func (s *AzureBlobObjectStore) evictListMarker(prefix, startAfter string) {
	if startAfter == "" {
		return
	}
	s.markerMu.Lock()
	delete(s.markers, azureMarkerKey{prefix: prefix, lastKey: startAfter})
	s.markerMu.Unlock()
}

func (s *AzureBlobObjectStore) saveListMarker(prefix, lastKey, nextMarker string) {
	if lastKey == "" || nextMarker == "" {
		return
	}
	s.markerMu.Lock()
	defer s.markerMu.Unlock()
	if len(s.markers) >= azureMarkerCap {
		now := time.Now()
		for k, v := range s.markers {
			if now.Sub(v.storedAt) > azureMarkerTTL {
				delete(s.markers, k)
			}
		}
		if len(s.markers) >= azureMarkerCap {
			for k := range s.markers {
				delete(s.markers, k)
				break
			}
		}
	}
	s.markers[azureMarkerKey{prefix: prefix, lastKey: lastKey}] = azureMarkerEntry{
		nextMarker: nextMarker,
		storedAt:   time.Now(),
	}
}

func (s *AzureBlobObjectStore) List(ctx context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error) {
	var out []ObjectMeta
	marker, usingCachedMarker := s.lookupListMarker(prefix, startAfter)
	passedStartAfter := startAfter == "" || usingCachedMarker

	for {
		q := url.Values{}
		q.Set("restype", "container")
		q.Set("comp", "list")
		if prefix != "" {
			q.Set("prefix", prefix)
		}
		if marker != "" {
			q.Set("marker", marker)
		}
		if limit > 0 && passedStartAfter {
			rem := limit - len(out)
			if rem <= 0 {
				break
			}
			if rem > 5000 {
				rem = 5000
			}
			q.Set("maxresults", strconv.Itoa(rem))
		} else {
			q.Set("maxresults", "5000")
		}

		resp, err := s.doRequest(ctx, http.MethodGet, "", q, nil, "", "", "", nil)
		if err != nil {
			return nil, err
		}
		raw, rErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if rErr != nil {
			return nil, rErr
		}
		if resp.StatusCode == http.StatusBadRequest && usingCachedMarker {
			s.evictListMarker(prefix, startAfter)
			marker = ""
			usingCachedMarker = false
			passedStartAfter = startAfter == ""
			out = nil
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, fmt.Errorf("azure LIST prefix=%q: status %d", prefix, resp.StatusCode)
		}
		usingCachedMarker = false
		var parsed azureEnumerationResults
		if err := xml.Unmarshal(raw, &parsed); err != nil {
			return nil, fmt.Errorf("azure LIST decode XML: %w", err)
		}
		blobs := parsed.Blobs.Blob
		if !passedStartAfter && len(blobs) > 0 && blobs[len(blobs)-1].Name >= startAfter {
			passedStartAfter = true
		}
		for i, b := range blobs {
			if startAfter != "" && b.Name <= startAfter {
				continue
			}
			passedStartAfter = true
			out = append(out, ObjectMeta{
				Key:         b.Name,
				Size:        b.Properties.ContentLength,
				ETag:        b.Properties.ETag,
				ContentType: b.Properties.ContentType,
			})
			if limit > 0 && len(out) >= limit {
				if i == len(blobs)-1 && parsed.NextMarker != "" {
					s.saveListMarker(prefix, out[len(out)-1].Key, parsed.NextMarker)
				}
				return out, nil
			}
		}
		if parsed.NextMarker == "" {
			break
		}
		marker = parsed.NextMarker
	}
	return out, nil
}

// AcquireBlobLease obtains a native Azure Blob Lease (durationSec 15-60, or -1 for infinite).
// Fencing remains backed by ETag CAS + monotonic epochs in s3store.
func (s *AzureBlobObjectStore) AcquireBlobLease(ctx context.Context, key, proposedLeaseID string, durationSec int) (string, error) {
	q := url.Values{}
	q.Set("comp", "lease")
	extra := map[string]string{
		"x-ms-lease-action":   "acquire",
		"x-ms-lease-duration": strconv.Itoa(durationSec),
	}
	if proposedLeaseID != "" {
		extra["x-ms-proposed-lease-id"] = proposedLeaseID
	}
	resp, err := s.doRequest(ctx, http.MethodPut, key, q, nil, "", "", "", extra)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return resp.Header.Get("x-ms-lease-id"), nil
	}
	errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	code := parseAzureErrorCode(resp, errBody)
	if resp.StatusCode == http.StatusConflict || resp.StatusCode == http.StatusPreconditionFailed {
		return "", fmt.Errorf("%w: %s", ErrAzureLeaseConflict, code)
	}
	return "", fmt.Errorf("azure acquire lease %s: status %d (%s)", key, resp.StatusCode, code)
}

// RenewBlobLease renews an active Azure native blob lease.
func (s *AzureBlobObjectStore) RenewBlobLease(ctx context.Context, key, leaseID string) error {
	q := url.Values{}
	q.Set("comp", "lease")
	resp, err := s.doRequest(ctx, http.MethodPut, key, q, nil, "", "", "", map[string]string{
		"x-ms-lease-action": "renew",
		"x-ms-lease-id":     leaseID,
	})
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	code := parseAzureErrorCode(resp, errBody)
	if resp.StatusCode == http.StatusConflict || resp.StatusCode == http.StatusPreconditionFailed {
		return fmt.Errorf("%w: %s", ErrAzureLeaseConflict, code)
	}
	return fmt.Errorf("azure renew lease %s: status %d (%s)", key, resp.StatusCode, code)
}

// ReleaseBlobLease releases an active Azure native blob lease.
func (s *AzureBlobObjectStore) ReleaseBlobLease(ctx context.Context, key, leaseID string) error {
	q := url.Values{}
	q.Set("comp", "lease")
	resp, err := s.doRequest(ctx, http.MethodPut, key, q, nil, "", "", "", map[string]string{
		"x-ms-lease-action": "release",
		"x-ms-lease-id":     leaseID,
	})
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	code := parseAzureErrorCode(resp, errBody)
	if resp.StatusCode == http.StatusConflict || resp.StatusCode == http.StatusPreconditionFailed {
		return fmt.Errorf("%w: %s", ErrAzureLeaseConflict, code)
	}
	return fmt.Errorf("azure release lease %s: status %d (%s)", key, resp.StatusCode, code)
}
