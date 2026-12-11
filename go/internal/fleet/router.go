package fleet

import (
	"bufio"
	"bytes"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
)

// Router forwards HTTP control requests and live SSE event streams to the current lease owner
// over signed peer HTTP (1-hop loop-guarded), failing closed on ambiguous mutating forwards and
// falling back cleanly to S3 replay on SSE or stale-owner responses.
type Router struct {
	cfg    config.Config
	nodes  *Registry
	replay *ReplayGuard
	Client *http.Client
	sseCli *http.Client
}

// NewRouter constructs a peer owner router.
func NewRouter(cfg config.Config, nodes *Registry, replay *ReplayGuard) *Router {
	if replay == nil {
		replay = NewReplayGuard()
	}
	return &Router{
		cfg:    cfg,
		nodes:  nodes,
		replay: replay,
		Client: &http.Client{Timeout: 8 * time.Second},
		sseCli: &http.Client{Timeout: 0},
	}
}

// Enabled reports whether peer owner routing is configured and active.
func (rt *Router) Enabled() bool {
	return rt != nil && rt.cfg.OwnerRoutingEnabled && rt.nodes != nil && len(rt.cfg.FleetSecret) >= MinFleetSecretLen
}

// VerifyIncomingPeerHop verifies inbound requests bearing X-CamelRun-Peer-Hop against this node's ID.
func (rt *Router) VerifyIncomingPeerHop(req *http.Request, body []byte) error {
	if rt == nil || rt.nodes == nil {
		return ErrMissingPeerAuth
	}
	_, err := VerifyRequest(req, body, rt.nodes.SelfID(), rt.cfg.FleetSecret, rt.cfg.FleetClockSkew, rt.replay, time.Now())
	return err
}

func copyForwardHeaders(dst, src http.Header) {
	for _, k := range []string{"Authorization", "Content-Type", "Accept", "Idempotency-Key", "Last-Event-ID", "X-Admin-Key", "X-Tenant-Id"} {
		if v := src.Get(k); v != "" {
			dst.Set(k, v)
		}
	}
}

func isIdempotentRead(method string) bool {
	return method == http.MethodGet || method == http.MethodHead
}

func writeOwnerUnavailable(w http.ResponseWriter, msg string) {
	retryAfter := 1
	ae := apierr.New("owner_unavailable", msg)
	ae.RetryAfterSeconds = &retryAfter
	apierr.WriteJSON(w, ae)
}

// TryForwardHTTP proxies a non-streaming request to agentID's remote lease owner.
// Returns handled=true if the response (or a retryable 503 owner_unavailable on ambiguous
// mutating forward) was written to w; returns handled=false ONLY when safe to execute locally.
func (rt *Router) TryForwardHTTP(w http.ResponseWriter, r *http.Request, agentID string, body []byte) (handled bool) {
	if !rt.Enabled() || r.Header.Get(HeaderPeerHop) != "" {
		return false
	}
	ownerID, ownerURL, _, remote := rt.nodes.ResolveAgentOwner(r.Context(), agentID)
	if !remote || ownerURL == "" {
		return false
	}

	targetURL := ownerURL + r.URL.RequestURI()
	var br io.Reader
	if len(body) > 0 {
		br = bytes.NewReader(body)
	}
	fwdReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, br)
	if err != nil {
		return false
	}
	copyForwardHeaders(fwdReq.Header, r.Header)
	fwdReq.Header.Set(HeaderPeerHop, "1")
	SignRequest(fwdReq, body, rt.nodes.SelfID(), ownerID, rt.cfg.FleetSecret, time.Now())

	resp, err := rt.Client.Do(fwdReq)
	if err != nil {
		rt.nodes.InvalidateOwner(agentID)
		if !isIdempotentRead(r.Method) {
			// Once the request may have reached the remote owner, NEVER re-execute locally (prevents duplicate runs).
			writeOwnerUnavailable(w, "Agent lease owner could not be reached reliably; retry safely")
			return true
		}
		return false
	}
	defer resp.Body.Close()

	if resp.Header.Get(HeaderOwnerStale) == "1" {
		rt.nodes.InvalidateOwner(agentID)
		if !isIdempotentRead(r.Method) {
			if _, _, _, stillRemote := rt.nodes.ResolveAgentOwner(r.Context(), agentID); stillRemote {
				writeOwnerUnavailable(w, "Agent lease ownership is in transition; retry safely")
				return true
			}
		}
		return false
	}
	if resp.StatusCode == http.StatusBadGateway || resp.StatusCode == http.StatusServiceUnavailable {
		rt.nodes.InvalidateOwner(agentID)
		if !isIdempotentRead(r.Method) {
			writeOwnerUnavailable(w, "Agent lease owner returned temporary unavailability; retry safely")
			return true
		}
		return false
	}

	for k, vals := range resp.Header {
		if strings.EqualFold(k, "Content-Length") || strings.EqualFold(k, "Transfer-Encoding") {
			continue
		}
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
	return true
}

