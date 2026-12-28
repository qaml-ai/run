package store

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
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

// S3ObjectStore implements ObjectStore over any S3-compatible endpoint (Cloudflare R2, AWS S3,
// MinIO, and AWS S3 Express One Zone via NewS3ExpressObjectStore) using pure Go AWS SigV4
// signing with zero external SDK dependencies.
type S3ObjectStore struct {
	Endpoint  string
	Bucket    string
	Region    string
	AccessKey string
	SecretKey string
	Client    *http.Client

	express *s3ExpressState
}

// NewS3ObjectStore constructs an S3ObjectStore client.
func NewS3ObjectStore(endpoint, bucket, region, accessKey, secretKey string) *S3ObjectStore {
	if region == "" {
		region = "auto"
	}
	return &S3ObjectStore{
		Endpoint:  strings.TrimRight(endpoint, "/"),
		Bucket:    bucket,
		Region:    region,
		AccessKey: accessKey,
		SecretKey: secretKey,
		Client:    &http.Client{Timeout: 30 * time.Second},
	}
}

// CreateSessionCount returns how many CreateSession calls have been performed when backed by S3 Express.
func (s *S3ObjectStore) CreateSessionCount() int64 {
	if s.express == nil {
		return 0
	}
	return s.express.createSessionCount()
}

func buildS3URL(endpoint, bucket, key, rawQuery string) (string, error) {
	base, err := url.Parse(endpoint)
	if err != nil {
		return "", err
	}
	prefix := strings.TrimRight(base.Path, "/") + "/" + bucket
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
	base.RawQuery = rawQuery
	return base.String(), nil
}

func (s *S3ObjectStore) buildURL(key string, rawQuery string) (string, error) {
	if s.express != nil {
		return s.express.buildURL(s.Endpoint, s.Bucket, key, rawQuery)
	}
	return buildS3URL(s.Endpoint, s.Bucket, key, rawQuery)
}

// awsQueryEscape encodes according to RFC 3986 for AWS SigV4 canonical query string (%20 for space, keep ~).
func awsQueryEscape(s string) string {
	esc := url.QueryEscape(s)
	esc = strings.ReplaceAll(esc, "+", "%20")
	esc = strings.ReplaceAll(esc, "*", "%2A")
	esc = strings.ReplaceAll(esc, "%7E", "~")
	return esc
}

func canonicalQueryString(q url.Values) string {
	if len(q) == 0 {
		return ""
	}
	type pair struct{ k, v string }
	var pairs []pair
	for k, vals := range q {
		ek := awsQueryEscape(k)
		if len(vals) == 0 {
			pairs = append(pairs, pair{k: ek, v: ""})
			continue
		}
		for _, v := range vals {
			pairs = append(pairs, pair{k: ek, v: awsQueryEscape(v)})
		}
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].k != pairs[j].k {
			return pairs[i].k < pairs[j].k
		}
		return pairs[i].v < pairs[j].v
	})
	var b strings.Builder
	for i, p := range pairs {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(p.k)
		b.WriteByte('=')
		b.WriteString(p.v)
	}
	return b.String()
}

