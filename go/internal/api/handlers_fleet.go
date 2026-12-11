package api

import (
	"bytes"
	"io"
	"net/http"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/fleet"
)

const maxForwardBodyBytes = 4 * 1024 * 1024

func readBoundedBody(r *http.Request, maxBytes int64) ([]byte, error) {
	if r.Body == nil {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	_ = r.Body.Close()
	if err != nil {
		return nil, apierr.New("invalid_request", "Failed to read request body")
	}
	if int64(len(raw)) > maxBytes {
		return nil, apierr.New("payload_too_large", "Request body exceeds 4 MiB limit")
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
			body, err := readBoundedBody(r, maxForwardBodyBytes)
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
		body, err = readBoundedBody(r, maxForwardBodyBytes)
		if err != nil {
			apierr.WriteJSON(w, err)
			return true
		}
	}
	return s.Fleet.Router.TryForwardHTTP(w, r, agentID, body)
}
