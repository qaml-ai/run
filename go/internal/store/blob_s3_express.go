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
	"sort"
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

// S3ExpressConfig configures an S3 Express One Zone directory bucket S3ObjectStore.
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

type s3ExpressState struct {
	sessionMode string

	sessMu     sync.RWMutex
	session    *ExpressSessionCredentials
	refreshMu  sync.Mutex
	createsCnt int64
}

// NewS3ExpressObjectStore constructs an S3ObjectStore configured for AWS S3 Express One Zone
// directory buckets (CreateSession auth, x-amz-s3session-token, trailing-slash prefixes,
// no start-after, sorted client-side listing).
func NewS3ExpressObjectStore(cfg S3ExpressConfig) *S3ObjectStore {
	if cfg.Region == "" {
		cfg.Region = "us-east-1"
	}
	if cfg.SessionMode == "" {
		cfg.SessionMode = "ReadWrite"
	}
	ep := strings.TrimRight(cfg.Endpoint, "/")
	if ep == "" {
		if cfg.AZID != "" {
			ep = fmt.Sprintf("https://%s.s3express-%s.%s.amazonaws.com", cfg.Bucket, cfg.AZID, cfg.Region)
		} else {
			ep = fmt.Sprintf("https://%s.s3express.%s.amazonaws.com", cfg.Bucket, cfg.Region)
		}
	}
	cli := cfg.Client
	if cli == nil {
		cli = &http.Client{Timeout: 15 * time.Second}
	}
	return &S3ObjectStore{
		Endpoint:  ep,
		Bucket:    cfg.Bucket,
		Region:    cfg.Region,
		AccessKey: cfg.AccessKey,
		SecretKey: cfg.SecretKey,
		Client:    cli,
		express: &s3ExpressState{
			sessionMode: cfg.SessionMode,
		},
	}
}

func (e *s3ExpressState) createSessionCount() int64 {
	e.sessMu.RLock()
	defer e.sessMu.RUnlock()
	return e.createsCnt
}

func (e *s3ExpressState) buildURL(endpoint, bucket, key, rawQuery string) (string, error) {
	if !(strings.Contains(endpoint, ".amazonaws.com") && strings.HasPrefix(endpoint, "https://"+bucket+".")) {
		return buildS3URL(endpoint, bucket, key, rawQuery)
	}
	base, err := url.Parse(endpoint)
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

func (e *s3ExpressState) getSession(ctx context.Context, s *S3ObjectStore, forceRefresh bool) (*ExpressSessionCredentials, error) {
	if !forceRefresh {
		e.sessMu.RLock()
		cur := e.session
		e.sessMu.RUnlock()
		if cur != nil && time.Until(cur.Expiration) > 60*time.Second {
			return cur, nil
		}
	}

	e.refreshMu.Lock()
	defer e.refreshMu.Unlock()

	if !forceRefresh {
		e.sessMu.RLock()
		cur := e.session
		e.sessMu.RUnlock()
		if cur != nil && time.Until(cur.Expiration) > 60*time.Second {
			return cur, nil
		}
	}

	rawURL, err := e.buildURL(s.Endpoint, s.Bucket, "", "session=")
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	signAWSV4(req, s.Region, "s3express", s.AccessKey, s.SecretKey, "session=", nil, map[string]string{
		"x-amz-create-session-mode": e.sessionMode,
	})
	resp, err := s.Client.Do(req)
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
	e.sessMu.Lock()
	e.session = creds
	e.createsCnt++
	e.sessMu.Unlock()
	return creds, nil
}

func (e *s3ExpressState) signAndDo(ctx context.Context, s *S3ObjectStore, method, key string, query url.Values, body []byte, headers map[string]string) (*http.Response, error) {
	refreshed := false
	for attempt := 0; attempt < 5; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		creds, err := e.getSession(ctx, s, refreshed)
		if err != nil {
			return nil, err
		}
		canonQuery := canonicalQueryString(query)
		rawURL, err := e.buildURL(s.Endpoint, s.Bucket, key, canonQuery)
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
		signAWSV4(req, s.Region, "s3express", creds.AccessKeyID, creds.SecretAccessKey, canonQuery, body, hdrs)

		resp, err := s.Client.Do(req)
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
			resp.Body = io.NopCloser(bytes.NewReader(rawErr))
			return resp, nil
		}
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable {
			_ = resp.Body.Close()
			if attempt == 4 {
				return nil, fmt.Errorf("s3express %s %s: status %d after retries", method, key, resp.StatusCode)
			}
			backoff := time.Duration(5*(1<<attempt)+rand.Intn(10)) * time.Millisecond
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
	return nil, errors.New("s3express request exceeded retry budget")
}

// expressWirePrefix returns a directory-bucket-valid prefix (either empty or ending in "/").
func expressWirePrefix(prefix string) string {
	if prefix == "" || strings.HasSuffix(prefix, "/") {
		return prefix
	}
	if idx := strings.LastIndex(prefix, "/"); idx >= 0 {
		return prefix[:idx+1]
	}
	return ""
}

// listExpress implements ObjectStore.List on S3 Express directory buckets:
// - never sends `start-after` (HTTP 501 on directory buckets);
// - widens non-trailing-slash prefixes to the enclosing directory prefix;
// - fetches all pages for the prefix with `continuation-token`;
// - filters prefix + startAfter, sorts keys lexicographically, and applies limit.
func (s *S3ObjectStore) listExpress(ctx context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error) {
	wirePrefix := expressWirePrefix(prefix)
	var all []ObjectMeta
	contToken := ""

	for {
		q := url.Values{}
		q.Set("list-type", "2")
		if wirePrefix != "" {
			q.Set("prefix", wirePrefix)
		}
		if contToken != "" {
			q.Set("continuation-token", contToken)
		}
		q.Set("max-keys", strconv.Itoa(1000))

		resp, err := s.signAndDo(ctx, http.MethodGet, "", q, nil, nil)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("s3_express LIST prefix=%q: status %d", prefix, resp.StatusCode)
		}
		var parsed listBucketResultXML
		decodeErr := xml.NewDecoder(resp.Body).Decode(&parsed)
		_ = resp.Body.Close()
		if decodeErr != nil {
			return nil, fmt.Errorf("s3_express LIST decode XML: %w", decodeErr)
		}
		for _, c := range parsed.Contents {
			if prefix != "" && !strings.HasPrefix(c.Key, prefix) {
				continue
			}
			if startAfter != "" && c.Key <= startAfter {
				continue
			}
			all = append(all, ObjectMeta{Key: c.Key, Size: c.Size, ETag: c.ETag})
		}
		// Directory buckets are unordered. Keep the smallest limit keys
		// across pages, dropping references to discarded page data.
		if limit > 0 && len(all) > limit && len(all)-limit >= limit {
			sort.Slice(all, func(i, j int) bool { return all[i].Key < all[j].Key })
			clear(all[limit:])
			all = all[:limit]
		}
		if !parsed.IsTruncated {
			break
		}
		if parsed.NextContinuationToken == "" || parsed.NextContinuationToken == contToken {
			return nil, fmt.Errorf("S3 LIST continuation token did not advance")
		}
		contToken = parsed.NextContinuationToken
	}

	sort.Slice(all, func(i, j int) bool { return all[i].Key < all[j].Key })
	if limit > 0 && len(all) > limit {
		all = all[:limit]
	}
	return all, nil
}