func isTerminalSSEEvent(ev string) bool {
	return ev == "run_completed" || ev == "run_failed" || ev == "run_cancelled" || ev == "input_required"
}

// TryProxySSE streams live SSE from the agent's remote owner to w, advancing lastSeq ONLY
// after a complete SSE frame (id/event/data + terminating blank line) is written cleanly.
// Returns (handled=true, headersSent, lastSeq): if handled=false and headersSent=true, caller resumes
// local S3 SSE from lastSeq without writing duplicate response headers.
func (rt *Router) TryProxySSE(w http.ResponseWriter, r *http.Request, agentID string, after int64) (handled bool, headersSent bool, lastSeq int64) {
	lastSeq = after
	if !rt.Enabled() || r.Header.Get(HeaderPeerHop) != "" {
		return false, false, lastSeq
	}
	ownerID, ownerURL, _, remote := rt.nodes.ResolveAgentOwner(r.Context(), agentID)
	if !remote || ownerURL == "" {
		return false, false, lastSeq
	}

	targetURL := ownerURL + r.URL.RequestURI()
	fwdReq, err := http.NewRequestWithContext(r.Context(), http.MethodGet, targetURL, nil)
	if err != nil {
		return false, false, lastSeq
	}
	copyForwardHeaders(fwdReq.Header, r.Header)
	if lastSeq > 0 {
		fwdReq.Header.Set("Last-Event-ID", strconv.FormatInt(lastSeq, 10))
	}
	fwdReq.Header.Set(HeaderPeerHop, "1")
	SignRequest(fwdReq, nil, rt.nodes.SelfID(), ownerID, rt.cfg.FleetSecret, time.Now())

	resp, err := rt.sseCli.Do(fwdReq)
	if err != nil {
		rt.nodes.InvalidateOwner(agentID)
		return false, false, lastSeq
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK || resp.Header.Get(HeaderOwnerStale) == "1" {
		rt.nodes.InvalidateOwner(agentID)
		return false, false, lastSeq
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-CamelRun-Owner-Proxied", "1")
	w.WriteHeader(http.StatusOK)
	headersSent = true

	fl, _ := w.(http.Flusher)
	if fl != nil {
		fl.Flush()
	}

	br := bufio.NewReaderSize(resp.Body, 16*1024)
	var frameBuf bytes.Buffer
	var frameSeq int64
	var frameHasData bool
	var frameTerminal bool
	sawTerminal := false

	for {
		line, rErr := br.ReadString('\n')
		if len(line) > 0 && strings.HasSuffix(line, "\n") {
			trimmed := strings.TrimRight(line, "\r\n")
			if strings.HasPrefix(trimmed, "id:") {
				if seq, pErr := strconv.ParseInt(strings.TrimSpace(strings.TrimPrefix(trimmed, "id:")), 10, 64); pErr == nil {
					frameSeq = seq
				}
			} else if strings.HasPrefix(trimmed, "event:") {
				curEv := strings.TrimSpace(strings.TrimPrefix(trimmed, "event:"))
				frameTerminal = isTerminalSSEEvent(curEv)
			} else if strings.HasPrefix(trimmed, "data:") {
				frameHasData = true
			}
			frameBuf.WriteString(line)

			// Complete SSE frame boundary: blank line ends the frame cleanly.
			if trimmed == "" {
				if _, wErr := w.Write(frameBuf.Bytes()); wErr != nil {
					return true, true, lastSeq
				}
				if fl != nil {
					fl.Flush()
				}
				if frameHasData {
					if frameSeq > lastSeq {
						lastSeq = frameSeq
					}
					if frameTerminal {
						sawTerminal = true
					}
				}
				frameBuf.Reset()
				frameSeq = 0
				frameHasData = false
				frameTerminal = false
			}
		}

		if rErr != nil {
			if rErr == io.EOF && (sawTerminal || r.Context().Err() != nil) {
				return true, true, lastSeq
			}
			if r.Context().Err() != nil {
				return true, true, lastSeq
			}
			// Any partial frame in frameBuf is discarded cleanly without writing or advancing lastSeq;
			// caller resumes S3 replay from lastSeq.
			rt.nodes.InvalidateOwner(agentID)
			return false, true, lastSeq
		}
	}
}
