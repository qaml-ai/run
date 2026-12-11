package store

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ExpressSessionCredentials represents short-lived S3 Express One Zone CreateSession credentials.
type ExpressSessionCredentials struct {
	SessionToken    string
	AccessKeyID     string
	SecretAccessKey string
	Expiration      time.Time
}

// S3ExpressConfig configures an S3 Express One Zone directory bucket ObjectStore.
type S3ExpressConfig struct {
	Endpoint    string // Optional explicit mock or zonal endpoint (e.g. https://<bucket>.s3express-<az>.<region>.amazonaws.com)
	Bucket      string // Directory bucket name (e.g. camelrun--use1-az4--x-s3)
	Region      string
	AZID        string
	AccessKey   string
	SecretKey   string
	SessionMode string // ReadWrite (default) or ReadOnly
	Client      *http.Client
}

// S3ExpressObjectStore implements ObjectStore against an AWS S3 Express One Zone
// directory bucket using CreateSession auth (`x-amz-s3session-token`), zonal endpoints,
// and single-AZ conditional writes (`If-None-Match: *` and `If-Match`, mapping both 409 & 412).
type S3ExpressObjectStore struct {
	cfg    S3ExpressConfig
	client *http.Client

	sessMu     sync.RWMutex
	session    *ExpressSessionCredentials
	refreshMu  sync.Mutex
	createsCnt int64
}

// NewS3ExpressObjectStore constructs an S3 Express One Zone ObjectStore.
func NewS3ExpressObjectStore(cfg S3ExpressConfig) *S3ExpressObjectStore {
	if cfg.Region == "" {
		cfg.Region = "us-east-1"
	}
	if cfg.SessionMode == "" {
		cfg.SessionMode = "ReadWrite"
	}
	cli := cfg.Client
	if cli == nil {
		cli = &http.Client{Timeout: 15 * time.Second}
	}
	cfg.Endpoint = strings.TrimRight(cfg.Endpoint, "/")
	return &S3ExpressObjectStore{
		cfg:    cfg,
		client: cli,
	}
}

// CreateSessionCount returns how many CreateSession calls have been performed (testing/telemetry).
func (s *S3ExpressObjectStore) CreateSessionCount() int64 {
	s.sessMu.RLock()
	defer s.sessMu.RUnlock()
	return s.createsCnt
}

func (s *S3ExpressObjectStore) baseEndpoint() string {
	if s.cfg.Endpoint != "" {
		return s.cfg.Endpoint
	}
	if s.cfg.AZID != "" {
		return fmt.Sprintf("https://%s.s3express-%s.%s.amazonaws.com", s.cfg.Bucket, s.cfg.AZID, s.cfg.Region)
	}
	return fmt.Sprintf("https://%s.s3express.%s.amazonaws.com", s.cfg.Bucket, s.cfg.Region)
}

func (s *S3ExpressObjectStore) useVirtualHost() bool {
	ep := s.baseEndpoint()
	return strings.Contains(ep, ".amazonaws.com") && strings.HasPrefix(ep, "https://"+s.cfg.Bucket+".")
}

func (s *S3ExpressObjectStore) buildExpressURL(key, rawQuery string) (string, error) {
	ep := s.baseEndpoint()
	if !s.useVirtualHost() {
		return buildS3URL(ep, s.cfg.Bucket, key, rawQuery)
	}
	base, err := url.Parse(ep)
	if err != nil {
		return "", err
	}
	clean := strings.TrimPrefix(key, "/")
	if clean == "" {
		base.Path = "/"
	} else {
		parts := strings.Split(clean, "/")
		for i, p := range parts {
			parts[i] = url.PathEscape(p)
		}
		base.Path = "/" + strings.Join(parts, "/")
	}
	base.RawQuery = rawQuery
	return base.String(), nil
}

type createSessionResultXML struct {
	Credentials struct {
		SessionToken    string `xml:"SessionToken"`
		AccessKeyID     string `xml:"AccessKeyId"`
		SecretAccessKey string `xml:"SecretAccessKey"`
		Expiration      string `xml:"Expiration"`
	} `xml:"Credentials"`
}

