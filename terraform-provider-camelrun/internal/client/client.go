// Package client is a small HTTP client for camelRun's /v2 API: JSON in and out, the API's error envelope as a typed
// error, and bounded retries on 429 and 503 that respect Retry-After.
package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// DefaultBaseURL is camelRun's production API origin.
const DefaultBaseURL = "https://run.camelai.com"

// Client calls the camelRun /v2 API with one API key.
type Client struct {
	BaseURL    string
	APIKey     string
	UserAgent  string
	HTTPClient *http.Client
	// MaxRetries bounds the retries of a request answered 429 or 503 (default 5).
	MaxRetries int
	// MaxRetryWait caps one wait, whatever Retry-After asks for (default 60s).
	MaxRetryWait time.Duration
	// BaseBackoff is the first wait when the answer has no Retry-After (default 1s, doubled per retry).
	BaseBackoff time.Duration
	// sleep is replaced in tests.
	sleep func(context.Context, time.Duration) error
}

// New returns a client for baseURL (no trailing slash needed) with apiKey.
func New(baseURL, apiKey, userAgent string) *Client {
	return &Client{
		BaseURL:      strings.TrimRight(baseURL, "/"),
		APIKey:       apiKey,
		UserAgent:    userAgent,
		HTTPClient:   &http.Client{Timeout: 120 * time.Second},
		MaxRetries:   5,
		MaxRetryWait: 60 * time.Second,
		BaseBackoff:  time.Second,
	}
}

// APIError is a non-2xx answer: the API's `{ "error": { "code", "message" } }` envelope, plus the request it answered.
type APIError struct {
	Method  string
	Path    string
	Status  int
	Code    string
	Message string
	// Body is the whole decoded body (for fields beside `error`, such as `unavailableReason`).
	Body map[string]any
}

func (e *APIError) Error() string {
	code := e.Code
	if code == "" {
		code = http.StatusText(e.Status)
	}
	msg := e.Message
	if msg == "" {
		msg = "(no message)"
	}
	return fmt.Sprintf("camelRun API %s %s: %d %s: %s", e.Method, e.Path, e.Status, code, msg)
}

// IsNotFound reports whether err is a 404 from the API.
func IsNotFound(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound
}

// ErrorCode is the API error code of err, or "" when err is not an API error.
func ErrorCode(err error) string {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr.Code
	}
	return ""
}

// Request is one API call.
type Request struct {
	Method string
	// Path starts with /v2/. Path segments must already be escaped (see Seg).
	Path    string
	Query   url.Values
	Headers map[string]string
	// Body is marshalled to JSON when not nil.
	Body any
}

// Seg escapes one path segment.
func Seg(s string) string { return url.PathEscape(s) }

// Do sends req and decodes a 2xx JSON answer into out (when out is not nil). It returns the HTTP status.
func (c *Client) Do(ctx context.Context, req Request, out any) (int, error) {
	var payload []byte
	if req.Body != nil {
		b, err := json.Marshal(req.Body)
		if err != nil {
			return 0, fmt.Errorf("encoding the %s %s body: %w", req.Method, req.Path, err)
		}
		payload = b
	}
	target := c.BaseURL + req.Path
	if len(req.Query) > 0 {
		target += "?" + req.Query.Encode()
	}
	maxRetries := c.MaxRetries
	if maxRetries < 0 {
		maxRetries = 0
	}
	for attempt := 0; ; attempt++ {
		status, header, body, err := c.send(ctx, req, target, payload)
		if err != nil {
			return 0, err
		}
		if status >= 200 && status < 300 {
			if out != nil && len(bytes.TrimSpace(body)) > 0 {
				if err := json.Unmarshal(body, out); err != nil {
					return status, fmt.Errorf("camelRun API %s %s: decoding the %d answer: %w", req.Method, req.Path, status, err)
				}
			}
			return status, nil
		}
		apiErr := decodeError(req.Method, req.Path, status, body)
		if !Retryable(status) || attempt >= maxRetries {
			if Retryable(status) && attempt > 0 {
				apiErr.Message = fmt.Sprintf("%s (gave up after %d retries)", apiErr.Message, attempt)
			}
			return status, apiErr
		}
		wait := c.retryWait(attempt, header)
		if err := c.doSleep(ctx, wait); err != nil {
			return status, fmt.Errorf("%w (while waiting to retry: %v)", apiErr, err)
		}
	}
}

