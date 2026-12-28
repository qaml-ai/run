package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/schedule"
)

func (s *Server) handleListSchedules(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "read")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	scheds, err := s.Store.ListSchedules(r.Context(), ag.ID)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"schedules": scheds})
}

func (s *Server) handleCreateSchedule(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "admin")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	var body struct {
		ID              string `json:"id"`
		IntervalSeconds *int   `json:"intervalSeconds"`
		Cron            string `json:"cron"`
		CronExpr        string `json:"cronExpr"`
		TimeZone        string `json:"timeZone"`
		RunAt           any    `json:"runAt"`
		Enabled         *bool  `json:"enabled"`
		Prompt          string `json:"prompt"`
	}
	if err := s.readJSON(r, &body); err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	prompt := strings.TrimSpace(body.Prompt)
	if prompt == "" {
		apierr.WriteJSON(w, apierr.New("invalid_request", "`prompt` is required for schedule"))
		return
	}

	var intervalPtr *int
	if body.IntervalSeconds != nil && *body.IntervalSeconds > 0 {
		v := *body.IntervalSeconds
		intervalPtr = &v
	}

	rawCron := strings.TrimSpace(body.CronExpr)
	if rawCron == "" {
		rawCron = strings.TrimSpace(body.Cron)
	}
	var cronPtr *string
	if rawCron != "" {
		norm, cErr := schedule.ValidateCronExpression(rawCron)
		if cErr != nil {
			apierr.WriteJSON(w, cErr)
			return
		}
		cronPtr = &norm
	}

	_, tz, tzErr := schedule.ValidateTimeZone(body.TimeZone)
	if tzErr != nil {
		apierr.WriteJSON(w, tzErr)
		return
	}

	var runAtPtr *int64
	if body.RunAt != nil {
		switch v := body.RunAt.(type) {
		case float64:
			if v > 0 {
				ms := int64(v)
				runAtPtr = &ms
			}
		case json.Number:
			if n, err := v.Int64(); err == nil && n > 0 {
				runAtPtr = &n
			}
		case string:
			if t, err := time.Parse(time.RFC3339, strings.TrimSpace(v)); err == nil {
				ms := t.UnixMilli()
				runAtPtr = &ms
			}
		}
		if runAtPtr == nil {
			apierr.WriteJSON(w, apierr.New("invalid_request", "`runAt` must be a valid ISO timestamp or Unix ms"))
			return
		}
	}

	if intervalPtr == nil && cronPtr == nil && runAtPtr == nil {
		apierr.WriteJSON(w, apierr.New("invalid_request", "Provide `intervalSeconds`, `cron`/`cronExpr`, or `runAt`"))
		return
	}

	now := time.Now().UnixMilli()
	nextDue, err := schedule.ComputeNextDue(intervalPtr, cronPtr, runAtPtr, now, tz)
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	id := strings.TrimSpace(body.ID)
	if id == "" {
		id = crypto.RandomID("sch", 6)
	}
	enabled := true
	if body.Enabled != nil {
		enabled = *body.Enabled
	}

	rec, err := s.Store.UpsertSchedule(r.Context(), model.ScheduleRecord{
		ID:              id,
		AgentID:         ag.ID,
		TenantID:        ag.TenantID,
		IntervalSeconds: intervalPtr,
		CronExpr:        cronPtr,
		TimeZone:        tz,
		RunAt:           runAtPtr,
		Prompt:          prompt,
		NextDueAt:       nextDue,
		Enabled:         enabled,
	}, now)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	if s.Runner != nil {
		if rec.NextDueAt > 0 {
			s.Runner.NotifyTimerAt(rec.NextDueAt)
		} else {
			s.Runner.Wake()
		}
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleDeleteSchedule(w http.ResponseWriter, r *http.Request) {
	_, ag, err := s.resolveAgent(r, "admin")
	if err != nil {
		apierr.WriteJSON(w, err)
		return
	}
	schedID := strings.TrimSpace(r.PathValue("scheduleId"))
	_, err = s.Store.DeleteSchedule(r.Context(), ag.ID, schedID)
	if err != nil {
		writeStoreErr(w, err, "", "")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}
