package store

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

// S3ObjectStore implements ObjectStore over any S3-compatible endpoint (Cloudflare R2, AWS S3, MinIO)
// using pure Go AWS SigV4 signing with zero external SDK dependencies.
type S3ObjectStore struct {
	Endpoint  string
	Bucket    string
	Region    string
	AccessKey string
	SecretKey string
	Client    *http.Client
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

func (s *S3ObjectStore) objectURL(key string) (string, error) {
	clean := strings.TrimPrefix(key, "/")
	base, err := url.Parse(s.Endpoint)
	if err != nil {
		return "", err
	}
	parts := strings.Split(clean, "/")
	for i, p := range parts {
		parts[i] = url.PathEscape(p)
	}
	base.Path = strings.TrimRight(base.Path, "/") + "/" + s.Bucket + "/" + strings.Join(parts, "/")
	return base.String(), nil
}

func (s *S3ObjectStore) signAndDo(ctx context.Context, method, key string, body []byte, headers map[string]string) (*http.Response, error) {
	rawURL, err := s.objectURL(key)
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
	now := time.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")

	payloadSum := sha256.Sum256(body)
	payloadHash := hex.EncodeToString(payloadSum[:])

	req.Header.Set("Host", req.URL.Host)
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)
	for k, v := range headers {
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

	canonicalReq := strings.Join([]string{
		method,
		req.URL.EscapedPath(),
		req.URL.RawQuery,
		ch.String(),
		signedHeaders,
		payloadHash,
	}, "\n")

	crSum := sha256.Sum256([]byte(canonicalReq))
	scope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, s.Region)
	stringToSign := fmt.Sprintf("AWS4-HMAC-SHA256\n%s\n%s\n%s", amzDate, scope, hex.EncodeToString(crSum[:]))

	kDate := hmacSHA256([]byte("AWS4"+s.SecretKey), dateStamp)
	kRegion := hmacSHA256(kDate, s.Region)
	kService := hmacSHA256(kRegion, "s3")
	kSigning := hmacSHA256(kService, "aws4_request")
	sig := hex.EncodeToString(hmacSHA256(kSigning, stringToSign))

	authz := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		s.AccessKey, scope, signedHeaders, sig)
	req.Header.Set("Authorization", authz)

	return s.Client.Do(req)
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
	resp, err := s.signAndDo(ctx, http.MethodPut, key, data, hdrs)
	if err != nil {
		return ObjectMeta{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusPreconditionFailed {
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
	resp, err := s.signAndDo(ctx, http.MethodGet, key, nil, nil)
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
	resp, err := s.signAndDo(ctx, http.MethodGet, key, nil, hdrs)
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
	resp, err := s.signAndDo(ctx, http.MethodHead, key, nil, nil)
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
	resp, err := s.signAndDo(ctx, http.MethodDelete, key, nil, nil)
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
