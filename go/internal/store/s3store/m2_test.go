package s3store_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

func newTestStore(t *testing.T) *s3store.Store {
	t.Helper()
	st := s3store.New(store.NewMemObjectStore(), s3store.Options{})
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatal(err)
	}
	return st
}

func TestS3StoreSkillsSchedulesParksAndWorkflows(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	now := time.Now().UnixMilli()

	// 1. Skills CRUD + frontmatter + filtering + validation
	sk, err := st.UpsertSkill(ctx, "tnt_1", "deploy/fly-app", store.UpsertSkillParams{
		Markdown: "---\nname: Fly Deploy\ndescription: Deploy services to Fly\ntags: [fly, infra]\n---\n# Guide\nRun deploy.\n",
		Files: map[string]string{
			"references/cli.md": "flyctl deploy\n",
		},
		Now: now,
	})
	if err != nil {
		t.Fatalf("UpsertSkill: %v", err)
	}
	if sk.Name != "Fly Deploy" || len(sk.Tags) != 2 || sk.Version != 1 || len(sk.ContentHash) != 64 {
		t.Fatalf("unexpected skill: %+v", sk)
	}
	if _, err := st.UpsertSkill(ctx, "tnt_1", "../bad", store.UpsertSkillParams{Markdown: "x", Now: now}); err == nil {
		t.Fatal("expected invalid slug error")
	}
	list, err := st.ListSkills(ctx, "tnt_1", "deploy/", "fly")
	if err != nil || len(list) != 1 || list[0].Slug != "deploy/fly-app" {
		t.Fatalf("ListSkills = (%+v, %v)", list, err)
	}
	gotSk, err := st.GetSkill(ctx, "tnt_1", "deploy/fly-app")
	if err != nil || gotSk.Files["references/cli.md"] != "flyctl deploy\n" {
		t.Fatalf("GetSkill = (%+v, %v)", gotSk, err)
	}
	if del, err := st.DeleteSkill(ctx, "tnt_1", "deploy/fly-app"); err != nil || !del {
		t.Fatalf("DeleteSkill = (%v, %v)", del, err)
	}

	// 2. Schedules CRUD + durable timer job
	cronExpr := "*/5 * * * *"
	sch, err := st.UpsertSchedule(ctx, model.ScheduleRecord{
		ID:        "sch_1",
		AgentID:   "agt_1",
		TenantID:  "tnt_1",
		CronExpr:  &cronExpr,
		TimeZone:  "America/Chicago",
		Prompt:    "check health",
		NextDueAt: now - 1000,
		Enabled:   true,
	}, now)
	if err != nil || sch.ID != "sch_1" {
		t.Fatalf("UpsertSchedule: %+v, %v", sch, err)
	}
	jobs, err := st.ClaimJobs(ctx, "wrk_1", 10, 5*time.Second, now)
	if err != nil || len(jobs) != 1 || jobs[0].Kind != "schedule_fire" {
		t.Fatalf("ClaimJobs schedule = (%+v, %v)", jobs, err)
	}
	nextDue := now + 300_000
	if err := st.AdvanceSchedule(ctx, "agt_1", "sch_1", &nextDue, false, now); err != nil {
		t.Fatalf("AdvanceSchedule: %v", err)
	}
	gotSch, err := st.GetSchedule(ctx, "agt_1", "sch_1")
	if err != nil || gotSch.NextDueAt != nextDue {
		t.Fatalf("GetSchedule = (%+v, %v)", gotSch, err)
	}

	// 3. ParkedWaits: early-callback-before-park race + duplicate delivery + closed delivery
	if err := st.MarkParkedWait(ctx, model.ParkedWait{
		ID:         "call_early",
		Kind:       "webhook_tool",
		State:      "pending",
		TenantID:   "tnt_1",
		AgentID:    "agt_1",
		RunID:      "run_1",
		ToolCallID: "call_early",
		ToolName:   "ci",
		ExpiresAt:  now + 60_000,
		CreatedAt:  now,
		UpdatedAt:  now,
	}); err != nil {
		t.Fatalf("MarkParkedWait: %v", err)
	}
	out1, _, err := st.DeliverParkedSignal(ctx, "agt_1", "call_early", "tnt_1", "run_1", model.ParkedSignalPayload{
		OK: true, Result: json.RawMessage(`{"ok":true}`), At: now + 10,
	}, now+10)
	if err != nil || out1 != "delivered" {
		t.Fatalf("early DeliverParkedSignal = (%q, %v)", out1, err)
	}
	outDup, _, _ := st.DeliverParkedSignal(ctx, "agt_1", "call_early", "tnt_1", "run_1", model.ParkedSignalPayload{OK: true}, now+20)
	if outDup != "duplicate" {
		t.Fatalf("expected duplicate outcome, got %q", outDup)
	}
	// Attempting to park now should return the already-delivered payload without parking!
	lease, err := st.AcquireAgentLease(ctx, "agt_1", "wrk_1", 10*time.Second, now)
	if err != nil {
		t.Fatalf("AcquireAgentLease: %v", err)
	}
	already, _, err := st.ParkRunForWaitFenced(ctx, lease, store.ParkRunForWaitParams{
		RunID: "run_1", WaitID: "call_early", Kind: "webhook_tool", ToolCallID: "call_early", ExpiresAt: now + 60_000, Now: now + 30,
	})
	if err != nil || already == nil || string(already.Result) != `{"ok":true}` {
		t.Fatalf("expected early payload on ParkRunForWaitFenced, got (%+v, %v)", already, err)
	}

	// 4. Workflows + AttemptEpoch fencing
	ik := "wf-idemp-1"
	wf, created, err := st.CreateWorkflow(ctx, model.WorkflowRecord{
		WorkflowID:       "wf_1",
		Scope:            "workflow:test:wf_1",
		Status:           model.WorkflowStatusRunning,
		TenantID:         "tnt_1",
		AgentID:          "agt_1",
		IdempotencyKey:   &ik,
		Code:             "return 42;",
		CodeHash:         "abc",
		StartedAt:        now,
		StartedAtVirtual: now,
		Seed:             12345,
		AttemptEpoch:     1,
	})
	if err != nil || !created || wf.AttemptEpoch != 1 {
		t.Fatalf("CreateWorkflow = (%+v, %v, %v)", wf, created, err)
	}
	dupWf, created2, err := st.CreateWorkflow(ctx, model.WorkflowRecord{
		WorkflowID:     "wf_2",
		AgentID:        "agt_1",
		TenantID:       "tnt_1",
		IdempotencyKey: &ik,
	})
	if err != nil || created2 || dupWf.WorkflowID != "wf_1" {
		t.Fatalf("expected idempotent wf_1, got (%+v, %v, %v)", dupWf, created2, err)
	}
	// Stale epoch rejected with ErrLeaseLost
	_, err = st.UpdateWorkflowCAS(ctx, "agt_1", "wf_1", 99, func(w *model.WorkflowRecord) error {
		w.Status = model.WorkflowStatusCompleted
		return nil
	})
	if !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("expected ErrLeaseLost for stale epoch, got %v", err)
	}
	// Matching epoch succeeds and increments
	updatedWf, err := st.UpdateWorkflowCAS(ctx, "agt_1", "wf_1", 1, func(w *model.WorkflowRecord) error {
		w.AttemptEpoch = 2
		w.Status = model.WorkflowStatusParked
		return nil
	})
	if err != nil || updatedWf.AttemptEpoch != 2 || updatedWf.Status != model.WorkflowStatusParked {
		t.Fatalf("UpdateWorkflowCAS = (%+v, %v)", updatedWf, err)
	}

	// 5. Text run dedupe
	if err := st.ClaimTextRunKey(ctx, "tnt_1", "550e8400-e29b-41d4-a716-446655440000", now); err != nil {
		t.Fatalf("ClaimTextRunKey first: %v", err)
	}
	if err := st.ClaimTextRunKey(ctx, "tnt_1", "550e8400-e29b-41d4-a716-446655440000", now); err == nil {
		t.Fatal("expected duplicate_request error on second ClaimTextRunKey")
	}
}