func (s *S3ExpressObjectStore) getSession(ctx context.Context, forceRefresh bool) (*ExpressSessionCredentials, error) {
	if !forceRefresh {
		s.sessMu.RLock()
		cur := s.session
		s.sessMu.RUnlock()
		if cur != nil && time.Until(cur.Expiration) > 60*time.Second {
			return cur, nil
		}
	}

	s.refreshMu.Lock()
	defer s.refreshMu.Unlock()

	if !forceRefresh {
		s.sessMu.RLock()
		cur := s.session
		s.sessMu.RUnlock()
		if cur != nil && time.Until(cur.Expiration) > 60*time.Second {
			return cur, nil
		}
	}

	q := url.Values{}
	q.Set("session", "")
	rawURL, err := s.buildExpressURL("", "session=")
	if err != nil {
		return nil, err
	}
	// AWS CreateSession uses query `?session` without empty `=` in canonical query or with empty value.
	canonQ := "session="
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	signAWSV4(req, s.cfg.Region, "s3express", s.cfg.AccessKey, s.cfg.SecretKey, canonQ, nil, map[string]string{
		"x-amz-create-session-mode": s.cfg.SessionMode,
	})
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("s3express CreateSession: %w", err)
	}
	body, rErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	_ = resp.Body.Close()
	if rErr != nil {
		return nil, rErr
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("s3express CreateSession status %d", resp.StatusCode)
	}
	var parsed createSessionResultXML
	if err := xml.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("s3express CreateSession decode XML: %w", err)
	}
	if parsed.Credentials.SessionToken == "" || parsed.Credentials.AccessKeyID == "" {
		return nil, errors.New("s3express CreateSession returned incomplete credentials")
	}
	exp := time.Now().Add(5 * time.Minute)
	if parsed.Credentials.Expiration != "" {
		if t, pErr := time.Parse(time.RFC3339, parsed.Credentials.Expiration); pErr == nil {
			exp = t
		}
	}
	creds := &ExpressSessionCredentials{
		SessionToken:    parsed.Credentials.SessionToken,
		AccessKeyID:     parsed.Credentials.AccessKeyID,
		SecretAccessKey: parsed.Credentials.SecretAccessKey,
		Expiration:      exp,
	}
	s.sessMu.Lock()
	s.session = creds
	s.createsCnt++
	s.sessMu.Unlock()
	return creds, nil
}

func (s *S3ExpressObjectStore) signAndDo(ctx context.Context, method, key string, query url.Values, body []byte, headers map[string]string) (*http.Response, error) {
	refreshed := false
	for attempt := 0; attempt < 5; attempt++ {
		creds, err := s.getSession(ctx, refreshed)
		if err != nil {
			return nil, err
		}
		canonQuery := canonicalQueryString(query)
		rawURL, err := s.buildExpressURL(key, canonQuery)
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
		hdrs := make(map[string]string, len(headers)+1)
		for k, v := range headers {
			hdrs[k] = v
		}
		hdrs["x-amz-s3session-token"] = creds.SessionToken
		signAWSV4(req, s.cfg.Region, "s3express", creds.AccessKeyID, creds.SecretAccessKey, canonQuery, body, hdrs)

		resp, err := s.client.Do(req)
		if err != nil {
			return nil, err
		}
		if (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) && !refreshed {
			rawErr, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			if strings.Contains(string(rawErr), "ExpiredToken") || resp.StatusCode == http.StatusUnauthorized {
				refreshed = true
				continue
			}
			// Non-expired 403 -> surface directly
			resp.Body = io.NopCloser(bytes.NewReader(rawErr))
			return resp, nil
		}
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable {
			_ = resp.Body.Close()
			backoff := time.Duration(5*(1<<attempt)+rand.Intn(10)) * time.Millisecond
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(backoff):
			}
			continue
		}
		return resp, nil
	}
	return nil, errors.New("s3express request exceeded retry budget")
}

func (s *S3ExpressObjectStore) Put(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	return s.putCond(ctx, key, data, contentType, nil)
}

func (s *S3ExpressObjectStore) PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	return s.putCond(ctx, key, data, contentType, map[string]string{"If-None-Match": "*"})
}

func (s *S3ExpressObjectStore) PutIfMatch(ctx context.Context, key, etag string, data []byte, contentType string) (ObjectMeta, error) {
	return s.putCond(ctx, key, data, contentType, map[string]string{"If-Match": etag})
}

func (s *S3ExpressObjectStore) putCond(ctx context.Context, key string, data []byte, contentType string, extra map[string]string) (ObjectMeta, error) {
	hdrs := map[string]string{"Content-Type": contentType}
	for k, v := range extra {
		hdrs[k] = v
	}
	resp, err := s.signAndDo(ctx, http.MethodPut, key, nil, data, hdrs)
	if err != nil {
		return ObjectMeta{}, err
	}
	defer resp.Body.Close()
	// S3 Express returns 412 PreconditionFailed or 409 ConditionalRequestConflict.
	if resp.StatusCode == http.StatusPreconditionFailed || resp.StatusCode == http.StatusConflict {
		return ObjectMeta{}, ErrPreconditionFailed
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ObjectMeta{}, fmt.Errorf("s3express PUT %s: status %d", key, resp.StatusCode)
	}
	return ObjectMeta{
		Key:         key,
		Size:        int64(len(data)),
		ETag:        resp.Header.Get("ETag"),
		ContentType: contentType,
	}, nil
}