// Retryable reports whether an answer with this status is retried: 429 (rate limited) and 503 (the API's answer while
// an account's runtime is still updating after a deploy, or a temporary outage).
func Retryable(status int) bool {
	return status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable
}

func (c *Client) send(ctx context.Context, req Request, target string, payload []byte) (int, http.Header, []byte, error) {
	var body io.Reader
	if payload != nil {
		body = bytes.NewReader(payload)
	}
	httpReq, err := http.NewRequestWithContext(ctx, req.Method, target, body)
	if err != nil {
		return 0, nil, nil, fmt.Errorf("building %s %s: %w", req.Method, req.Path, err)
	}
	httpReq.Header.Set("Authorization", "Bearer "+c.APIKey)
	httpReq.Header.Set("Accept", "application/json")
	if payload != nil {
		httpReq.Header.Set("Content-Type", "application/json")
	}
	if c.UserAgent != "" {
		httpReq.Header.Set("User-Agent", c.UserAgent)
	}
	for k, v := range req.Headers {
		httpReq.Header.Set(k, v)
	}
	hc := c.HTTPClient
	if hc == nil {
		hc = http.DefaultClient
	}
	res, err := hc.Do(httpReq)
	if err != nil {
		return 0, nil, nil, fmt.Errorf("camelRun API %s %s: %w", req.Method, req.Path, err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if err != nil {
		return 0, nil, nil, fmt.Errorf("camelRun API %s %s: reading the answer: %w", req.Method, req.Path, err)
	}
	return res.StatusCode, res.Header, data, nil
}

func decodeError(method, path string, status int, body []byte) *APIError {
	e := &APIError{Method: method, Path: path, Status: status}
	var envelope map[string]any
	if json.Unmarshal(body, &envelope) == nil {
		e.Body = envelope
		if inner, ok := envelope["error"].(map[string]any); ok {
			e.Code, _ = inner["code"].(string)
			e.Message, _ = inner["message"].(string)
		} else if s, ok := envelope["error"].(string); ok {
			e.Code = s
		}
	}
	if e.Message == "" && len(body) > 0 && e.Body == nil {
		text := strings.TrimSpace(string(body))
		if len(text) > 300 {
			text = text[:300] + "..."
		}
		e.Message = text
	}
	return e
}

// retryWait is Retry-After when the answer gives one (seconds or an HTTP date), else exponential backoff with jitter;
// either way at most MaxRetryWait.
func (c *Client) retryWait(attempt int, header http.Header) time.Duration {
	limit := c.MaxRetryWait
	if limit <= 0 {
		limit = 60 * time.Second
	}
	if d, ok := ParseRetryAfter(header.Get("Retry-After"), time.Now()); ok {
		if d > limit {
			return limit
		}
		return d
	}
	base := c.BaseBackoff
	if base <= 0 {
		base = time.Second
	}
	d := base << attempt
	if d <= 0 || d > limit {
		d = limit
	}
	// Up to 25% jitter, so parallel applies don't retry in step.
	return d - time.Duration(rand.Int64N(int64(d)/4+1))
}

// ParseRetryAfter reads a Retry-After value: delay-seconds or an HTTP date.
func ParseRetryAfter(v string, now time.Time) (time.Duration, bool) {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0, false
	}
	if secs, err := strconv.ParseFloat(v, 64); err == nil {
		if secs < 0 {
			return 0, true
		}
		return time.Duration(secs * float64(time.Second)), true
	}
	if t, err := http.ParseTime(v); err == nil {
		d := t.Sub(now)
		if d < 0 {
			d = 0
		}
		return d, true
	}
	return 0, false
}

func (c *Client) doSleep(ctx context.Context, d time.Duration) error {
	if c.sleep != nil {
		return c.sleep(ctx, d)
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// Get is Do with GET.
func (c *Client) Get(ctx context.Context, path string, query url.Values, out any) error {
	_, err := c.Do(ctx, Request{Method: http.MethodGet, Path: path, Query: query}, out)
	return err
}
