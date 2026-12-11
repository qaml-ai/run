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
	"time"
)

const azureAPIVersion = "2023-11-03"

// AzureBlobConfig configures an Azure Blob Storage Premium Block Blob ObjectStore (ZRS or LRS).
type AzureBlobConfig struct {
	Endpoint   string // Optional Azurite/mock or https://<account>.blob.core.windows.net
	Account    string
	Key        string // Base64 SharedKey
	Container  string
	Redundancy string // "zrs" (default) or "lrs"
	UseLeases  bool
	Client     *http.Client
}

// AzureBlobObjectStore implements ObjectStore using Azure Blob Storage REST SharedKey auth,
// conditional ETag writes (`If-None-Match: *` and `If-Match`), and optional native blob leases.
type AzureBlobObjectStore struct {
	cfg      AzureBlobConfig
	keyBytes []byte
	client   *http.Client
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
	if cfg.Redundancy == "" {
		cfg.Redundancy = "zrs"
	}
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
	}, nil
}

// Redundancy returns the configured storage redundancy ("zrs" or "lrs").
func (s *AzureBlobObjectStore) Redundancy() string {
	return s.cfg.Redundancy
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

	var clStr string
	if contentLen > 0 || req.Method == http.MethodPut || req.Method == http.MethodPost {
		clStr = strconv.FormatInt(contentLen, 10)
		req.Header.Set("Content-Length", clStr)
	}

	// CanonicalizedHeaders (x-ms-* sorted lowercase)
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

	// CanonicalizedResource: /account/container[/blob] + sorted query params
	ep, _ := url.Parse(s.cfg.Endpoint)
	epPath := strings.TrimRight(ep.Path, "/")
	resPath := req.URL.EscapedPath()
	if epPath != "" && strings.HasPrefix(resPath, epPath+"/") {
		resPath = "/" + s.cfg.Account + strings.TrimPrefix(resPath, epPath)
	} else if !strings.HasPrefix(resPath, "/"+s.cfg.Account+"/") {
		resPath = "/" + s.cfg.Account + resPath
	}

	var cr strings.Builder
	cr.WriteString(resPath)
	if len(query) > 0 {
		qKeys := make([]string, 0, len(query))
		for k := range query {
			qKeys = append(qKeys, strings.ToLower(k))
		}
		sort.Strings(qKeys)
		for _, lk := range qKeys {
			vals := append([]string(nil), query[lk]...)
			for origK, origVals := range query {
				if strings.ToLower(origK) == lk {
					vals = origVals
					break
				}
			}
			sort.Strings(vals)
			cr.WriteByte('\n')
			cr.WriteString(lk)
			cr.WriteByte(':')
			cr.WriteString(strings.Join(vals, ","))
		}
	}

	stringToSign := strings.Join([]string{
		req.Method,
		"", // Content-Encoding
		"", // Content-Language
		clStr,
		"", // Content-MD5
		contentType,
		"", // Date
		"", // If-Modified-Since
		ifMatch,
		ifNoneMatch,
		"", // If-Unmodified-Since
		req.Header.Get("Range"),
		strings.TrimSuffix(ch.String(), "\n"),
		cr.String(),
	}, "\n")

	mac := hmac.New(sha256.New, s.keyBytes)
	_, _ = mac.Write([]byte(stringToSign))
	sig := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	req.Header.Set("Authorization", fmt.Sprintf("SharedKey %s:%s", s.cfg.Account, sig))
}

func (s *AzureBlobObjectStore) doRequest(ctx context.Context, method, key string, query url.Values, body []byte, contentType, ifMatch, ifNoneMatch string, extra map[string]string) (*http.Response, error) {
	for attempt := 0; attempt < 5; attempt++ {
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
			backoff := time.Duration(10*(1<<attempt)+rand.Intn(15)) * time.Millisecond
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(backoff):
			}
			continue
		}
		return resp, nil
	}
	return nil, errors.New("azure blob request exceeded retry budget")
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
	if resp.StatusCode == http.StatusPreconditionFailed || resp.StatusCode == http.StatusConflict ||
		(ifMatch != "" && resp.StatusCode == http.StatusNotFound) {
		return ObjectMeta{}, ErrPreconditionFailed
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ObjectMeta{}, fmt.Errorf("azure PUT %s: status %d", key, resp.StatusCode)
	}
	return ObjectMeta{
		Key:         key,
		Size:        int64(len(data)),
		ETag:        resp.Header.Get("ETag"),
		ContentType: contentType,
	}, nil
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

func (s *AzureBlobObjectStore) List(ctx context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error) {
	var out []ObjectMeta
	marker := ""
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
		if limit > 0 && startAfter == "" {
			rem := limit - len(out)
			if rem <= 0 {
				break
			}
			if rem > 5000 {
				rem = 5000
			}
			q.Set("maxresults", strconv.Itoa(rem))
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
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, fmt.Errorf("azure LIST prefix=%q: status %d", prefix, resp.StatusCode)
		}
		var parsed azureEnumerationResults
		if err := xml.Unmarshal(raw, &parsed); err != nil {
			return nil, fmt.Errorf("azure LIST decode XML: %w", err)
		}
		for _, b := range parsed.Blobs.Blob {
			if startAfter != "" && b.Name <= startAfter {
				continue
			}
			out = append(out, ObjectMeta{
				Key:         b.Name,
				Size:        b.Properties.ContentLength,
				ETag:        b.Properties.ETag,
				ContentType: b.Properties.ContentType,
			})
			if limit > 0 && len(out) >= limit {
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
	if resp.StatusCode == http.StatusConflict || resp.StatusCode == http.StatusPreconditionFailed {
		return "", ErrPreconditionFailed
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("azure acquire lease %s: status %d", key, resp.StatusCode)
	}
	return resp.Header.Get("x-ms-lease-id"), nil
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
	if resp.StatusCode == http.StatusConflict || resp.StatusCode == http.StatusPreconditionFailed {
		return ErrPreconditionFailed
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("azure renew lease %s: status %d", key, resp.StatusCode)
	}
	return nil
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
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("azure release lease %s: status %d", key, resp.StatusCode)
	}
	return nil
}