func signAWSV4(req *http.Request, region, service, accessKey, secretKey, canonQuery string, body []byte, extraHeaders map[string]string) {
	now := time.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")

	payloadSum := sha256.Sum256(body)
	payloadHash := hex.EncodeToString(payloadSum[:])

	req.Header.Set("Host", req.URL.Host)
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)
	for k, v := range extraHeaders {
		if v != "" {
			req.Header.Set(k, v)
		}
	}

	signedHeaderKeys := make([]string, 0, len(req.Header))
	canonHeadersMap := make(map[string]string, len(req.Header))
	for k, vals := range req.Header {
		lk := strings.ToLower(k)
		signedHeaderKeys = append(signedHeaderKeys, lk)
		canonHeadersMap[lk] = strings.TrimSpace(strings.Join(vals, ","))
	}
	sort.Strings(signedHeaderKeys)

	var ch strings.Builder
	for _, k := range signedHeaderKeys {
		ch.WriteString(k)
		ch.WriteByte(':')
		ch.WriteString(canonHeadersMap[k])
		ch.WriteByte('\n')
	}
	signedHeaders := strings.Join(signedHeaderKeys, ";")

	escapedPath := req.URL.EscapedPath()
	if escapedPath == "" {
		escapedPath = "/"
	}
	canonicalReq := strings.Join([]string{
		req.Method,
		escapedPath,
		canonQuery,
		ch.String(),
		signedHeaders,
		payloadHash,
	}, "\n")

	crSum := sha256.Sum256([]byte(canonicalReq))
	scope := fmt.Sprintf("%s/%s/%s/aws4_request", dateStamp, region, service)
	stringToSign := fmt.Sprintf("AWS4-HMAC-SHA256\n%s\n%s\n%s", amzDate, scope, hex.EncodeToString(crSum[:]))

	kDate := hmacSHA256([]byte("AWS4"+secretKey), dateStamp)
	kRegion := hmacSHA256(kDate, region)
	kService := hmacSHA256(kRegion, service)
	kSigning := hmacSHA256(kService, "aws4_request")
	sig := hex.EncodeToString(hmacSHA256(kSigning, stringToSign))

	authz := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		accessKey, scope, signedHeaders, sig)
	req.Header.Set("Authorization", authz)
}

func (s *S3ObjectStore) signAndDoOnce(ctx context.Context, method, key string, query url.Values, body []byte, headers map[string]string) (*http.Response, error) {
	canonQuery := canonicalQueryString(query)
	rawURL, err := s.buildURL(key, canonQuery)
	if err != nil {
		return nil, err
	}
	var bodyReader io.Reader
	if body != nil {
		bodyReader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, rawURL, bodyReader)
	if err != nil {
		return nil, err
	}
	signAWSV4(req, s.Region, "s3", s.AccessKey, s.SecretKey, canonQuery, body, headers)
	return s.Client.Do(req)
}

func (s *S3ObjectStore) signAndDo(ctx context.Context, method, key string, query url.Values, body []byte, headers map[string]string) (*http.Response, error) {
	if s.express != nil {
		return s.express.signAndDo(ctx, s, method, key, query, body, headers)
	}
	const maxAttempts = 6
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		resp, err := s.signAndDoOnce(ctx, method, key, query, body, headers)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode != http.StatusTooManyRequests && resp.StatusCode != http.StatusServiceUnavailable {
			return resp, nil
		}
		if attempt == maxAttempts-1 {
			return resp, nil
		}
		_ = resp.Body.Close()
		backoff := time.Duration(10*(1<<attempt)+rand.Intn(15)) * time.Millisecond
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
	return nil, errors.New("s3 request exceeded retry budget")
}

func hmacSHA256(key []byte, data string) []byte {
	m := hmac.New(sha256.New, key)
	_, _ = m.Write([]byte(data))
	return m.Sum(nil)
}

func (s *S3ObjectStore) Put(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	return s.putCond(ctx, key, data, contentType, nil)
}

func (s *S3ObjectStore) PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (ObjectMeta, error) {
	return s.putCond(ctx, key, data, contentType, map[string]string{"If-None-Match": "*"})
}

func (s *S3ObjectStore) PutIfMatch(ctx context.Context, key, etag string, data []byte, contentType string) (ObjectMeta, error) {
	return s.putCond(ctx, key, data, contentType, map[string]string{"If-Match": etag})
}

