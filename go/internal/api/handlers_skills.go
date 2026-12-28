package api

import (
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/auth"
	"github.com/qaml-ai/run/go/internal/store"
)

func skillSlugFromRequest(r *http.Request) string {
	raw := r.PathValue("slug")
	if decoded, err := url.PathUnescape(raw); err == nil {
		return decoded
	}
	return raw
}

func (s *Server) handleListSkills(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	list, err := s.Store.ListSkills(r.Context(), authCtx.TenantID, strings.TrimSpace(r.URL.Query().Get("prefix")), strings.TrimSpace(r.URL.Query().Get("tag")))
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": list})
}

func (s *Server) handleUpsertSkill(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:admin"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		Name        string            `json:"name"`
		Description string            `json:"description"`
		Tags        []string          `json:"tags"`
		Markdown    string            `json:"markdown"`
		Files       map[string]string `json:"files"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	rec, err := s.Store.UpsertSkill(r.Context(), authCtx.TenantID, skillSlugFromRequest(r), store.UpsertSkillParams{
		Name:        body.Name,
		Description: body.Description,
		Tags:        body.Tags,
		Markdown:    body.Markdown,
		Files:       body.Files,
		Now:         time.Now().UnixMilli(),
	})
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleGetSkill(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:read"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	slug := skillSlugFromRequest(r)
	rec, err := s.Store.GetSkill(r.Context(), authCtx.TenantID, slug)
	if err != nil {
		writeStoreErr(w, err, "skill_not_found", "Skill '"+slug+"' not found")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleDeleteSkill(w http.ResponseWriter, r *http.Request) {
	authCtx, err := s.authenticate(r, false, false)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	if err := auth.AssertTenantScope(authCtx, false, "agent:admin"); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	deleted, err := s.Store.DeleteSkill(r.Context(), authCtx.TenantID, skillSlugFromRequest(r))
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": deleted})
}
