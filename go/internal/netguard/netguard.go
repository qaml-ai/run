// Package netguard enforces outbound URL, DNS-pinning dial, and HTTP redirect
// SSRF protections shared across built-in engine tools and external MCP clients.
package netguard

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

var (
	_, nat64WellKnownNet, _ = net.ParseCIDR("64:ff9b::/96")
	_, nat64LocalUseNet, _  = net.ParseCIDR("64:ff9b:1::/48")
)

// Options configures URL validation, DNS resolution, dial pinning, and timeouts.
type Options struct {
	AllowLoopback bool
	RequireHTTPS  bool
	Timeout       time.Duration
	TLSConfig     *tls.Config
	LookupIPAddr  func(ctx context.Context, host string) ([]net.IPAddr, error)
	DialContext   func(ctx context.Context, network, addr string) (net.Conn, error)
}

func (o Options) withDefaults() Options {
	if o.Timeout <= 0 {
		o.Timeout = 30 * time.Second
	}
	if o.LookupIPAddr == nil {
		o.LookupIPAddr = net.DefaultResolver.LookupIPAddr
	}
	if o.DialContext == nil {
		d := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
		o.DialContext = d.DialContext
	}
	return o
}

// IsForbiddenIP reports whether ip falls inside any loopback, RFC1918, link-local,
// CGNAT, zero/this-network, benchmarking, reserved/broadcast, multicast, IPv6 ULA,
// IPv4-mapped private, or NAT64 range.
func IsForbiddenIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		if v4.IsLoopback() || v4.IsPrivate() || v4.IsLinkLocalUnicast() || v4.IsLinkLocalMulticast() || v4.IsUnspecified() || v4.IsMulticast() {
			return true
		}
		// 0.0.0.0/8 ("this host on this network")
		if v4[0] == 0 {
			return true
		}
		// 100.64.0.0/10 (CGNAT / shared address space)
		if v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
			return true
		}
		// 198.18.0.0/15 (benchmarking / interconnect testing)
		if v4[0] == 198 && (v4[1] == 18 || v4[1] == 19) {
			return true
		}
		// 240.0.0.0/4 (reserved / future use / 255.255.255.255 broadcast)
		if v4[0] >= 240 {
			return true
		}
		return false
	}

	ip16 := ip.To16()
	if ip16 == nil {
		return true
	}
	if ip16.IsLoopback() || ip16.IsPrivate() || ip16.IsLinkLocalUnicast() || ip16.IsLinkLocalMulticast() || ip16.IsUnspecified() || ip16.IsMulticast() {
		return true
	}
	// Explicit IPv6 ULA fc00::/7 and link-local fe80::/10 checks.
	if (ip16[0] & 0xfe) == 0xfc {
		return true
	}
	if ip16[0] == 0xfe && (ip16[1]&0xc0) == 0x80 {
		return true
	}
	// NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48.
	if (nat64WellKnownNet != nil && nat64WellKnownNet.Contains(ip16)) ||
		(nat64LocalUseNet != nil && nat64LocalUseNet.Contains(ip16)) {
		return true
	}
	return false
}

// IsForbiddenHostname reports whether host names a local or metadata service domain.
func IsForbiddenHostname(host string) bool {
	h := strings.TrimSpace(host)
	h = strings.TrimPrefix(h, "[")
	h = strings.TrimSuffix(h, "]")
	h = strings.ToLower(strings.TrimSuffix(h, "."))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") ||
		strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") ||
		h == "metadata.google.internal" || h == "metadata.goog" || h == "metadata" {
		return true
	}
	return false
}