func (s *S3ObjectStore) putCond(ctx context.Context, key string, data []byte, contentType string, extra map[string]string) (ObjectMeta, error) {
	hdrs := map[string]string{"Content-Type": contentType}
	for k, v := range extra {
		hdrs[k] = v
	}
	resp, err := s.signAndDo(ctx, http.MethodPut, key, nil, data, hdrs)
	if err != nil {
		return ObjectMeta{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusPreconditionFailed || resp.StatusCode == http.StatusConflict {
		return ObjectMeta{}, ErrPreconditionFailed
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return ObjectMeta{}, fmt.Errorf("s3 PUT %s: status %d: %s", key, resp.StatusCode, string(msg))
	}
	return ObjectMeta{
		Key:         key,
		Size:        int64(len(data)),
		ETag:        resp.Header.Get("ETag"),
		ContentType: contentType,
	}, nil
}

func (s *S3ObjectStore) Get(ctx context.Context, key string) ([]byte, ObjectMeta, error) {
	resp, err := s.signAndDo(ctx, http.MethodGet, key, nil, nil, nil)
	if err != nil {
		return nil, ObjectMeta{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, ObjectMeta{}, ErrObjectNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, ObjectMeta{}, fmt.Errorf("s3 GET %s: status %d", key, resp.StatusCode)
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

func (s *S3ObjectStore) GetRange(ctx context.Context, key string, offset, limit int64) (io.ReadCloser, ObjectMeta, error) {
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
		return nil, ObjectMeta{}, fmt.Errorf("s3 GET range %s: status %d", key, resp.StatusCode)
	}
	return resp.Body, ObjectMeta{
		Key:         key,
		Size:        resp.ContentLength,
		ETag:        resp.Header.Get("ETag"),
		ContentType: resp.Header.Get("Content-Type"),
	}, nil
}

func (s *S3ObjectStore) Head(ctx context.Context, key string) (ObjectMeta, error) {
	resp, err := s.signAndDo(ctx, http.MethodHead, key, nil, nil, nil)
	if err != nil {
		return ObjectMeta{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return ObjectMeta{}, ErrObjectNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ObjectMeta{}, fmt.Errorf("s3 HEAD %s: status %d", key, resp.StatusCode)
	}
	size, _ := strconv.ParseInt(resp.Header.Get("Content-Length"), 10, 64)
	return ObjectMeta{
		Key:         key,
		Size:        size,
		ETag:        resp.Header.Get("ETag"),
		ContentType: resp.Header.Get("Content-Type"),
	}, nil
}

func (s *S3ObjectStore) Delete(ctx context.Context, key string) error {
	resp, err := s.signAndDo(ctx, http.MethodDelete, key, nil, nil, nil)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("s3 DELETE %s: status %d", key, resp.StatusCode)
	}
	return nil
}

type listBucketResultXML struct {
	Contents []struct {
		Key  string `xml:"Key"`
		Size int64  `xml:"Size"`
		ETag string `xml:"ETag"`
	} `xml:"Contents"`
	IsTruncated           bool   `xml:"IsTruncated"`
	NextContinuationToken string `xml:"NextContinuationToken"`
}

func (s *S3ObjectStore) List(ctx context.Context, prefix, startAfter string, limit int) ([]ObjectMeta, error) {
	if s.express != nil {
		return s.listExpress(ctx, prefix, startAfter, limit)
	}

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
		if limit > 0 {
			rem := limit - len(out)
			if rem <= 0 {
				break
			}
			if rem > 1000 {
				rem = 1000
			}
			q.Set("max-keys", strconv.Itoa(rem))
		} else {
			q.Set("max-keys", "1000")
		}

		resp, err := s.signAndDo(ctx, http.MethodGet, "", q, nil, nil)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("s3 LIST prefix=%q: status %d", prefix, resp.StatusCode)
		}
		var parsed listBucketResultXML
		decodeErr := xml.NewDecoder(resp.Body).Decode(&parsed)
		_ = resp.Body.Close()
		if decodeErr != nil {
			return nil, fmt.Errorf("s3 LIST decode XML: %w", decodeErr)
		}
		for _, c := range parsed.Contents {
			out = append(out, ObjectMeta{
				Key:  c.Key,
				Size: c.Size,
				ETag: c.ETag,
			})
			if limit > 0 && len(out) >= limit {
				return out, nil
			}
		}
		if !parsed.IsTruncated {
			break
		}
		if parsed.NextContinuationToken == "" || parsed.NextContinuationToken == contToken {
			return nil, fmt.Errorf("S3 LIST continuation token did not advance")
		}
		contToken = parsed.NextContinuationToken
	}
	return out, nil
}
