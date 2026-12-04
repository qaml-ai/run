package client

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testClient(t *testing.T, h http.HandlerFunc) (*Client, *[]time.Duration) {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	c := New(srv.URL, "cr_live_test", "terraform-provider-camelrun/test")
	var waits []time.Duration
	c.sleep = func(_ context.Context, d time.Duration) error {
		waits = append(waits, d)
		return nil
	}
	return c, &waits
}

func TestDoDecodesJSONAndSendsAuth(t *testing.T) {
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer cr_live_test" {
			t.Errorf("authorization header not sent")
		}
		if r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("content-type = %q", r.Header.Get("Content-Type"))
		}
		if r.URL.Path != "/v2/agents/a%2Fb" && r.URL.RawPath != "/v2/agents/a%2Fb" {
			t.Errorf("path = %q raw %q", r.URL.Path, r.URL.RawPath)
		}
		w.WriteHeader(201)
		_, _ = w.Write([]byte(`{"id":"agt_1"}`))
	})
	var out struct{ ID string }
	status, err := c.Do(context.Background(), Request{Method: "PUT", Path: "/v2/agents/" + Seg("a/b"), Body: map[string]any{"model": "m"}}, &out)
	if err != nil || status != 201 || out.ID != "agt_1" {
		t.Fatalf("status %d out %+v err %v", status, out, err)
	}
}

func TestDoReturnsAPIErrorWithCode(t *testing.T) {
	c, waits := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		_, _ = w.Write([]byte(`{"error":{"code":"invalid_request","message":"bad model"},"unavailableReason":"x"}`))
	})
	_, err := c.Do(context.Background(), Request{Method: "GET", Path: "/v2/me"}, nil)
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("err = %v", err)
	}
	if apiErr.Code != "invalid_request" || apiErr.Status != 400 || apiErr.Body["unavailableReason"] != "x" {
		t.Fatalf("apiErr = %+v", apiErr)
	}
	if !strings.Contains(err.Error(), "400 invalid_request: bad model") || !strings.Contains(err.Error(), "GET /v2/me") {
		t.Fatalf("message = %q", err.Error())
	}
	if len(*waits) != 0 {
		t.Fatalf("a 400 was retried")
	}
	if ErrorCode(err) != "invalid_request" || IsNotFound(err) {
		t.Fatalf("helpers wrong")
	}
}

func TestRetriesOn503And429RespectingRetryAfter(t *testing.T) {
	var calls atomic.Int32
	c, waits := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		switch n {
		case 1:
			w.Header().Set("Retry-After", "7")
			w.WriteHeader(429)
			_, _ = w.Write([]byte(`{"error":{"code":"rate_limited","message":"slow down"}}`))
		case 2:
			w.WriteHeader(503)
			_, _ = w.Write([]byte(`{"error":{"code":"agent_update_pending","message":"retry shortly"}}`))
		default:
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	})
	var out map[string]any
	if _, err := c.Do(context.Background(), Request{Method: "POST", Path: "/v2/tokens", Body: map[string]any{}}, &out); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 3 || out["ok"] != true {
		t.Fatalf("calls %d out %v", calls.Load(), out)
	}
	if len(*waits) != 2 || (*waits)[0] != 7*time.Second {
		t.Fatalf("waits = %v", *waits)
	}
	if (*waits)[1] <= 0 || (*waits)[1] > 2*time.Second {
		t.Fatalf("backoff wait = %v", (*waits)[1])
	}
}

func TestRetriesAreBounded(t *testing.T) {
	var calls atomic.Int32
	c, waits := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Retry-After", "3600")
		w.WriteHeader(503)
		_, _ = w.Write([]byte(`{"error":{"code":"settings_unavailable","message":"updating"}}`))
	})
	c.MaxRetries = 3
	_, err := c.Do(context.Background(), Request{Method: "GET", Path: "/v2/settings"}, nil)
	if ErrorCode(err) != "settings_unavailable" || !strings.Contains(err.Error(), "gave up after 3 retries") {
		t.Fatalf("err = %v", err)
	}
	if calls.Load() != 4 {
		t.Fatalf("calls = %d", calls.Load())
	}
	for _, w := range *waits {
		if w != 60*time.Second {
			t.Fatalf("a wait was not capped: %v", *waits)
		}
	}
}

func TestParseRetryAfter(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	if d, ok := ParseRetryAfter("2", now); !ok || d != 2*time.Second {
		t.Fatalf("seconds: %v %v", d, ok)
	}
	if d, ok := ParseRetryAfter("Fri, 04 Dec 2026 12:00:30 GMT", now); !ok || d != 30*time.Second {
		t.Fatalf("date: %v %v", d, ok)
	}
	if _, ok := ParseRetryAfter("soon", now); ok {
		t.Fatalf("garbage parsed")
	}
	if d, ok := ParseRetryAfter("Fri, 04 Dec 2026 11:00:00 GMT", now); !ok || d != 0 {
		t.Fatalf("past date: %v %v", d, ok)
	}
}

func TestNonJSONErrorBody(t *testing.T) {
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(502)
		_, _ = w.Write([]byte("Bad gateway"))
	})
	_, err := c.Do(context.Background(), Request{Method: "GET", Path: "/v2/me"}, nil)
	if err == nil || !strings.Contains(err.Error(), "502 Bad Gateway: Bad gateway") {
		t.Fatalf("err = %v", err)
	}
}
