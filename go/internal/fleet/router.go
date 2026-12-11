package fleet

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/config"
)

const (
	defaultForwardTimeout   = 30 * time.Second
	forwardWaitGrace        = 10 * time.Second
	maxForwardResponseBytes = 16 * 1024 * 1024
	maxProxiedSSELineBytes  = 2 * 1024 * 1024
	maxProxiedSSEFrameBytes = 2 * 1024 * 1024
)

var errSSELineTooLarge = errors.New("sse line exceeds maximum size")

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

// ForwardOptions customizes per-forward deadlines and idempotency inspection.
type ForwardOptions struct {
	WaitTimeout       time.Duration
	HasIdempotencyKey bool
	OrigBody          []byte
}

// ForwardResult holds a buffered upstream response from the remote owner.
type ForwardResult struct {
	StatusCode int
	Header     http.Header
	Body       []byte
}

// NewRouter constructs a peer owner router without a fixed short HTTP client timeout
// (per-request deadlines derive from the caller context and wait timeout).
func NewRouter(cfg config.Config, nodes *Registry, replay *ReplayGuard) *Router {
	if replay == nil {
		replay = NewReplayGuard()
	}
	tr := &http.Transport{
		DialContext: (&net.Dialer{
			Timeout:   3 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		MaxIdleConnsPerHost: 32,
		IdleConnTimeout:     90 * time.Second,
	}
	return &Router{
		cfg:    cfg,
		nodes:  nodes,
		replay: replay,
		Client: &http.Client{Timeout: 0, Transport: tr},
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

// HasIdempotencyKey reports whether r carries a non-empty Idempotency-Key header or JSON body idempotencyKey.
func HasIdempotencyKey(r *http.Request, body []byte) bool {
	if r != nil && strings.TrimSpace(r.Header.Get("Idempotency-Key")) != "" {
		return true
	}
	if len(bytes.TrimSpace(body)) > 0 {
		var peek struct {
			IdempotencyKey string `json:"idempotencyKey"`
		}
		if json.Unmarshal(body, &peek) == nil && strings.TrimSpace(peek.IdempotencyKey) != "" {
			return true
		}
	}
	return false
}

func writeOwnerUnavailable(w http.ResponseWriter, msg string) {
	retryAfter := 1
	ae := apierr.New("owner_unavailable", msg)
	ae.RetryAfterSeconds = &retryAfter
	apierr.WriteJSON(w, ae)
}

func writeOwnerOutcomeUnknown(w http.ResponseWriter, msg string) {
	ae := apierr.New("owner_outcome_unknown", msg)
	apierr.WriteJSON(w, ae)
}

func (rt *Router) writeForwardFailure(w http.ResponseWriter, hasKey, deliveredOrAmbiguous bool, retryableMsg, unknownMsg string) {
	if !deliveredOrAmbiguous || hasKey {
		writeOwnerUnavailable(w, retryableMsg)
		return
	}
	writeOwnerOutcomeUnknown(w, unknownMsg)
}

// ForwardHTTP proxies a non-streaming request to agentID's remote lease owner and returns
// the buffered response when handled=true and res != nil.
// If handled=true and res == nil, ForwardHTTP already wrote an error response to w.
// Returns handled=false ONLY when safe to execute locally.
func (rt *Router) ForwardHTTP(w http.ResponseWriter, r *http.Request, agentID string, body []byte, opts ForwardOptions) (res *ForwardResult, handled bool) {
	if !rt.Enabled() || r.Header.Get(HeaderPeerHop) != "" {
		return nil, false
	}
	ownerID, ownerURL, _, remote := rt.nodes.ResolveAgentOwner(r.Context(), agentID)
	if !remote || ownerURL == "" {
		return nil, false
	}

	origBody := opts.OrigBody
	if len(origBody) == 0 {
		origBody = body
	}
	hasKey := opts.HasIdempotencyKey || HasIdempotencyKey(r, origBody)

	fwdCtx := r.Context()
	var cancel context.CancelFunc
	if rt.Client.Timeout == 0 {
		var limit time.Duration
		if opts.WaitTimeout > 0 {
			limit = opts.WaitTimeout + forwardWaitGrace
		} else if !isIdempotentRead(r.Method) {
			limit = defaultForwardTimeout
		}
		if limit > 0 {
			if curDeadline, ok := fwdCtx.Deadline(); !ok || time.Until(curDeadline) > limit {
				fwdCtx, cancel = context.WithTimeout(fwdCtx, limit)
			}
		}
	}
	if cancel != nil {
		defer cancel()
	}

	var connObtained, wroteAny atomic.Bool
	trace := &httptrace.ClientTrace{
		GotConn:      func(httptrace.GotConnInfo) { connObtained.Store(true) },
		WroteHeaders: func() { wroteAny.Store(true) },
		WroteRequest: func(httptrace.WroteRequestInfo) { wroteAny.Store(true) },
	}
	fwdCtx = httptrace.WithClientTrace(fwdCtx, trace)

	targetURL := ownerURL + r.URL.RequestURI()
	var br io.Reader
	if len(body) > 0 {
		br = bytes.NewReader(body)
	}
	fwdReq, err := http.NewRequestWithContext(fwdCtx, r.Method, targetURL, br)
	if err != nil {
		return nil, false
	}
	copyForwardHeaders(fwdReq.Header, r.Header)
	fwdReq.Header.Set(HeaderPeerHop, "1")
	SignRequest(fwdReq, body, rt.nodes.SelfID(), ownerID, rt.cfg.FleetSecret, time.Now())

	resp, err := rt.Client.Do(fwdReq)
	if err != nil {
		rt.nodes.InvalidateOwner(agentID)
		if !isIdempotentRead(r.Method) {
			deliveredOrAmbiguous := connObtained.Load() || wroteAny.Load()
			rt.writeForwardFailure(
				w,
				hasKey,
				deliveredOrAmbiguous,
				"Agent lease owner could not be reached reliably; retry safely",
				"Agent lease owner timed out or disconnected after request delivery; run outcome is unknown",
			)
			return nil, true
		}
		return nil, false
	}
	defer resp.Body.Close()

	if resp.Header.Get(HeaderOwnerStale) == "1" {
		rt.nodes.InvalidateOwner(agentID)
		if !isIdempotentRead(r.Method) {
			if _, _, _, stillRemote := rt.nodes.ResolveAgentOwner(r.Context(), agentID); stillRemote {
				writeOwnerUnavailable(w, "Agent lease ownership is in transition; retry safely")
				return nil, true
			}
		}
		return nil, false
	}
	if resp.StatusCode == http.StatusBadGateway || resp.StatusCode == http.StatusServiceUnavailable {
		rt.nodes.InvalidateOwner(agentID)
		if !isIdempotentRead(r.Method) {
			rt.writeForwardFailure(
				w,
				hasKey,
				true,
				"Agent lease owner returned temporary unavailability; retry safely",
				"Agent lease owner returned gateway unavailability; run outcome is unknown",
			)
			return nil, true
		}
		return nil, false
	}

	respBytes, rErr := io.ReadAll(io.LimitReader(resp.Body, maxForwardResponseBytes+1))
	if rErr != nil {
		rt.nodes.InvalidateOwner(agentID)
		if !isIdempotentRead(r.Method) {
			rt.writeForwardFailure(
				w,
				hasKey,
				true,
				"Agent lease owner disconnected while sending response; retry safely",
				"Agent lease owner disconnected before completing response; run outcome is unknown",
			)
			return nil, true
		}
		return nil, false
	}
	if len(respBytes) > maxForwardResponseBytes {
		respBytes = respBytes[:maxForwardResponseBytes]
	}

	return &ForwardResult{
		StatusCode: resp.StatusCode,
		Header:     resp.Header.Clone(),
		Body:       respBytes,
	}, true
}

// TryForwardHTTP proxies a non-streaming request to agentID's remote lease owner.
// Returns handled=true if the response (or a fail-closed error on ambiguous
// mutating forward) was written to w; returns handled=false ONLY when safe to execute locally.
func (rt *Router) TryForwardHTTP(w http.ResponseWriter, r *http.Request, agentID string, body []byte) (handled bool) {
	res, handled := rt.ForwardHTTP(w, r, agentID, body, ForwardOptions{OrigBody: body})
	if !handled {
		return false
	}
	if res == nil {
		return true
	}
	for k, vals := range res.Header {
		if strings.EqualFold(k, "Content-Length") || strings.EqualFold(k, "Transfer-Encoding") {
			continue
		}
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(res.StatusCode)
	_, _ = w.Write(res.Body)
	return true
}

func isTerminalSSEEvent(ev string) bool {
	return ev == "run_completed" || ev == "run_failed" || ev == "run_cancelled" || ev == "input_required"
}

func readBoundedLine(br *bufio.Reader, maxBytes int) (string, error) {
	var buf bytes.Buffer
	for {
		frag, err := br.ReadSlice('\n')
		if buf.Len()+len(frag) > maxBytes {
			return "", errSSELineTooLarge
		}
		buf.Write(frag)
		if err == nil || err != bufio.ErrBufferFull {
			return buf.String(), err
		}
	}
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
		line, rErr := readBoundedLine(br, maxProxiedSSELineBytes)
		if errors.Is(rErr, errSSELineTooLarge) {
			rt.nodes.InvalidateOwner(agentID)
			return false, true, lastSeq
		}
		if len(line) > 0 && strings.HasSuffix(line, "\n") {
			if frameBuf.Len()+len(line) > maxProxiedSSEFrameBytes {
				rt.nodes.InvalidateOwner(agentID)
				return false, true, lastSeq
			}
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