func (s *S3ExpressObjectStore) Get(ctx context.Context, key string) ([]byte, ObjectMeta, error) {
	resp, err := s.signAndDo(ctx, http.MethodGet, key, nil, nil, nil)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, ObjectMeta{}, ErrObjectNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, ObjectMeta{}, fmt.Errorf("s3express GET %s: status %d", key, resp.StatusCode)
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

func (s *S3ExpressObjectStore) GetRange(ctx context.Context, key string, offset, limit int64) (io.ReadCloser, ObjectMeta, error) {
	hdrs := map[string]string{}
	if limit > 0 {
		hdrs["Range"] = fmt.Sprintf("bytes=%d-%d", offset, offset+limit-1)
	} else if offset > 0 {
		hdrs["Range"] = fmt.Sprintf("bytes=%d-", offset)
	}
	resp, err := s.signAndDo(ctx, http.MethodGet, key, nil, nil, hdrs)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	if resp.StatusCode == http.StatusNotFound {
		_ = resp.Body.Close()
		return nil, ObjectMeta{}, ErrObjectNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_ = resp.Body.Close()
		return nil, ObjectMeta{}, fmt.Errorf("s3express GET range %s: status %d", key, resp.StatusCode)
	}
	return resp.Body, ObjectMeta{
		Key:         key,
		Size:        resp.ContentLength,
		ETag:        resp.Header.Get("ETag"),
		ContentType: resp.Header.Get("Content-Type"),
	}, nil
}

func (s *S3ExpressObjectStore) Head(ctx context.Context, key string) (ObjectMeta, error) {
	resp, err := s.signAndDo(ctx, http.MethodHead, key, nil, nil, nil)
	if err != nil {
		return ObjectMeta{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return ObjectMeta{}, ErrObjectNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ObjectMeta{}, fmt.Errorf("s3express HEAD %s: status %d", key, resp.StatusCode)
	}
	sz, _ := strconv.ParseInt(resp.Header.Get("Content-Length"), 10, 64)
	return ObjectMeta{
		Key:         key,
		Size:        sz,
		ETag:        resp.Header.Get("ETag"),
		ContentType: resp.Header.Get("Content-Type"),
	}, nil
}

func (s *S3ExpressObjectStore) Delete(ctx context.Context, key string) error {
	resp, err := s.signAndDo(ctx, http.MethodDelete, key, nil, nil, nil)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("s3express DELETE %s: status %d", key, resp.StatusCode)
	}
	return nil
}

// DeleteIfMatch executes an S3 Express conditional delete guarded by ETag (`If-Match`).
func (s *S3ExpressObjectStore) DeleteIfMatch(ctx context.Context, key, etag string) error {
	resp, err := s.signAndDo(ctx, http.MethodDelete, key, nil, nil, map[string]string{"If-Match": etag})
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusPreconditionFailed || resp.StatusCode == http.StatusConflict {
		return ErrPreconditionFailed
	}
	if resp.StatusCode == http.StatusNotFound {
		return ErrObjectNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("s3express DELETE If-Match %s: status %d", key, resp.StatusCode)
	}
	return nil
}

func (s *S3ExpressObjectStore) List(ctx context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error) {
	var out []ObjectMeta
	contToken := ""
	for {
		q := url.Values{}
		q.Set("list-type", "2")
		if prefix != "" {
			q.Set("prefix", prefix)
		}
		if startAfter != "" && contToken == "" {
			q.Set("start-after", startAfter)
		}
		if contToken != "" {
			q.Set("continuation-token", contToken)
		}
		maxK := 1000
		if limit > 0 {
			rem := limit - len(out)
			if rem <= 0 {
				break
			}
			if rem < maxK {
				maxK = rem
			}
		}
		q.Set("max-keys", strconv.Itoa(maxK))

		resp, err := s.signAndDo(ctx, http.MethodGet, "", q, nil, nil)
		if err != nil {
			return nil, err
		}
		raw, rErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if rErr != nil {
			return nil, rErr
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, fmt.Errorf("s3express LIST prefix=%q: status %d", prefix, resp.StatusCode)
		}
		var parsed listBucketResultXML
		if err := xml.Unmarshal(raw, &parsed); err != nil {
			return nil, fmt.Errorf("s3express LIST decode XML: %w", err)
		}
		for _, c := range parsed.Contents {
			out = append(out, ObjectMeta{Key: c.Key, Size: c.Size, ETag: c.ETag})
			if limit > 0 && len(out) >= limit {
				return out, nil
			}
		}
		if !parsed.IsTruncated || parsed.NextContinuationToken == "" {
			break
		}
		contToken = parsed.NextContinuationToken
	}
	return out, nil
}
