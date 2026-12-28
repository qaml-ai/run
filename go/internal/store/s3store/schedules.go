package s3store

import (
	"context"
	"encoding/json"
	"errors"
	"sort"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

type scheduleDoc struct {
	model.ScheduleRecord
	AgentID  string `json:"agentId"`
	TenantID string `json:"tenantId"`
}

type schedulesDoc struct {
	Schedules map[string]scheduleDoc `json:"schedules"`
}

func agentSchedulesKey(agentID string) string {
	return "agents/" + agentID + "/schedules.json"
}

func scheduleTimerJobID(agentID, schedID string) string {
	return "sched_" + agentID + "_" + schedID
}

func (s *Store) UpsertSchedule(ctx context.Context, sched model.ScheduleRecord, now int64) (*model.ScheduleRecord, error) {
	doc := scheduleDoc{
		ScheduleRecord: sched,
		AgentID:        sched.AgentID,
		TenantID:       sched.TenantID,
	}
	_, err := casJSON[schedulesDoc](ctx, s.blobs, agentSchedulesKey(sched.AgentID), func() *schedulesDoc {
		return &schedulesDoc{Schedules: map[string]scheduleDoc{}}
	}, func(sd *schedulesDoc) error {
		if sd.Schedules == nil {
			sd.Schedules = map[string]scheduleDoc{}
		}
		sd.Schedules[sched.ID] = doc
		return nil
	})
	if err != nil {
		return nil, err
	}

	jobID := scheduleTimerJobID(sched.AgentID, sched.ID)
	_ = s.CompleteJob(ctx, jobID, now)
	if sched.Enabled && sched.NextDueAt > 0 {
		payload, _ := json.Marshal(map[string]any{
			"agentId":    sched.AgentID,
			"tenantId":   sched.TenantID,
			"scheduleId": sched.ID,
			"dueAt":      sched.NextDueAt,
		})
		if err := s.EnqueueJob(ctx, model.DurableJob{
			ID:          jobID,
			Kind:        "schedule_fire",
			JobKey:      "schedule:" + sched.AgentID + ":" + sched.ID,
			PayloadJSON: payload,
			State:       "pending",
			RunAt:       sched.NextDueAt,
			MaxAttempts: 5,
			CreatedAt:   now,
			UpdatedAt:   now,
		}); err != nil {
			return nil, err
		}
	}

	cp := sched
	return &cp, nil
}

func (s *Store) ListSchedules(ctx context.Context, agentID string) ([]model.ScheduleRecord, error) {
	sd, _, err := getJSON[schedulesDoc](ctx, s.blobs, agentSchedulesKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return []model.ScheduleRecord{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := make([]model.ScheduleRecord, 0, len(sd.Schedules))
	for _, d := range sd.Schedules {
		r := d.ScheduleRecord
		r.AgentID = d.AgentID
		r.TenantID = d.TenantID
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].NextDueAt != out[j].NextDueAt {
			return out[i].NextDueAt < out[j].NextDueAt
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (s *Store) GetSchedule(ctx context.Context, agentID, schedID string) (*model.ScheduleRecord, error) {
	sd, _, err := getJSON[schedulesDoc](ctx, s.blobs, agentSchedulesKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	d, ok := sd.Schedules[schedID]
	if !ok {
		return nil, store.ErrNotFound
	}
	r := d.ScheduleRecord
	r.AgentID = d.AgentID
	r.TenantID = d.TenantID
	return &r, nil
}

func (s *Store) DeleteSchedule(ctx context.Context, agentID, schedID string) (bool, error) {
	deleted := false
	_, err := casJSON[schedulesDoc](ctx, s.blobs, agentSchedulesKey(agentID), func() *schedulesDoc {
		return &schedulesDoc{Schedules: map[string]scheduleDoc{}}
	}, func(sd *schedulesDoc) error {
		if sd.Schedules != nil {
			if _, ok := sd.Schedules[schedID]; ok {
				delete(sd.Schedules, schedID)
				deleted = true
			}
		}
		return nil
	})
	if err != nil {
		return false, err
	}
	_ = s.CompleteJob(ctx, scheduleTimerJobID(agentID, schedID), 0)
	return deleted, nil
}

func (s *Store) AdvanceSchedule(ctx context.Context, agentID, schedID string, nextDueAt *int64, disable bool, now int64) error {
	var updated *scheduleDoc
	_, err := casJSON[schedulesDoc](ctx, s.blobs, agentSchedulesKey(agentID), nil, func(sd *schedulesDoc) error {
		d, ok := sd.Schedules[schedID]
		if !ok {
			return store.ErrNotFound
		}
		if disable {
			d.Enabled = false
		}
		if nextDueAt != nil {
			d.NextDueAt = *nextDueAt
		}
		sd.Schedules[schedID] = d
		cp := d
		updated = &cp
		return nil
	})
	if err != nil {
		return err
	}

	jobID := scheduleTimerJobID(agentID, schedID)
	_ = s.CompleteJob(ctx, jobID, now)
	if updated != nil && updated.Enabled && updated.NextDueAt > 0 {
		payload, _ := json.Marshal(map[string]any{
			"agentId":    updated.AgentID,
			"tenantId":   updated.TenantID,
			"scheduleId": updated.ID,
			"dueAt":      updated.NextDueAt,
		})
		_ = s.EnqueueJob(ctx, model.DurableJob{
			ID:          jobID,
			Kind:        "schedule_fire",
			JobKey:      "schedule:" + updated.AgentID + ":" + updated.ID,
			PayloadJSON: payload,
			State:       "pending",
			RunAt:       updated.NextDueAt,
			MaxAttempts: 5,
			CreatedAt:   now,
			UpdatedAt:   now,
		})
	}
	return nil
}
