// Package fleet implements celld-inspired pure-Go fleet durability (local fsync peer WAL,
// LTX-style epoch recovery) and HMAC-signed peer owner routing with S3 replay fallback,
// using zero external services beyond the S3-compatible ObjectStore and HTTP between nodes.
package fleet

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	HeaderPeerNode      = "X-CamelRun-Peer-Node"
	HeaderPeerTimestamp = "X-CamelRun-Peer-Timestamp"
	HeaderPeerNonce     = "X-CamelRun-Peer-Nonce"
	HeaderPeerBodyHash  = "X-CamelRun-Peer-Body-Sha256"
	HeaderPeerSignature = "X-CamelRun-Peer-Signature"
	HeaderPeerHop       = "X-CamelRun-Peer-Hop"
	HeaderOwnerStale    = "X-CamelRun-Owner-Stale"
)

var (
	ErrMissingPeerAuth  = errors.New("missing peer HMAC authentication headers")
	ErrBadPeerSignature = errors.New("invalid peer HMAC signature")
	ErrPeerBodyMismatch = errors.New("peer request body SHA-256 mismatch")
	ErrPeerClockSkew    = errors.New("peer request timestamp outside allowed clock skew")
	ErrPeerReplay       = errors.New("peer request nonce replay detected")
)

// ReplayGuard prevents reuse of (nodeID, nonce) pairs within the configured clock skew window.
type ReplayGuard struct {
	mu   sync.Mutex
	seen map[string]int64
}

// NewReplayGuard constructs a bounded nonce replay detector.
func NewReplayGuard() *ReplayGuard {
	return &ReplayGuard{seen: make(map[string]int64)}
}

// CheckAndRecord rejects nonces outside skew or previously seen within 2*skew, pruning expired entries.
func (g *ReplayGuard) CheckAndRecord(nodeID, nonce string, tsMs int64, skew time.Duration, now time.Time) error {
	if skew <= 0 {
		skew = 30 * time.Second
	}
	nowMs := now.UnixMilli()
	skewMs := skew.Milliseconds()
	if int64(math.Abs(float64(nowMs-tsMs))) > skewMs {
		return ErrPeerClockSkew
	}

	key := nodeID + "\x00" + nonce
	exp := nowMs + 2*skewMs

	g.mu.Lock()
	defer g.mu.Unlock()
	if prevExp, exists := g.seen[key]; exists && prevExp >= nowMs {
		return ErrPeerReplay
	}
	if len(g.seen) > 4096 {
		for k, v := range g.seen {
			if v < nowMs {
				delete(g.seen, k)
			}
		}
	}
	g.seen[key] = exp
	return nil
}

func randomNonce() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

func canonicalPeerString(method, requestURI, bodySHA, tsStr, nonce, nodeID string) string {
	return strings.Join([]string{
		strings.ToUpper(method),
		requestURI,
		bodySHA,
		tsStr,
		nonce,
		nodeID,
	}, "\n")
}

func computeHMAC(secret, canonical string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(canonical))
	return hex.EncodeToString(mac.Sum(nil))
}

// BodySHA256 returns the lowercase hex SHA-256 digest of body.
func BodySHA256(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

// SignRequest attaches HMAC peer authentication headers binding method, path+query, body SHA-256, timestamp, and nonce.
// Secrets and signatures are never logged.
func SignRequest(req *http.Request, body []byte, nodeID, secret string, now time.Time) {
	tsStr := strconv.FormatInt(now.UnixMilli(), 10)
	nonce := randomNonce()
	bodyHash := BodySHA256(body)
	uri := req.URL.RequestURI()
	canon := canonicalPeerString(req.Method, uri, bodyHash, tsStr, nonce, nodeID)
	sig := computeHMAC(secret, canon)

	req.Header.Set(HeaderPeerNode, nodeID)
	req.Header.Set(HeaderPeerTimestamp, tsStr)
	req.Header.Set(HeaderPeerNonce, nonce)
	req.Header.Set(HeaderPeerBodyHash, bodyHash)
	req.Header.Set(HeaderPeerSignature, sig)
}

// VerifyRequest authenticates an inbound signed peer request against secret, clock skew, and ReplayGuard.
func VerifyRequest(r *http.Request, body []byte, secret string, skew time.Duration, guard *ReplayGuard, now time.Time) (string, error) {
	if secret == "" {
		return "", ErrMissingPeerAuth
	}
	nodeID := strings.TrimSpace(r.Header.Get(HeaderPeerNode))
	tsStr := strings.TrimSpace(r.Header.Get(HeaderPeerTimestamp))
	nonce := strings.TrimSpace(r.Header.Get(HeaderPeerNonce))
	bodyHash := strings.TrimSpace(r.Header.Get(HeaderPeerBodyHash))
	gotSig := strings.TrimSpace(r.Header.Get(HeaderPeerSignature))

	if nodeID == "" || tsStr == "" || nonce == "" || bodyHash == "" || gotSig == "" {
		return "", ErrMissingPeerAuth
	}
	tsMs, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return "", ErrPeerClockSkew
	}
	actualBodyHash := BodySHA256(body)
	if !hmac.Equal([]byte(strings.ToLower(bodyHash)), []byte(actualBodyHash)) {
		return "", ErrPeerBodyMismatch
	}

	uri := r.URL.RequestURI()
	canon := canonicalPeerString(r.Method, uri, actualBodyHash, tsStr, nonce, nodeID)
	wantSig := computeHMAC(secret, canon)
	if !hmac.Equal([]byte(strings.ToLower(gotSig)), []byte(wantSig)) {
		return "", ErrBadPeerSignature
	}
	if guard != nil {
		if err := guard.CheckAndRecord(nodeID, nonce, tsMs, skew, now); err != nil {
			return "", err
		}
	}
	return nodeID, nil
}
