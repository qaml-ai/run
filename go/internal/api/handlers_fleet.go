package api

import (
	"bytes"
	"io"
	"net/http"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/fleet"
)

func (s *Server) withPeerHopGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(fleet.HeaderPeerHop) != "" {
			if s.Fleet == nil || s.Fleet.Router == nil {
				apierr.WriteJSON(w, apierr.New("unauthorized", "Peer routing is not enabled on this node"))
				return
			}
			var body []byte
			if r.Body != nil {
				raw, err := io.ReadAll(io.LimitReader(r.Body, 4*1024*1024))
				_ = r.Body.Close()
				if err != nil {
					apierr.WriteJSON(w, apierr.New("invalid_request", "Failed to read peer request body"))
					return
				}
				body = raw
				r.Body = io.NopCloser(bytes.NewReader(body))
			}
			if err := s.Fleet.Router.VerifyIncomingPeerHop(r, body); err != nil {
				apierr.WriteJSON(w, apierr.New("forbidden", "Invalid or replayed peer signature"))
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleFleetReplicate(w http.ResponseWriter, r *http.Request) {
	if s.Fleet == nil || s.Fleet.Replicator == nil {
		apierr.WriteJSON(w, apierr.New("not_found", "Fleet replication is not enabled"))
		return
	}
	s.Fleet.Replicator.HandleReplicate(w, r)
}

func (s *Server) handleFleetGetWAL(w http.ResponseWriter, r *http.Request) {
	if s.Fleet == nil || s.Fleet.Replicator == nil {
		apierr.WriteJSON(w, apierr.New("not_found", "Fleet replication is not enabled"))
		return
	}
	s.Fleet.Replicator.HandleGetWAL(w, r)
}

func (s *Server) handleFleetAckUploaded(w http.ResponseWriter, r *http.Request) {
	if s.Fleet == nil || s.Fleet.Replicator == nil {
		apierr.WriteJSON(w, apierr.New("not_found", "Fleet replication is not enabled"))
		return
	}
	s.Fleet.Replicator.HandleAckUploaded(w, r)
}

func (s *Server) forwardToOwnerIfRemote(w http.ResponseWriter, r *http.Request, agentID string) bool {
	if s.Fleet == nil || s.Fleet.Router == nil || !s.Fleet.Router.Enabled() {
		return false
	}
	if r.Header.Get(fleet.HeaderPeerHop) != "" {
		if _, _, _, remote := s.Fleet.Nodes.ResolveAgentOwner(r.Context(), agentID); remote {
			w.Header().Set(fleet.HeaderOwnerStale, "1")
			w.WriteHeader(http.StatusServiceUnavailable)
			return true
		}
		return false
	}
	var body []byte
	if r.Body != nil && r.Method != http.MethodGet && r.Method != http.MethodHead {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 4*1024*1024))
		_ = r.Body.Close()
		if err != nil {
			apierr.WriteJSON(w, apierr.New("invalid_request", "Failed to read request body"))
			return true
		}
		body = raw
		r.Body = io.NopCloser(bytes.NewReader(body))
	}
	return s.Fleet.Router.TryForwardHTTP(w, r, agentID, body)
}
