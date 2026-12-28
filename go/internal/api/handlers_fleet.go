package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/fleet"
	"github.com/qaml-ai/run/go/internal/model"
)

func readBoundedBody(r *http.Request, maxBytes int64) ([]byte, error) {
	if r.Body == nil {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	_ = r.Body.Close()
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return nil, apierr.New("payload_too_large", "Request body exceeds maximum size limit")
		}
		return nil, apierr.New("invalid_request", "Failed to read request body")
	}
	if int64(len(raw)) > maxBytes {
		return nil, apierr.New("payload_too_large", "Request body exceeds maximum size limit")
	}
	r.Body = io.NopCloser(bytes.NewReader(raw))
	return raw, nil
}

func (s *Server) withPeerHopGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(fleet.HeaderPeerHop) != "" {
			if s.Fleet == nil || s.Fleet.Router == nil {
				apierr.WriteJSON(w, apierr.New("unauthorized", "Peer routing is not enabled on this node"))
				return
			}
			body, err := readBoundedBody(r, s.maxRequestBodyBytes())
			if err != nil {
				apierr.WriteJSON(w, err)
				return
			}
			if err := s.Fleet.Router.VerifyIncomingPeerHop(r, body); err != nil {
				apierr.WriteJSON(w, apierr.New("forbidden", "Invalid or replayed peer signature"))
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) forwardToOwnerIfRemote(w http.ResponseWriter, r *http.Request, agentID string) bool {
	if s.Fleet == nil || s.Fleet.Router == nil || !s.Fleet.Router.Enabled() {
		return false
	}
	if r.Header.Get(fleet.HeaderPeerHop) != "" {
		ownerID, _, _, _ := s.Fleet.Nodes.ResolveAgentOwner(r.Context(), agentID)
		if ownerID != s.Fleet.Nodes.SelfID() {
			w.Header().Set(fleet.HeaderOwnerStale, "1")
			w.WriteHeader(http.StatusServiceUnavailable)
			return true
		}
		return false
	}
	var body []byte
	if r.Body != nil && r.Method != http.MethodGet && r.Method != http.MethodHead {
		var err error
		body, err = readBoundedBody(r, s.maxRequestBodyBytes())
		if err != nil {
			apierr.WriteJSON(w, err)
			return true
		}
	}
	return s.Fleet.Router.TryForwardHTTP(w, r, agentID, body)
}

func (s *Server) waitForRunLocal(ctx context.Context, agentID, runID string, timeout time.Duration) (*model.RunRecord, error) {
	if s.Runner != nil {
		return s.Runner.WaitForRun(ctx, agentID, runID, timeout)
	}
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	for {
		rec, err := s.Store.GetRun(ctx, agentID, runID)
		if err == nil && (rec.Status.IsTerminal() || rec.Status == model.RunStatusInputRequired) {
			return rec, nil
		}
		if err != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			rec, gErr := s.Store.GetRun(context.Background(), agentID, runID)
			if gErr == nil {
				return rec, nil
			}
			return nil, ctx.Err()
		case <-ticker.C:
		}
	}
}

func (s *Server) forwardRunWaitToOwnerIfRemote(w http.ResponseWriter, r *http.Request, agentID string) bool {
	if s.Fleet == nil || s.Fleet.Router == nil || !s.Fleet.Router.Enabled() {
		return false
	}
	if r.Header.Get(fleet.HeaderPeerHop) != "" {
		ownerID, _, _, _ := s.Fleet.Nodes.ResolveAgentOwner(r.Context(), agentID)
		if ownerID != s.Fleet.Nodes.SelfID() {
			w.Header().Set(fleet.HeaderOwnerStale, "1")
			w.WriteHeader(http.StatusServiceUnavailable)
			return true
		}
		return false
	}
	var body []byte
	if r.Body != nil && r.Method != http.MethodGet && r.Method != http.MethodHead {
		var err error
		body, err = readBoundedBody(r, s.maxRequestBodyBytes())
		if err != nil {
			apierr.WriteJSON(w, err)
			return true
		}
	}
	var peek struct {
		Wait      bool  `json:"wait"`
		TimeoutMs int64 `json:"timeoutMs"`
	}
	if len(bytes.TrimSpace(body)) > 0 {
		_ = json.Unmarshal(body, &peek)
	}
	if !peek.Wait {
		return s.Fleet.Router.TryForwardHTTP(w, r, agentID, body)
	}

	// Forward wait=false so the owner accepts/queues without holding an HTTP connection open,
	// then wait locally on shared bucket run state honoring r.Context() and timeoutMs.
	modBody := body
	var rawMap map[string]json.RawMessage
	if json.Unmarshal(body, &rawMap) == nil && rawMap != nil {
		rawMap["wait"] = json.RawMessage("false")
		if encoded, mErr := json.Marshal(rawMap); mErr == nil {
			modBody = encoded
		}
	}
	timeout := 30 * time.Second
	if peek.TimeoutMs > 0 {
		timeout = time.Duration(peek.TimeoutMs) * time.Millisecond
	}

	res, handled := s.Fleet.Router.ForwardHTTP(w, r, agentID, modBody, fleet.ForwardOptions{
		WaitTimeout: timeout,
		OrigBody:    body,
	})
	if !handled {
		return false
	}
	if res == nil {
		return true
	}

	if res.StatusCode == http.StatusAccepted || res.StatusCode == http.StatusOK {
		var rec model.RunRecord
		if json.Unmarshal(res.Body, &rec) == nil && rec.ID != "" {
			waitRunID := rec.ID
			if rec.BatchedInto != nil && *rec.BatchedInto != "" {
				waitRunID = *rec.BatchedInto
			}
			if waitRunID != rec.ID || (!rec.Status.IsTerminal() && rec.Status != model.RunStatusInputRequired) {
				finalRec, wErr := s.waitForRunLocal(r.Context(), agentID, waitRunID, timeout)
				if r.Context().Err() != nil {
					return true
				}
				if wErr != nil {
					writeStoreErr(w, wErr, "", "")
					return true
				}
				if waitRunID != rec.ID {
					if latest, gErr := s.Store.GetRun(r.Context(), agentID, rec.ID); gErr == nil {
						finalRec = latest
					}
				}
				writeJSON(w, http.StatusOK, finalRec)
				return true
			}
			writeJSON(w, http.StatusOK, rec)
			return true
		}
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