// ResolveAndValidateIPs resolves host and rejects any private/reserved/metadata targets
// unless opts.AllowLoopback is true.
func ResolveAndValidateIPs(ctx context.Context, host string, opts Options) ([]net.IPAddr, error) {
	if opts.AllowLoopback {
		if ip := net.ParseIP(host); ip != nil {
			return []net.IPAddr{{IP: ip}}, nil
		}
		return opts.withDefaults().LookupIPAddr(ctx, host)
	}
	if IsForbiddenHostname(host) {
		return nil, fmt.Errorf("url_not_allowed: internal/loopback host forbidden (%s)", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if IsForbiddenIP(ip) {
			return nil, fmt.Errorf("url_not_allowed: private/loopback IP %s forbidden", host)
		}
		return []net.IPAddr{{IP: ip}}, nil
	}
	ips, err := opts.withDefaults().LookupIPAddr(ctx, host)
	if err != nil {
		return nil, fmt.Errorf("url_not_allowed: DNS lookup failed for %q: %w", host, err)
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("url_not_allowed: no addresses resolved for %q", host)
	}
	for _, ipa := range ips {
		if IsForbiddenIP(ipa.IP) {
			return nil, fmt.Errorf("url_not_allowed: resolved private/loopback IP %s forbidden", ipa.IP.String())
		}
	}
	return ips, nil
}

func validateURLSyntax(rawURL string, opts Options) (*url.URL, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("url_not_allowed: invalid URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if opts.RequireHTTPS && !opts.AllowLoopback {
		if scheme != "https" {
			return nil, fmt.Errorf("url_not_allowed: only https URLs are allowed")
		}
	} else if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("url_not_allowed: unsupported scheme %q", u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return nil, fmt.Errorf("url_not_allowed: missing host")
	}
	return u, nil
}

// ValidateURL validates scheme, hostname, and resolved IPs for an outbound HTTP(S) request.
func ValidateURL(ctx context.Context, rawURL string, opts Options) error {
	u, err := validateURLSyntax(rawURL, opts)
	if err != nil {
		return err
	}
	if opts.AllowLoopback {
		return nil
	}
	_, err = ResolveAndValidateIPs(ctx, u.Hostname(), opts)
	return err
}

// ValidateProviderBaseURL validates a tenant-supplied BYOK provider baseUrl, rejecting
// userinfo, query strings, fragments, non-HTTPS URLs (unless AllowLoopback is enabled),
// and loopback/private/link-local/CGNAT/metadata hosts.
func ValidateProviderBaseURL(ctx context.Context, rawURL string, opts Options) error {
	if !opts.AllowLoopback {
		opts.RequireHTTPS = true
	}
	u, err := validateURLSyntax(rawURL, opts)
	if err != nil {
		return err
	}
	if u.User != nil {
		return fmt.Errorf("url_not_allowed: userinfo is not allowed in baseUrl")
	}
	if u.RawQuery != "" || u.ForceQuery {
		return fmt.Errorf("url_not_allowed: query string is not allowed in baseUrl")
	}
	if u.Fragment != "" || strings.Contains(rawURL, "#") {
		return fmt.Errorf("url_not_allowed: fragment is not allowed in baseUrl")
	}
	if opts.AllowLoopback {
		return nil
	}
	_, err = ResolveAndValidateIPs(ctx, u.Hostname(), opts)
	return err
}

type safeRoundTripper struct {
	base http.RoundTripper
	opts Options
}

func (s *safeRoundTripper) CloseIdleConnections() {
	if closer, ok := s.base.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}

func (s *safeRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil {
		return nil, fmt.Errorf("url_not_allowed: missing request URL")
	}
	u, err := validateURLSyntax(req.URL.String(), s.opts)
	if err != nil {
		return nil, err
	}
	if !s.opts.AllowLoopback && IsForbiddenHostname(u.Hostname()) {
		return nil, fmt.Errorf("url_not_allowed: internal/loopback host forbidden (%s)", u.Hostname())
	}
	return s.base.RoundTrip(req)
}

// NewSafeHTTPClient constructs an *http.Client that pins dialed TCP connections to
// validated non-private IPs (mitigating DNS rebinding) and re-validates every HTTP redirect target.
func NewSafeHTTPClient(opts Options) *http.Client {
	eff := opts.withDefaults()
	tr := &http.Transport{
		// Match the standard transport for long-lived clients visiting many hosts.
		MaxIdleConns: 100, IdleConnTimeout: 90 * time.Second,
		Proxy:           nil, // prevent environment proxy bypass when enforcing egress rules
		TLSClientConfig: eff.TLSConfig,
	}
	if eff.AllowLoopback {
		tr.Proxy = http.ProxyFromEnvironment
		tr.DialContext = eff.DialContext
	} else {
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("url_not_allowed: invalid dial address %q: %w", addr, err)
			}
			ips, err := ResolveAndValidateIPs(ctx, host, eff)
			if err != nil {
				return nil, err
			}
			return eff.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		}
	}
	return &http.Client{
		Timeout:   eff.Timeout,
		Transport: &safeRoundTripper{base: tr, opts: eff},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return fmt.Errorf("url_not_allowed: too many redirects")
			}
			if req.URL != nil {
				if err := ValidateURL(req.Context(), req.URL.String(), eff); err != nil {
					return err
				}
			}
			return nil
		},
	}
}
