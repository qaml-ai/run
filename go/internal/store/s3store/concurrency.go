package s3store

import (
	"context"
	"errors"
	"time"

	"github.com/qaml-ai/run/go/internal/apierr"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/store"
)

type concurrencyDoc struct {
	TenantID    string             `json:"tenantId"`
	ActiveSlots map[string]slotDoc `json:"activeSlots"`
}

func concurrencyKey(tid string) string {
	return "tenants/" + tid + "/concurrency.json"
}

func pruneExpiredSlots(doc *concurrencyDoc, now int64) {
	if doc.ActiveSlots == nil {
		doc.ActiveSlots = map[string]slotDoc{}
		return
	}
	for rid, sl := range doc.ActiveSlots {
		if sl.ExpiresAt <= now {
			delete(doc.ActiveSlots, rid)
		}
	}
}

func busyAgentsInDoc(doc *concurrencyDoc) map[string]bool {
	busy := make(map[string]bool, len(doc.ActiveSlots))
	for _, sl := range doc.ActiveSlots {
		busy[sl.AgentID] = true
	}
	return busy
}

func (s *Store) CountBusyAgents(ctx context.Context, tenantID string, now int64) (int, int, int, error) {
	ten, err := s.GetTenant(ctx, tenantID)
	if err != nil {
		return 0, 0, 0, err
	}
	doc, _, err := getJSON[concurrencyDoc](ctx, s.blobs, concurrencyKey(tenantID))
	if errors.Is(err, store.ErrObjectNotFound) {
		return 0, ten.ConcurrencyLimit, 0, nil
	}
	if err != nil {
		return 0, 0, 0, err
	}
	pruneExpiredSlots(&doc, now)
	return len(busyAgentsInDoc(&doc)), ten.ConcurrencyLimit, 0, nil
}

func (s *Store) AcquireSlot(ctx context.Context, tenantID, runID, agentID string, ttl time.Duration, now int64) error {
	ten, err := s.GetTenant(ctx, tenantID)
	if err != nil {
		return err
	}
	if ttl <= 0 {
		ttl = 10 * time.Minute
	}
	tok := crypto.RandomID("stk", 6)
	var limitErr error
	_, err = casJSON[concurrencyDoc](ctx, s.blobs, concurrencyKey(tenantID), func() *concurrencyDoc {
		return &concurrencyDoc{TenantID: tenantID, ActiveSlots: map[string]slotDoc{}}
	}, func(doc *concurrencyDoc) error {
		doc.TenantID = tenantID
		pruneExpiredSlots(doc, now)
		busy := busyAgentsInDoc(doc)
		if !busy[agentID] && ten.ConcurrencyLimit > 0 && len(busy) >= ten.ConcurrencyLimit {
			limitErr = apierr.New("concurrency_limit_exceeded", "Tenant concurrency limit reached")
			return limitErr
		}
		doc.ActiveSlots[runID] = slotDoc{
			TenantID:  tenantID,
			RunID:     runID,
			AgentID:   agentID,
			Token:     tok,
			ExpiresAt: now + ttl.Milliseconds(),
		}
		return nil
	})
	if limitErr != nil {
		return limitErr
	}
	if err != nil {
		return err
	}
	_, err = putJSON(ctx, s.blobs, slotPtrKey(runID), slotPtrDoc{TenantID: tenantID, AgentID: agentID, Token: tok})
	return err
}

func (s *Store) RenewSlot(ctx context.Context, runID string, ttl time.Duration, now int64) error {
	ptr, _, err := getJSON[slotPtrDoc](ctx, s.blobs, slotPtrKey(runID))
	if err != nil {
		return nil
	}
	if ttl <= 0 {
		ttl = 10 * time.Minute
	}
	_, _ = casJSON[concurrencyDoc](ctx, s.blobs, concurrencyKey(ptr.TenantID), nil, func(doc *concurrencyDoc) error {
		if sl, ok := doc.ActiveSlots[runID]; ok {
			if ptr.Token != "" && sl.Token != "" && sl.Token != ptr.Token {
				return nil
			}
			sl.ExpiresAt = now + ttl.Milliseconds()
			doc.ActiveSlots[runID] = sl
		}
		return nil
	})
	return nil
}

func (s *Store) ReleaseSlot(ctx context.Context, runID string) error {
	return s.releaseSlotWithToken(ctx, runID, "")
}

func (s *Store) releaseSlotWithToken(ctx context.Context, runID, expectedToken string) error {
	ptr, _, err := getJSON[slotPtrDoc](ctx, s.blobs, slotPtrKey(runID))
	if err != nil {
		return nil
	}
	if expectedToken != "" && ptr.Token != "" && ptr.Token != expectedToken {
		// Newer owner already acquired a fresh slot for this run; do not disturb it!
		return nil
	}
	now := time.Now().UnixMilli()
	released := false
	_, _ = casJSON[concurrencyDoc](ctx, s.blobs, concurrencyKey(ptr.TenantID), nil, func(doc *concurrencyDoc) error {
		pruneExpiredSlots(doc, now)
		if sl, ok := doc.ActiveSlots[runID]; ok {
			if expectedToken != "" && sl.Token != "" && sl.Token != expectedToken {
				return nil
			}
			delete(doc.ActiveSlots, runID)
			released = true
		}
		return nil
	})
	if expectedToken == "" || released {
		// Re-check ptr token wasn't updated concurrently before deleting pointer.
		if curPtr, _, gErr := getJSON[slotPtrDoc](ctx, s.blobs, slotPtrKey(runID)); gErr == nil {
			if expectedToken == "" || curPtr.Token == "" || curPtr.Token == expectedToken {
				_ = s.blobs.Delete(ctx, slotPtrKey(runID))
			}
		}
	}
	return nil
}
