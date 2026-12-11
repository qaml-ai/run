package engine_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/llm"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
)

type spyObjectStore struct {
	store.ObjectStore
	mu      sync.Mutex
	getKeys []string
	puts    []string
}

func newSpyObjectStore(inner store.ObjectStore) *spyObjectStore {
	return &spyObjectStore{ObjectStore: inner}
}

func (s *spyObjectStore) Get(ctx context.Context, key string) ([]byte, store.ObjectMeta, error) {
	s.mu.Lock()
	s.getKeys = append(s.getKeys, key)
	s.mu.Unlock()
	return s.ObjectStore.Get(ctx, key)
}

func (s *spyObjectStore) Put(ctx context.Context, key string, data []byte, contentType string) (store.ObjectMeta, error) {
	s.mu.Lock()
	s.puts = append(s.puts, key)
	s.mu.Unlock()
	return s.ObjectStore.Put(ctx, key, data, contentType)
}

func (s *spyObjectStore) PutIfNotExists(ctx context.Context, key string, data []byte, contentType string) (store.ObjectMeta, error) {
	s.mu.Lock()
	s.puts = append(s.puts, key)
	s.mu.Unlock()
	return s.ObjectStore.PutIfNotExists(ctx, key, data, contentType)
}

func (s *spyObjectStore) ResetGets() {
	s.mu.Lock()
	s.getKeys = nil
	s.mu.Unlock()
}

func (s *spyObjectStore) GetKeys() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]string, len(s.getKeys))
	copy(cp, s.getKeys)
	return cp
}

func (s *spyObjectStore) Puts() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]string, len(s.puts))
	copy(cp, s.puts)
	return cp
}

type memTestLLM struct {
	fn    func(callIdx int, req llm.Request) (llm.Response, error)
	calls atomic.Int64
	mu    sync.Mutex
	reqs  []llm.Request
}

func (s *memTestLLM) Stream(_ context.Context, req llm.Request, _ func(llm.StreamEvent)) (llm.Response, error) {
	idx := int(s.calls.Add(1))
	s.mu.Lock()
	s.reqs = append(s.reqs, req)
	s.mu.Unlock()
	return s.fn(idx, req)
}

func (s *memTestLLM) Requests() []llm.Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]llm.Request, len(s.reqs))
	copy(cp, s.reqs)
	return cp
}

type scriptRichTool struct {
	name string
	fn   func(ctx context.Context, args map[string]any) (engine.ExecResult, error)
}

func (t *scriptRichTool) Name() string        { return t.name }
func (t *scriptRichTool) Description() string { return "scripted test tool" }
func (t *scriptRichTool) Parameters() map[string]any {
	return map[string]any{"type": "object", "properties": map[string]any{}}
}
func (t *scriptRichTool) ReplayPolicy() string { return "safe" }
func (t *scriptRichTool) Execute(ctx context.Context, _ engine.ExecutionMeta, args map[string]any) (string, error) {
	res, err := t.fn(ctx, args)
	return res.Text, err
}
func (t *scriptRichTool) ExecuteRich(ctx context.Context, _ *model.AgentConfig, _ engine.ExecutionMeta, args map[string]any) (engine.ExecResult, error) {
	return t.fn(ctx, args)
}

func setupMemoryTestTenantAndAgent(t *testing.T, st store.Store, idSuffix string, initialCredits float64, modelID string, keyScope *string) *model.AgentConfig {
	t.Helper()
	ctx := context.Background()
	now := time.Now().UnixMilli()
	tenID := "ten_" + idSuffix
	if _, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID:       tenID,
		Name:           "Tenant " + idSuffix,
		Tier:           "paid",
		BillingMode:    "prepaid",
		InitialCredits: initialCredits,
		KeyID:          "key_" + idSuffix,
		KeyName:        "default",
		KeyPrefix:      "cr_live",
		KeyHash:        "hash_" + idSuffix,
		Now:            now,
	}); err != nil {
		t.Fatalf("CreateTenant: %v", err)
	}
	ag, _, err := st.UpsertAgent(ctx, store.UpsertAgentParams{
		CreateOnly: true,
		Config: model.AgentConfig{
			ID:        "ag_" + idSuffix,
			TenantID:  tenID,
			Key:       "agent-" + idSuffix,
			Engine:    "go-loop",
			Model:     modelID,
			KeyScope:  keyScope,
			CreatedAt: now,
			UpdatedAt: now,
		},
	})
	if err != nil {
		t.Fatalf("UpsertAgent: %v", err)
	}
	return ag
}

