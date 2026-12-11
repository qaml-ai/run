package netguard

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestIsForbiddenIPAndHostname(t *testing.T) {
	forbidden := []string{
		"0.0.0.0",
		"0.0.0.1",
		"10.0.0.1",
		"100.64.0.1",
		"100.127.255.254",
		"127.0.0.1",
		"169.254.169.254",
		"172.16.0.1",
		"192.168.1.1",
		"198.18.0.1",
		"198.19.255.254",
		"224.0.0.1",
		"240.0.0.1",
		"255.255.255.255",
		"::",
		"::1",
		"fc00::1",
		"fd12:3456:789a::1",
		"fe80::1",
		"ff02::1",
		"::ffff:127.0.0.1",
		"::ffff:169.254.169.254",
		"::ffff:0.0.0.1",
		"64:ff9b::a9fe:a9fe",
		"64:ff9b:1::10.0.0.1",
	}
	for _, s := range forbidden {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("failed to parse test IP %q", s)
		}
		if !IsForbiddenIP(ip) {
			t.Fatalf("expected IP %s to be forbidden", s)
		}
	}

	allowed := []string{
		"93.184.216.34",
		"8.8.8.8",
		"198.20.0.1",
		"2606:2800:220:1:248:1893:25c8:1946",
	}
	for _, s := range allowed {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("failed to parse allowed IP %q", s)
		}
		if IsForbiddenIP(ip) {
			t.Fatalf("expected public IP %s to be allowed", s)
		}
	}

	for _, h := range []string{"localhost", "LOCALHOST.", "sub.localhost", "printer.local", "db.internal", "metadata.google.internal", "metadata.goog"} {
		if !IsForbiddenHostname(h) {
			t.Fatalf("expected host %q to be forbidden", h)
		}
	}
	if IsForbiddenHostname("api.example.com") {
		t.Fatal("expected api.example.com to be allowed")
	}
}

func TestSafeHTTPClientDNSRebindPinningAndRedirects(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("pinned-ok"))
		case "/redir-metadata":
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		case "/redir-dns-private":
			http.Redirect(w, r, "http://evil-rebind.example/secret", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	srvAddr := strings.TrimPrefix(srv.URL, "http://")
	var dialTargets []string
	var lookupCount atomic.Int64

	opts := Options{
		AllowLoopback: false,
		LookupIPAddr: func(_ context.Context, host string) ([]net.IPAddr, error) {
			n := lookupCount.Add(1)
			switch host {
			case "public.example":
				if n == 1 {
					return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
				}
				return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
			case "flips-to-private.example":
				// First resolution (ValidateURL) sees public IP; dial-time re-resolution sees 10.0.0.5!
				if n == 1 {
					return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
				}
				return []net.IPAddr{{IP: net.ParseIP("10.0.0.5")}}, nil
			case "evil-rebind.example":
				return []net.IPAddr{{IP: net.ParseIP("10.1.2.3")}}, nil
			default:
				return nil, &net.DNSError{Err: "nxdomain", Name: host}
			}
		},
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			dialTargets = append(dialTargets, addr)
			return (&net.Dialer{}).DialContext(ctx, network, srvAddr)
		},
	}

	cli := NewSafeHTTPClient(opts)

	// 1. Public IP host resolves, pins 93.184.216.34 on dial, and succeeds.
	resp, err := cli.Get("http://public.example/ok")
	if err != nil {
		t.Fatalf("GET public.example: %v", err)
	}
	resp.Body.Close()
	if len(dialTargets) != 1 || !strings.HasPrefix(dialTargets[0], "93.184.216.34:") {
		t.Fatalf("expected pinned dial to 93.184.216.34, got %v", dialTargets)
	}

	// 2. DNS rebinding caught at dial time even after initial ValidateURL passed.
	lookupCount.Store(0)
	if err := ValidateURL(context.Background(), "http://flips-to-private.example/ok", opts); err != nil {
		t.Fatalf("precheck ValidateURL should see 93.184.216.34, got %v", err)
	}
	if _, err := cli.Get("http://flips-to-private.example/ok"); err == nil || !strings.Contains(err.Error(), "url_not_allowed") {
		t.Fatalf("expected dial-time SSRF rejection on DNS rebind, got %v", err)
	}

	// 3. Redirects to literal metadata IP or private-resolved hostname are blocked before dial.
	for _, path := range []string{"/redir-metadata", "/redir-dns-private"} {
		_, err := cli.Get("http://public.example" + path)
		if err == nil || !strings.Contains(err.Error(), "url_not_allowed") {
			t.Fatalf("expected redirect %s to fail with url_not_allowed, got %v", path, err)
		}
	}
}

func TestCloseIdleConnections(t *testing.T) {
	var dials atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer srv.Close()
	c := NewSafeHTTPClient(Options{AllowLoopback: true, DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
		dials.Add(1)
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}})
	for range 2 {
		resp, err := c.Get(srv.URL)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		c.CloseIdleConnections()
	}
	if dials.Load() != 2 {
		t.Fatal("idle connection retained")
	}
}
