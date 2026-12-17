package s3store

import (
	"context"
	"errors"
	"sort"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

// workflowStorageDoc wraps model.WorkflowRecord preserving all `json:"-"` internal state across S3 JSON serialization.
type workflowStorageDoc struct {
	model.WorkflowRecord
	TenantID         string                                `json:"tenantId"`
	AgentID          string                                `json:"agentId"`
	IdempotencyKey   *string                               `json:"idempotencyKey,omitempty"`
	Code             string                                `json:"code"`
	CodeHash         string                                `json:"codeHash"`
	PreludeHash      string                                `json:"preludeHash,omitempty"`
	StartedAtVirtual int64                                 `json:"startedAtVirtual"`
	Seed             uint32                                `json:"seed"`
	AttemptEpoch     int64                                 `json:"attemptEpoch"`
	BudgetUSD        *float64                              `json:"budgetUsd,omitempty"`
	PauseOnBudget    bool                                  `json:"pauseOnBudget,omitempty"`
	TimeoutSeconds   int                                   `json:"timeoutSeconds,omitempty"`
	MaxChildren      int                                   `json:"maxChildren,omitempty"`
	Actor            string                                `json:"actor,omitempty"`
	NotifyWebhook    string                                `json:"notifyWebhook,omitempty"`
	StepCache        map[string]model.WorkflowJournalEntry `json:"stepCache,omitempty"`
	Journal          []model.WorkflowJournalEntry          `json:"journal,omitempty"`
}

func toWorkflowStorageDoc(w model.WorkflowRecord) workflowStorageDoc {
	if w.Logs == nil {
		w.Logs = []string{}
	}
	return workflowStorageDoc{
		WorkflowRecord:   w,
		TenantID:         w.TenantID,
		AgentID:          w.AgentID,
		IdempotencyKey:   w.IdempotencyKey,
		Code:             w.Code,
		CodeHash:         w.CodeHash,
		PreludeHash:      w.PreludeHash,
		StartedAtVirtual: w.StartedAtVirtual,
		Seed:             w.Seed,
		AttemptEpoch:     w.AttemptEpoch,
		BudgetUSD:        w.BudgetUSD,
		PauseOnBudget:    w.PauseOnBudget,
		TimeoutSeconds:   w.TimeoutSeconds,
		MaxChildren:      w.MaxChildren,
		Actor:            w.Actor,
		NotifyWebhook:    w.NotifyWebhook,
		StepCache:        w.StepCache,
		Journal:          w.Journal,
	}
}

func (d workflowStorageDoc) toModel() model.WorkflowRecord {
	w := d.WorkflowRecord
	w.TenantID = d.TenantID
	w.AgentID = d.AgentID
	w.IdempotencyKey = d.IdempotencyKey
	w.Code = d.Code
	w.CodeHash = d.CodeHash
	w.PreludeHash = d.PreludeHash
	w.StartedAtVirtual = d.StartedAtVirtual
	w.Seed = d.Seed
	w.AttemptEpoch = d.AttemptEpoch
	w.BudgetUSD = d.BudgetUSD
	w.PauseOnBudget = d.PauseOnBudget
	w.TimeoutSeconds = d.TimeoutSeconds
	w.MaxChildren = d.MaxChildren
	w.Actor = d.Actor
	w.NotifyWebhook = d.NotifyWebhook
	w.StepCache = d.StepCache
	w.Journal = d.Journal
	if w.StepCache == nil {
		w.StepCache = map[string]model.WorkflowJournalEntry{}
	}
	if w.Logs == nil {
		w.Logs = []string{}
	}
	return w
}

type workflowSummaryEntry struct {
	WorkflowID string               `json:"workflowId"`
	Status     model.WorkflowStatus `json:"status"`
	StartedAt  int64                `json:"startedAt"`
}

type workflowsIndexDoc struct {
	Items      map[string]workflowSummaryEntry `json:"items"`
	ByIdempKey map[string]string               `json:"byIdempKey"`
}

func workflowObjKey(agentID, wfID string) string {
	return "agents/" + agentID + "/workflows/" + wfID + ".json"
}

func workflowIndexKey(agentID string) string {
	return "agents/" + agentID + "/workflows_index.json"
}

func (s *Store) CreateWorkflow(ctx context.Context, wf model.WorkflowRecord) (*model.WorkflowRecord, bool, error) {
	if wf.AttemptEpoch == 0 {
		wf.AttemptEpoch = 1
	}
	if wf.StepCache == nil {
		wf.StepCache = map[string]model.WorkflowJournalEntry{}
	}
	if wf.Logs == nil {
		wf.Logs = []string{}
	}
	var existingID string
	_, err := casJSON[workflowsIndexDoc](ctx, s.blobs, workflowIndexKey(wf.AgentID), func() *workflowsIndexDoc {
		return &workflowsIndexDoc{
			Items:      map[string]workflowSummaryEntry{},
			ByIdempKey: map[string]string{},
		}
	}, func(idx *workflowsIndexDoc) error {
		if idx.Items == nil {
			idx.Items = map[string]workflowSummaryEntry{}
		}
		if idx.ByIdempKey == nil {
			idx.ByIdempKey = map[string]string{}
		}
		if wf.IdempotencyKey != nil && *wf.IdempotencyKey != "" {
			if eid, ok := idx.ByIdempKey[*wf.IdempotencyKey]; ok {
				existingID = eid
				return nil
			}
			idx.ByIdempKey[*wf.IdempotencyKey] = wf.WorkflowID
		}
		existingID = ""
		idx.Items[wf.WorkflowID] = workflowSummaryEntry{
			WorkflowID: wf.WorkflowID,
			Status:     wf.Status,
			StartedAt:  wf.StartedAt,
		}
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	if existingID != "" {
		existing, gErr := s.GetWorkflow(ctx, wf.AgentID, existingID)
		if gErr == nil {
			return existing, false, nil
		}
	}
	doc := toWorkflowStorageDoc(wf)
	if _, err := putJSON(ctx, s.blobs, workflowObjKey(wf.AgentID, wf.WorkflowID), doc); err != nil {
		return nil, false, err
	}
	cp := doc.toModel()
	return &cp, true, nil
}

func (s *Store) GetWorkflow(ctx context.Context, agentID, workflowID string) (*model.WorkflowRecord, error) {
	doc, _, err := getJSON[workflowStorageDoc](ctx, s.blobs, workflowObjKey(agentID, workflowID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	m := doc.toModel()
	return &m, nil
}

func (s *Store) ListWorkflows(ctx context.Context, agentID, status string, limit int) ([]model.WorkflowRecord, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	idx, _, err := getJSON[workflowsIndexDoc](ctx, s.blobs, workflowIndexKey(agentID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return []model.WorkflowRecord{}, nil
	}
	if err != nil {
		return nil, err
	}
	entries := make([]workflowSummaryEntry, 0, len(idx.Items))
	for _, it := range idx.Items {
		if status != "" && string(it.Status) != status {
			continue
		}
		entries = append(entries, it)
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].StartedAt != entries[j].StartedAt {
			return entries[i].StartedAt > entries[j].StartedAt
		}
		return entries[i].WorkflowID > entries[j].WorkflowID
	})
	if len(entries) > limit {
		entries = entries[:limit]
	}
	out := make([]model.WorkflowRecord, 0, len(entries))
	for _, e := range entries {
		w, gErr := s.GetWorkflow(ctx, agentID, e.WorkflowID)
		if gErr == nil {
			out = append(out, *w)
		}
	}
	return out, nil
}

func (s *Store) UpdateWorkflowCAS(ctx context.Context, agentID, workflowID string, expectedEpoch int64, mutate func(*model.WorkflowRecord) error) (*model.WorkflowRecord, error) {
	var casErr error
	doc, err := casJSON[workflowStorageDoc](ctx, s.blobs, workflowObjKey(agentID, workflowID), nil, func(cur *workflowStorageDoc) error {
		if expectedEpoch > 0 && cur.AttemptEpoch != expectedEpoch {
			casErr = store.ErrLeaseLost
			return casErr
		}
		m := cur.toModel()
		if err := mutate(&m); err != nil {
			casErr = err
			return err
		}
		*cur = toWorkflowStorageDoc(m)
		return nil
	})
	if err != nil {
		if casErr != nil {
			return nil, casErr
		}
		return nil, err
	}

	m := doc.toModel()
	// Update status in workflow index best-effort so ListWorkflows status filters reflect current status.
	_, _ = casJSON[workflowsIndexDoc](ctx, s.blobs, workflowIndexKey(agentID), func() *workflowsIndexDoc {
		return &workflowsIndexDoc{Items: map[string]workflowSummaryEntry{}, ByIdempKey: map[string]string{}}
	}, func(idx *workflowsIndexDoc) error {
		if idx.Items == nil {
			idx.Items = map[string]workflowSummaryEntry{}
		}
		idx.Items[workflowID] = workflowSummaryEntry{
			WorkflowID: workflowID,
			Status:     m.Status,
			StartedAt:  m.StartedAt,
		}
		return nil
	})
	return &m, nil
}