func TestActiveFromSeqSkipsPreCompactionAndPreResetSegments(t *testing.T) {
	ctx := context.Background()
	spy := newSpyObjectStore(store.NewMemObjectStore())
	st := s3store.New(spy)
	ag := setupMemoryTestTenantAndAgent(t, st, "active_seq", 10.0, "mock/echo", nil)

	lease, err := st.AcquireAgentLease(ctx, ag.ID, "wrk-1", 10*time.Second, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	var preCompSegKeys []string
	for i := 0; i < 4; i++ {
		e, err := st.AppendEntryFenced(ctx, lease, model.AgentEntry{
			AgentID:   ag.ID,
			Kind:      model.EntryUser,
			Role:      "user",
			Content:   model.StoredMessageContent{Text: fmt.Sprintf("old turn %d", i)},
			TokensEst: 4,
			CreatedAt: time.Now().UnixMilli(),
		})
		if err != nil {
			t.Fatal(err)
		}
		if e.Seq == 0 {
			t.Fatal("expected nonzero seq")
		}
	}
	_ = st.ReleaseAgentLease(ctx, lease)

	segs, err := spy.List(ctx, "agents/"+ag.ID+"/journal/", "", 100)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range segs {
		if strings.Contains(s.Key, "/seg_") {
			preCompSegKeys = append(preCompSegKeys, s.Key)
		}
	}
	if len(preCompSegKeys) != 4 {
		t.Fatalf("expected 4 pre-compaction segments, got %d", len(preCompSegKeys))
	}

	compLLM := &memTestLLM{fn: func(_ int, _ llm.Request) (llm.Response, error) {
		return llm.Response{Text: "summary of 4 old turns", StopReason: "stop"}, nil
	}}
	if _, err := engine.CompactHistory(ctx, st, compLLM, ag, "wrk-cmp", "", time.Now().UnixMilli()); err != nil {
		t.Fatalf("CompactHistory: %v", err)
	}

	lease, err = st.AcquireAgentLease(ctx, ag.ID, "wrk-2", 10*time.Second, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEntryFenced(ctx, lease, model.AgentEntry{
		AgentID:   ag.ID,
		Kind:      model.EntryUser,
		Role:      "user",
		Content:   model.StoredMessageContent{Text: "post-compaction turn"},
		TokensEst: 5,
		CreatedAt: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	_ = st.ReleaseAgentLease(ctx, lease)

	// Prove ListActiveAgentEntries skips all pre-compaction segments and archive manifests!
	spy.ResetGets()
	activeEntries, err := st.ListActiveAgentEntries(ctx, ag.ID)
	if err != nil {
		t.Fatalf("ListActiveAgentEntries: %v", err)
	}
	if len(activeEntries) != 2 {
		t.Fatalf("expected compaction + post-compaction = 2 active entries, got %d", len(activeEntries))
	}
	gotKeys := spy.GetKeys()
	for _, k := range gotKeys {
		for _, oldKey := range preCompSegKeys {
			if k == oldKey {
				t.Fatalf("pre-compaction segment %s must NOT be fetched by ListActiveAgentEntries", oldKey)
			}
		}
		if strings.Contains(k, "/manifest_") {
			t.Fatalf("archive manifest %s before ActiveFromSeq must NOT be fetched", k)
		}
	}

	// Prove full history is still intact for explicit history/audit APIs.
	allEntries, err := st.ListAgentEntries(ctx, ag.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(allEntries) != 6 {
		t.Fatalf("expected 6 full entries, got %d", len(allEntries))
	}

	// Prove ResetContext advances ActiveFromSeq past the reset entry too.
	resetSeq, err := engine.ResetContext(ctx, st, ag, "wrk-rst", time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	if resetSeq != 7 {
		t.Fatalf("expected resetSeq=7, got %d", resetSeq)
	}
	spy.ResetGets()
	afterReset, err := st.ListActiveAgentEntries(ctx, ag.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterReset) != 0 {
		t.Fatalf("expected 0 active entries immediately after reset, got %d", len(afterReset))
	}
	for _, k := range spy.GetKeys() {
		if strings.Contains(k, "/seg_") || strings.Contains(k, "/manifest_") {
			t.Fatalf("expected 0 segment/manifest GETs after reset, got %s", k)
		}
	}

	// Backward compatibility: clear activeFromSeq & journalArchiveLastSeq on head.json -> falls back to scanning all.
	rawHead, meta, err := spy.ObjectStore.Get(ctx, "agents/"+ag.ID+"/head.json")
	if err != nil {
		t.Fatal(err)
	}
	var headMap map[string]any
	if err := json.Unmarshal(rawHead, &headMap); err != nil {
		t.Fatal(err)
	}
	delete(headMap, "activeFromSeq")
	delete(headMap, "journalArchiveLastSeq")
	patchedHead, _ := json.Marshal(headMap)
	if _, err := spy.ObjectStore.PutIfMatch(ctx, "agents/"+ag.ID+"/head.json", meta.ETag, patchedHead, "application/json"); err != nil {
		t.Fatal(err)
	}
	compatEntries, err := st.ListActiveAgentEntries(ctx, ag.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(compatEntries) != 7 {
		t.Fatalf("expected legacy fallback (ActiveFromSeq==0) to load all 7 entries, got %d", len(compatEntries))
	}
}

func TestBlobOffloadingLazyRehydrationImageWindowAndRawCap(t *testing.T) {
	ctx := context.Background()
	spy := newSpyObjectStore(store.NewMemObjectStore())
	st := s3store.New(spy)
	ag := setupMemoryTestTenantAndAgent(t, st, "blobs", 10.0, "mock/echo", nil)

	const (
		spillBytes  = 1024
		rawCapBytes = 4096
	)
	tools := engine.NewRegistry(true)
	tools.MaxToolOutputBytes = rawCapBytes

	hugeText := strings.Repeat("Z", rawCapBytes*3)
	png1x1, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
	var turnCounter int
	tools.Register(&scriptRichTool{
		name: "emit_assets",
		fn: func(_ context.Context, args map[string]any) (engine.ExecResult, error) {
			mode, _ := args["mode"].(string)
			turnCounter++
			if mode == "huge" {
				return engine.ExecResult{Text: hugeText}, nil
			}
			// Unique image bytes per call so each image produces a distinct SHA-256 blob.
			imgBytes := append([]byte(nil), png1x1...)
			imgBytes = append(imgBytes, byte(turnCounter), 'i', 'm', 'g')
			return engine.ExecResult{
				Text: fmt.Sprintf("img_%d ok", turnCounter),
				Attachments: []model.RunAttachment{{
					Type:      "image",
					MediaType: "image/png",
					Filename:  fmt.Sprintf("shot-%d.png", turnCounter),
					Data:      base64.StdEncoding.EncodeToString(imgBytes),
				}},
			}, nil
		},
	})

	llmSeq := &memTestLLM{fn: func(callIdx int, req llm.Request) (llm.Response, error) {
		switch callIdx {
		case 1:
			return llm.Response{
				StopReason: "toolUse",
				ToolCalls:  []llm.ToolCall{{ID: "tc_huge", Name: "emit_assets", Args: map[string]any{"mode": "huge"}}},
			}, nil
		case 2:
			return llm.Response{Text: "done huge", StopReason: "stop"}, nil
		case 3:
			// Emit 6 images via 6 tool calls in one assistant turn to fill history past ActiveImageWindow (4).
			var tcs []llm.ToolCall
			for i := 1; i <= 6; i++ {
				tcs = append(tcs, llm.ToolCall{ID: fmt.Sprintf("tc_img_%d", i), Name: "emit_assets", Args: map[string]any{"mode": "img"}})
			}
			return llm.Response{StopReason: "toolUse", ToolCalls: tcs}, nil
		default:
			return llm.Response{Text: "saw active images", StopReason: "stop"}, nil
		}
	}}

	eng := &engine.Engine{
		Store:  st,
		Blobs:  spy,
		LLM:    llmSeq,
		Tools:  tools,
		Broker: events.NewBroker(),
		Cfg: config.Config{
			AllowMockModels:    true,
			BlobSpillBytes:     spillBytes,
			ToolOutputMaxBytes: rawCapBytes,
			ActiveImageWindow:  4,
			MaxRehydrateBytes:  2 << 20,
			LeaseTTL:           10 * time.Second,
			LeaseRenewInterval: 2 * time.Second,
		},
	}

	// Run 1: executes huge tool output (> rawCapBytes), verifies cap + spill BEFORE journal commit.
	run1, err := st.CreateRun(ctx, model.RunRecord{
		ID:             "run_blob_1",
		AgentID:        ag.ID,
		TenantID:       ag.TenantID,
		Actor:          "api",
		Status:         model.RunStatusQueued,
		WhileRunning:   "queue",
		Prompt:         "run huge tool",
		AdmissionState: "admitted",
		Usage:          model.EmptyUsage(),
		StartedAt:      time.Now().UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := eng.ExecuteRun(ctx, ag.ID, run1.ID, "wrk-b1"); err != nil {
		t.Fatalf("ExecuteRun run1: %v", err)
	}

	// Verify blob was written BEFORE the journal segment referencing it.
	puts := spy.Puts()
	blobPutIdx := -1
	journalToolSegIdx := -1
	entries, err := st.ListAgentEntries(ctx, ag.ID)
	if err != nil {
		t.Fatal(err)
	}
	var toolEntry *model.AgentEntry
	for i := range entries {
		if entries[i].Kind == model.EntryToolResult {
			toolEntry = &entries[i]
			break
		}
	}
	if toolEntry == nil || toolEntry.Content.TextRef == nil {
		t.Fatalf("expected EntryToolResult with offloaded TextRef, got %+v", toolEntry)
	}
	ref := toolEntry.Content.TextRef
	if !strings.HasPrefix(ref.Key, fmt.Sprintf("tenants/%s/agents/%s/blobs/", ag.TenantID, ag.ID)) {
		t.Fatalf("unexpected blob key %q", ref.Key)
	}
	if !ref.Truncated {
		t.Fatalf("expected ref.Truncated=true for output > %d bytes", rawCapBytes)
	}
	rawBlob, _, err := spy.ObjectStore.Get(ctx, ref.Key)
	if err != nil {
		t.Fatal(err)
	}
	if len(rawBlob) > rawCapBytes+128 || !strings.Contains(string(rawBlob), fmt.Sprintf("[truncated: output exceeded %d byte limit]", rawCapBytes)) {
		t.Fatalf("expected raw blob capped at %d with truncation note, len=%d", rawCapBytes, len(rawBlob))
	}
	if len(toolEntry.Content.Text) > 512 {
		t.Fatalf("expected journal entry to hold short preview <=512B, got %dB", len(toolEntry.Content.Text))
	}
	for i, pk := range puts {
		if pk == ref.Key && blobPutIdx == -1 {
			blobPutIdx = i
		}
		if strings.HasPrefix(pk, "agents/"+ag.ID+"/journal/e") && strings.Contains(pk, "/seg_") {
			segBytes, _, _ := spy.ObjectStore.Get(ctx, pk)
			if strings.Contains(string(segBytes), ref.Key) && journalToolSegIdx == -1 {
				journalToolSegIdx = i
			}
		}
	}
	if blobPutIdx == -1 || journalToolSegIdx == -1 || blobPutIdx >= journalToolSegIdx {
		t.Fatalf("blob write must precede journal segment commit: blobIdx=%d segIdx=%d", blobPutIdx, journalToolSegIdx)
	}

	// Run 2: emit 6 image attachments -> prove lazy rehydration fetches ONLY last 4 images on final turn!
	run2, err := st.CreateRun(ctx, model.RunRecord{
		ID:             "run_blob_2",
		AgentID:        ag.ID,
		TenantID:       ag.TenantID,
		Actor:          "api",
		Status:         model.RunStatusQueued,
		WhileRunning:   "queue",
		Prompt:         "take 6 screenshots",
		AdmissionState: "admitted",
		Usage:          model.EmptyUsage(),
		StartedAt:      time.Now().UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := eng.ExecuteRun(ctx, ag.ID, run2.ID, "wrk-b2"); err != nil {
		t.Fatalf("ExecuteRun run2: %v", err)
	}

	// Collect all 6 image blob keys in chronological order and test lazy BuildContextWithRehydration.
	allEntries, err := st.ListActiveAgentEntries(ctx, ag.ID)
	if err != nil {
		t.Fatal(err)
	}
	var imgKeys []string
	for _, e := range allEntries {
		for _, att := range e.Content.Attachments {
			imgKeys = append(imgKeys, att.Key)
		}
	}
	if len(imgKeys) != 6 {
		t.Fatalf("expected 6 offloaded image BlobRefs, got %d", len(imgKeys))
	}

	spy.ResetGets()
	_, msgs, err := engine.BuildContextWithRehydration(ctx, spy, ag.Instructions, allEntries, engine.RehydrateOptions{
		ActiveImageWindow: 4,
		HasImageWindow:    true,
		MaxRehydrateBytes: 2 << 20,
		RecentTextWindow:  8,
	})
	if err != nil {
		t.Fatalf("BuildContextWithRehydration: %v", err)
	}
	fetchedSet := map[string]bool{}
	for _, gk := range spy.GetKeys() {
		if strings.Contains(gk, "/blobs/") {
			fetchedSet[gk] = true
		}
	}
	for _, oldImg := range imgKeys[:2] {
		if fetchedSet[oldImg] {
			t.Fatalf("older image %s beyond ActiveImageWindow=4 must NOT be fetched", oldImg)
		}
	}
	for _, recentImg := range imgKeys[2:] {
		if !fetchedSet[recentImg] {
			t.Fatalf("recent image %s inside ActiveImageWindow=4 MUST be fetched", recentImg)
		}
	}
	totalImgs := 0
	omittedNotes := 0
	for _, m := range msgs {
		totalImgs += len(m.Images)
		if strings.Contains(m.Text, "[omitted attachment:") {
			omittedNotes++
		}
	}
	if totalImgs != 4 || omittedNotes != 2 {
		t.Fatalf("expected 4 rehydrated images & 2 omitted placeholders, got imgs=%d omitted=%d", totalImgs, omittedNotes)
	}

	// Ensure dangling missing blob ref returns explicit error rather than silently dropping data.
	if err := spy.ObjectStore.Delete(ctx, imgKeys[5]); err != nil {
		t.Fatal(err)
	}
	if _, _, err := engine.BuildContextWithRehydration(ctx, spy, ag.Instructions, allEntries, engine.RehydrateOptions{
		ActiveImageWindow: 4,
		HasImageWindow:    true,
	}); !errors.Is(err, store.ErrObjectNotFound) {
		t.Fatalf("expected ErrObjectNotFound on missing selected blob, got %v", err)
	}
}

type failSettleOnceStore struct {
	store.Store
	failLeft atomic.Int32
}

func (f *failSettleOnceStore) SettleUsage(ctx context.Context, item model.SettlementOutboxItem, now int64) (bool, error) {
	if f.failLeft.Add(-1) >= 0 {
		return false, errors.New("injected settle failure")
	}
	return f.Store.SettleUsage(ctx, item, now)
}

func TestAutoCompactionTriggersBilledDurablyAndDoesNotLoop(t *testing.T) {
	ctx := context.Background()
	mem := store.NewMemObjectStore()
	rawSt := s3store.New(mem)
	st := &failSettleOnceStore{Store: rawSt}
	st.failLeft.Store(1) // fail inline SettleUsage on compaction so durable outbox path is exercised

	ag := setupMemoryTestTenantAndAgent(t, rawSt, "autocmp", 10.0, "openrouter/openai/gpt-6-luna", nil)

	// Pre-populate entries exceeding 100 tokens (>400 bytes).
	lease0, err := rawSt.AcquireAgentLease(ctx, ag.ID, "wrk-seed", 10*time.Second, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		if _, err := rawSt.AppendEntryFenced(ctx, lease0, model.AgentEntry{
			AgentID:   ag.ID,
			Kind:      model.EntryUser,
			Role:      "user",
			Content:   model.StoredMessageContent{Text: fmt.Sprintf("msg %d %s", i, strings.Repeat("x", 150))},
			TokensEst: 45,
			CreatedAt: time.Now().UnixMilli(),
		}); err != nil {
			t.Fatal(err)
		}
	}
	_ = rawSt.ReleaseAgentLease(ctx, lease0)

	cost := 0.03
	var compCalls atomic.Int64
	var turnCalls atomic.Int64
	client := &memTestLLM{fn: func(_ int, req llm.Request) (llm.Response, error) {
		if req.SystemPrompt == "You are a concise conversation compactor." {
			compCalls.Add(1)
			return llm.Response{
				Provider:   "openrouter",
				Text:       "concise summary",
				StopReason: "stop",
				Usage:      llm.Usage{InputTokens: 50, OutputTokens: 10, BilledCostUSD: &cost, CostSource: "openrouter"},
			}, nil
		}
		turnCalls.Add(1)
		return llm.Response{
			Provider:   "openrouter",
			Text:       "final answer",
			StopReason: "stop",
			Usage:      llm.Usage{InputTokens: 20, OutputTokens: 10, BilledCostUSD: &cost, CostSource: "openrouter"},
		}, nil
	}}

	eng := &engine.Engine{
		Store:  st,
		Blobs:  mem,
		LLM:    client,
		Tools:  engine.NewRegistry(true),
		Broker: events.NewBroker(),
		Cfg: config.Config{
			DefaultModel:         "openrouter/openai/gpt-6-luna",
			AllowMockModels:      true,
			AutoCompactMaxTokens: 100,
			AutoCompactRatio:     0.80,
			LeaseTTL:             10 * time.Second,
			LeaseRenewInterval:   2 * time.Second,
		},
	}

	run, err := rawSt.CreateRun(ctx, model.RunRecord{
		ID:             "run_autocmp_1",
		AgentID:        ag.ID,
		TenantID:       ag.TenantID,
		Actor:          "api",
		Status:         model.RunStatusQueued,
		WhileRunning:   "queue",
		Prompt:         "short question",
		AdmissionState: "admitted",
		Usage:          model.EmptyUsage(),
		StartedAt:      time.Now().UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := eng.ExecuteRun(ctx, ag.ID, run.ID, "wrk-ac1"); err != nil {
		t.Fatalf("ExecuteRun: %v", err)
	}

	gotRun, err := rawSt.GetRun(ctx, ag.ID, run.ID)
	if err != nil || gotRun.Status != model.RunStatusCompleted || gotRun.Text != "final answer" {
		t.Fatalf("expected completed run, got status=%v text=%q err=%v", gotRun.Status, gotRun.Text, err)
	}
	if compCalls.Load() != 1 || turnCalls.Load() != 1 {
		t.Fatalf("expected 1 auto-compaction + 1 turn call, got comp=%d turn=%d", compCalls.Load(), turnCalls.Load())
	}

	// Verify durable context_compacted event emitted.
	evs, _, _ := rawSt.GetEvents(ctx, ag.ID, 0, false, run.ID, 50)
	sawCompEvent := false
	for _, ev := range evs {
		if ev.Type == "context_compacted" {
			sawCompEvent = true
			if auto, _ := ev.Data["automatic"].(bool); !auto {
				t.Fatalf("expected context_compacted automatic=true, got %+v", ev.Data)
			}
		}
	}
	if !sawCompEvent {
		t.Fatal("expected context_compacted event on run")
	}

	// Verify compaction settlement outbox item persisted & drains cleanly (total debited: 0.03 compaction + 0.03 run = 0.06).
	runner := engine.NewRunner(eng, "wrk-drain", 20*time.Millisecond)
	_ = runner.DrainSettlementsOnce(ctx)
	tenAfter, err := rawSt.GetTenant(ctx, ag.TenantID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSpend := model.RoundUSD(10.0 - tenAfter.BalanceUSD); gotSpend != 0.06 {
		t.Fatalf("expected durable billing total 0.06 (0.03 compaction + 0.03 run), got %v", gotSpend)
	}

	// Part B: BYOK + no-loop guard -> Instructions alone exceed threshold, compactor runs ONCE then fails context_too_large.
	scope := "team_a"
	agBYOK := setupMemoryTestTenantAndAgent(t, rawSt, "byok_noloop", 0.0, "openrouter/openai/gpt-6-luna", &scope)
	agBYOK.Instructions = strings.Repeat("SYS", 250) // 750 bytes > 100*4=400 threshold even after compaction!
	if _, _, err := rawSt.UpsertAgent(ctx, store.UpsertAgentParams{Config: *agBYOK}); err != nil {
		t.Fatal(err)
	}
	if err := rawSt.UpsertProviderKey(ctx, store.UpsertProviderKeyParams{
		TenantID:     agBYOK.TenantID,
		Scope:        scope,
		Provider:     "openrouter",
		SealedAPIKey: "sealed_dummy_byok",
		UpdatedAt:    time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}

	compCalls.Store(0)
	turnCalls.Store(0)
	var compKeyScope string
	client2 := &memTestLLM{fn: func(_ int, req llm.Request) (llm.Response, error) {
		if req.SystemPrompt == "You are a concise conversation compactor." {
			compCalls.Add(1)
			compKeyScope = req.KeyScope
			return llm.Response{Provider: "openrouter", Text: "tiny summary", StopReason: "stop", BYOK: true}, nil
		}
		turnCalls.Add(1)
		return llm.Response{Text: "should not reach main model", StopReason: "stop"}, nil
	}}
	eng.LLM = client2

	runNoLoop, err := rawSt.CreateRun(ctx, model.RunRecord{
		ID:             "run_autocmp_noloop",
		AgentID:        agBYOK.ID,
		TenantID:       agBYOK.TenantID,
		Actor:          "api",
		Status:         model.RunStatusQueued,
		WhileRunning:   "queue",
		Prompt:         "hi",
		AdmissionState: "admitted",
		Usage:          model.EmptyUsage(),
		StartedAt:      time.Now().UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := eng.ExecuteRun(ctx, agBYOK.ID, runNoLoop.ID, "wrk-nl"); err != nil {
		t.Fatalf("ExecuteRun no-loop: %v", err)
	}
	gotNoLoop, err := rawSt.GetRun(ctx, agBYOK.ID, runNoLoop.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotNoLoop.Status != model.RunStatusFailed || gotNoLoop.Error == nil || gotNoLoop.Error.Code != "context_too_large" {
		t.Fatalf("expected failed run with context_too_large, got status=%s err=%+v", gotNoLoop.Status, gotNoLoop.Error)
	}
	if compCalls.Load() != 1 || turnCalls.Load() != 0 {
		t.Fatalf("expected exact single compaction attempt and 0 turn calls, got comp=%d turn=%d", compCalls.Load(), turnCalls.Load())
	}
	if compKeyScope != scope {
		t.Fatalf("expected compaction to inherit BYOK KeyScope %q, got %q", scope, compKeyScope)
	}
}
