package workflow_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/crypto"
	"github.com/qaml-ai/run/go/internal/engine"
	"github.com/qaml-ai/run/go/internal/events"
	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/sandbox"
	"github.com/qaml-ai/run/go/internal/store"
	"github.com/qaml-ai/run/go/internal/store/s3store"
	"github.com/qaml-ai/run/go/internal/workflow"
)

func makeMemWorkflowEngine(t testing.TB, maxMemMB int, timeoutMs, sleepThreshMs int64, hookURL string) (*s3store.Store, *workflow.Engine, *model.AgentConfig) {
	t.Helper()
	memObj := store.NewMemObjectStore()
	st := s3store.New(memObj)
	_ = st.Migrate(context.Background())

	cfg := config.Config{
		StoreBackend:                 "mem",
		AllowDevVault:                true,
		AllowLoopbackURLs:            true,
		AllowMockModels:              true,
		DefaultModel:                 "openrouter/openai/gpt-6-luna",
		WorkflowSleepParkThresholdMs: sleepThreshMs,
		CodemodePoolSize:             2,
		CodemodeMaxMemoryMB:          maxMemMB,
		CodemodeTimeoutMs:            timeoutMs,
		AllowDevFakeSandbox:          true,
	}
	sb, _ := sandbox.NewFakeDriver(t.TempDir()+"/ws", true)
	tools := engine.NewRegistry(true)
	tools.Store = st
	tools.Sandbox = sb
	engine.RegisterDefaultBuiltins(tools)
	broker := events.NewBroker()
	runEng := &engine.Engine{Store: st, LLM: &fixedLLM{costPerTurn: 0.001}, Tools: tools, Broker: broker, Cfg: cfg}
	wfEng := workflow.NewEngine(st, runEng, nil, tools, sb, nil, nil, nil, broker, cfg)
	t.Cleanup(wfEng.Close)
	tools.Workflows = wfEng

	ctx := context.Background()
	now := time.Now().UnixMilli()
	_, err := st.CreateTenant(ctx, store.CreateTenantParams{
		TenantID:         "tnt_sbx",
		Name:             "Sandbox Test",
		Tier:             "pro",
		BillingMode:      "prepaid",
		InitialCredits:   50,
		ConcurrencyLimit: 10,
		RateLimitRPM:     1000,
		KeyID:            "key_sbx",
		KeyName:          "def",
		KeyPrefix:        "cr_live_tnt_sbx.",
		KeyHash:          crypto.SHA256Hex("secret"),
		Now:              now,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, tokHash := crypto.MintAgentToken("tnt_sbx", "ag_sbx")
	var customTools []model.CustomToolSpec
	if hookURL != "" {
		customTools = []model.CustomToolSpec{{
			Name:     "test_hook",
			URL:      hookURL,
			Mutating: false,
		}}
	}
	ag, _, err := st.UpsertAgent(ctx, store.UpsertAgentParams{
		Config: model.AgentConfig{
			ID:            "ag_sbx",
			TenantID:      "tnt_sbx",
			Key:           "sbx-agent",
			Engine:        "go-loop",
			Model:         "openrouter/openai/gpt-6-luna",
			Tools:         customTools,
			Builtins:      []string{"files", "bash"},
			Queue:         model.QueueModeConfig{Mode: "each"},
			Branch:        "main",
			SpendLimitUSD: 10,
			TokenHash:     tokHash,
			CreatedAt:     now,
			UpdatedAt:     now,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		wfEng.Wait()
		_ = st.Close()
	})
	return st, wfEng, ag
}

func TestCodemodeMemoryBombs(t *testing.T) {
	_, wfEng, ag := makeMemWorkflowEngine(t, 32, 30000, 2000, "")

	// Warm up one-time WASM compilation before measuring heap growth.
	warm, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: `return 1 + 1;`,
		Wait: true,
	})
	if err != nil || warm.Status != model.WorkflowStatusCompleted {
		t.Fatalf("warmup failed: rec=%+v err=%v", warm, err)
	}

	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)

	bombs := []struct {
		name string
		code string
	}{
		{
			name: "string_repeat_1e9",
			code: `return "a".repeat(1e9).length;`,
		},
		{
			name: "uint8array_256mb",
			code: `const b = new Uint8Array(256 * 1024 * 1024); return b.byteLength;`,
		},
		{
			name: "array_growth_bomb",
			code: `const a = []; for (let i = 0; i < 128; i++) a.push(new Array(131072).fill(i)); return a.length;`,
		},
	}

	for _, tc := range bombs {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Now()
			rec, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
				Code: tc.code,
				Wait: true,
			})
			elapsed := time.Since(start)
			if err != nil {
				t.Fatalf("StartWorkflow error: %v", err)
			}
			if rec.Status != model.WorkflowStatusFailed || rec.Error == nil {
				t.Fatalf("expected failed workflow for %s, got status=%s result=%#v", tc.name, rec.Status, rec.Result)
			}
			if !strings.Contains(strings.ToLower(rec.Error.Message), "memory") {
				t.Fatalf("expected memory limit error for %s, got code=%s msg=%q", tc.name, rec.Error.Code, rec.Error.Message)
			}
			t.Logf("%s trapped cleanly in %v: code=%s msg=%q", tc.name, elapsed, rec.Error.Code, rec.Error.Message)
		})
	}

	var afterRaw runtime.MemStats
	runtime.ReadMemStats(&afterRaw)
	runtime.GC()
	var afterGC runtime.MemStats
	runtime.ReadMemStats(&afterGC)

	var growthRaw, growthGC uint64
	if afterRaw.HeapAlloc > before.HeapAlloc {
		growthRaw = afterRaw.HeapAlloc - before.HeapAlloc
	}
	if afterGC.HeapAlloc > before.HeapAlloc {
		growthGC = afterGC.HeapAlloc - before.HeapAlloc
	}
	t.Logf("HeapAlloc before=%.2f MiB afterBombs=%.2f MiB (delta=+%.2f MiB) afterGC=%.2f MiB (delta=+%.2f MiB)",
		float64(before.HeapAlloc)/(1024*1024),
		float64(afterRaw.HeapAlloc)/(1024*1024),
		float64(growthRaw)/(1024*1024),
		float64(afterGC.HeapAlloc)/(1024*1024),
		float64(growthGC)/(1024*1024),
	)
	if growthRaw >= 100*1024*1024 {
		t.Fatalf("Go HeapAlloc grew too much before GC: %d bytes (>= 100 MiB)", growthRaw)
	}
	if growthGC >= 32*1024*1024 {
		t.Fatalf("Go HeapAlloc grew too much after GC: %d bytes (>= 32 MiB)", growthGC)
	}
}

func TestCodemodeInfiniteLoopTimeoutAndCancel(t *testing.T) {
	_, wfEng, ag := makeMemWorkflowEngine(t, 32, 200, 5000, "")

	// Warm up compilation before timed assertions.
	warm, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: `return "warm";`,
		Wait: true,
	})
	if err != nil || warm.Status != model.WorkflowStatusCompleted {
		t.Fatalf("warmup failed: rec=%+v err=%v", warm, err)
	}

	t.Run("sync_infinite_loop_cpu_timeout", func(t *testing.T) {
		start := time.Now()
		rec, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
			Code: `while (true) {}`,
			Wait: true,
		})
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("StartWorkflow error: %v", err)
		}
		if rec.Status != model.WorkflowStatusFailed || rec.Error == nil || rec.Error.Code != "workflow_timeout" {
			t.Fatalf("expected workflow_timeout failure, got %+v", rec)
		}
		if elapsed >= 450*time.Millisecond {
			t.Fatalf("infinite loop took too long to abort: %v (want < 450ms)", elapsed)
		}
		t.Logf("while(true){} terminated in %v (%s)", elapsed, rec.Error.Message)
	})

	t.Run("microtask_infinite_loop_cpu_timeout", func(t *testing.T) {
		start := time.Now()
		rec, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
			Code: `function spin() { return Promise.resolve().then(spin); } return spin();`,
			Wait: true,
		})
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("StartWorkflow error: %v", err)
		}
		if rec.Status != model.WorkflowStatusFailed || rec.Error == nil || rec.Error.Code != "workflow_timeout" {
			t.Fatalf("expected workflow_timeout failure, got %+v", rec)
		}
		if elapsed >= 450*time.Millisecond {
			t.Fatalf("microtask loop took too long to abort: %v (want < 450ms)", elapsed)
		}
		t.Logf("microtask spin terminated in %v (%s)", elapsed, rec.Error.Message)
	})

	t.Run("context_deadline_cancels_promptly", func(t *testing.T) {
		_, wfLong, agLong := makeMemWorkflowEngine(t, 32, 30000, 5000, "")
		ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
		defer cancel()
		start := time.Now()
		_, err := wfLong.StartWorkflow(ctx, agLong, workflow.StartOptions{
			Code: `while (true) {}`,
			Wait: true,
		})
		elapsed := time.Since(start)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded, got %v", err)
		}
		if elapsed >= 550*time.Millisecond {
			t.Fatalf("context deadline took too long: %v (want < 550ms)", elapsed)
		}
		t.Logf("context timeout aborted in %v", elapsed)
	})

	t.Run("context_cancel_cancels_promptly", func(t *testing.T) {
		_, wfLong, agLong := makeMemWorkflowEngine(t, 32, 30000, 5000, "")
		ctx, cancel := context.WithCancel(context.Background())
		time.AfterFunc(200*time.Millisecond, cancel)
		start := time.Now()
		_, err := wfLong.StartWorkflow(ctx, agLong, workflow.StartOptions{
			Code: `while (true) {}`,
			Wait: true,
		})
		elapsed := time.Since(start)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if elapsed >= 450*time.Millisecond {
			t.Fatalf("context cancel took too long: %v (want < 450ms)", elapsed)
		}
		t.Logf("context cancel aborted in %v", elapsed)
	})

	t.Run("host_wait_does_not_consume_js_cpu_budget", func(t *testing.T) {
		// JS CPU budget is 500ms, while host sleep is 800ms (below park threshold 5000ms).
		_, wfTight, agTight := makeMemWorkflowEngine(t, 32, 500, 5000, "")
		start := time.Now()
		rec, err := wfTight.StartWorkflow(context.Background(), agTight, workflow.StartOptions{
			Code: `await wf.sleep(800); return "woke";`,
			Wait: true,
		})
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("StartWorkflow error: %v", err)
		}
		if rec.Status != model.WorkflowStatusCompleted || rec.Result != "woke" {
			t.Fatalf("expected host wait to succeed without burning JS CPU budget, got status=%s res=%#v err=%+v", rec.Status, rec.Result, rec.Error)
		}
		t.Logf("host wait 800ms succeeded in %v with 500ms JS CPU cap", elapsed)
	})
}

func TestCodemodeJSFeaturesAndWfAPI(t *testing.T) {
	var toolCalls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Arguments map[string]any `json:"arguments"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		n := toolCalls.Add(1)
		if body.Arguments["fail"] == true {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"tool boom"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"n": n, "echo": body.Arguments["v"]})
	}))
	defer srv.Close()

	_, wfEng, ag := makeMemWorkflowEngine(t, 32, 5000, 2000, srv.URL)

	t.Run("es2023_features_and_wf_helpers", func(t *testing.T) {
		code := `
console.log("starting", { ok: true });
const [p1, p2] = await Promise.all([
  Promise.resolve({ a: 10 }),
  Promise.resolve({ b: 20 }),
]);
const { a } = p1;
const { b } = p2;
const parsed = JSON.parse(JSON.stringify({ nums: [1, 2, 3, 4, 5] }));
const evens = parsed.nums.filter(x => x % 2 === 0).map(x => x * 10);

let caughtToolErr = "";
try {
  await wf.tool("test_hook", { fail: true });
} catch (err) {
  caughtToolErr = err.message;
}

const phaseOut = await wf.phase("compute", async (pwf) => {
  const s1 = await pwf.step("double", () => a + b);
  const ck = await pwf.commit("mid");
  const okTool = await pwf.tool("test_hook", { v: "hello" });
  return { s1, committed: ck.committed, okTool };
});

return {
  summary: ` + "`sum=${a + b},evens=${evens.join(\",\")}`" + `,
  caughtNonEmpty: caughtToolErr.length > 0,
  phaseOut,
};
`
		rec, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
			Code: code,
			Wait: true,
		})
		if err != nil {
			t.Fatalf("StartWorkflow: %v", err)
		}
		if rec.Status != model.WorkflowStatusCompleted {
			t.Fatalf("expected completed, got %s (err=%+v)", rec.Status, rec.Error)
		}
		if len(rec.Logs) != 1 || rec.Logs[0] != `starting {"ok":true}` {
			t.Fatalf("unexpected logs: %#v", rec.Logs)
		}
		if len(rec.Phases) != 1 || rec.Phases[0].Name != "compute" || rec.Phases[0].Status != "completed" {
			t.Fatalf("unexpected phases: %+v", rec.Phases)
		}
		resMap, ok := rec.Result.(map[string]any)
		if !ok {
			t.Fatalf("unexpected result: %#v", rec.Result)
		}
		if resMap["summary"] != "sum=30,evens=20,40" || resMap["caughtNonEmpty"] != true {
			t.Fatalf("unexpected result fields: %#v", resMap)
		}
		po := resMap["phaseOut"].(map[string]any)
		okTool := po["okTool"].(map[string]any)
		if po["s1"].(float64) != 30 || po["committed"] != true || okTool["echo"] != "hello" {
			t.Fatalf("unexpected phaseOut: %#v", po)
		}
	})

	t.Run("unknown_wf_method_throws_hinted_typeerror", func(t *testing.T) {
		rec, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
			Code: `const m = "spawn"; await wf[m]("x", "y");`,
			Wait: true,
		})
		if err != nil {
			t.Fatalf("StartWorkflow: %v", err)
		}
		if rec.Status != model.WorkflowStatusFailed || rec.Error == nil || !strings.Contains(rec.Error.Message, "wf.spawn is not a workflow method: use wf.run") {
			t.Fatalf("expected workflow method TypeError failure, got %+v", rec)
		}
	})

	t.Run("stack_overflow_traps_cleanly", func(t *testing.T) {
		_, wfFast, agFast := makeMemWorkflowEngine(t, 32, 200, 2000, "")
		rec, err := wfFast.StartWorkflow(context.Background(), agFast, workflow.StartOptions{
			Code: `function recurse(n) { return 1 + recurse(n + 1); } return recurse(0);`,
			Wait: true,
		})
		if err != nil {
			t.Fatalf("StartWorkflow: %v", err)
		}
		if rec.Status != model.WorkflowStatusFailed || rec.Error == nil {
			t.Fatalf("expected failed workflow on stack overflow, got %+v", rec)
		}
		t.Logf("stack overflow trapped cleanly: %s %q", rec.Error.Code, rec.Error.Message)
	})
}

func TestCodemodeStepAndPhaseDurableReplay(t *testing.T) {
	var stepBodyRuns atomic.Int64
	dir := t.TempDir()
	st1, wf1, _, stop1 := makeWorkflowStack(t, dir, 30, nil)
	ag := seedWorkflowTenantAndAgent(t, st1, "http://127.0.0.1:9")

	// Use console.log inside wf.step to count whether the step body re-runs after park/resume.
	code := `
const out = await wf.phase("build", async (pwf) => {
  const pre = await pwf.step("prep", () => {
    console.log("prep_ran");
    return { val: 42 };
  });
  await pwf.sleep(100);
  const post = await pwf.step("finish", () => pre.val + 8);
  return { pre, post };
});
return out;
`
	rec, err := wf1.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: code,
		Wait: true,
	})
	if err != nil {
		t.Fatalf("StartWorkflow: %v", err)
	}
	if rec.Status != model.WorkflowStatusParked {
		t.Fatalf("expected parked workflow, got %s (err=%+v)", rec.Status, rec.Error)
	}
	for _, l := range rec.Logs {
		if l == "prep_ran" {
			stepBodyRuns.Add(1)
		}
	}
	stop1()

	st2, _, _, stop2 := makeWorkflowStack(t, dir, 30, nil)
	defer stop2()

	done := waitForWorkflow(t, st2, ag.ID, rec.WorkflowID, func(w *model.WorkflowRecord) bool {
		return w.Status == model.WorkflowStatusCompleted || w.Status == model.WorkflowStatusFailed
	})
	if done.Status != model.WorkflowStatusCompleted {
		t.Fatalf("expected completed after restart, got %s (err=%+v)", done.Status, done.Error)
	}
	if stepBodyRuns.Load() != 1 {
		t.Fatalf("expected prep_ran once before park, got %d", stepBodyRuns.Load())
	}
	for _, l := range done.Logs {
		if l == "prep_ran" {
			// Ensure replay attempt did not emit prep_ran again.
			t.Fatalf("wf.step closure re-executed during replay! logs=%#v", done.Logs)
		}
	}
	if len(done.Phases) != 1 || done.Phases[0].Name != "build" || done.Phases[0].Status != "completed" {
		t.Fatalf("unexpected phase status after replay: %+v", done.Phases)
	}
	res := done.Result.(map[string]any)
	if res["post"].(float64) != 50 {
		t.Fatalf("unexpected phase/step result: %#v", res)
	}
}

func TestCodemodeIsolationAndNoWASILeaks(t *testing.T) {
	_, wfEng, ag := makeMemWorkflowEngine(t, 32, 5000, 2000, "")

	r1, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: `
globalThis.__leakedSecret = "tenant-a-secret";
Object.prototype.__polluted = 42;
return { secret: globalThis.__leakedSecret, polluted: ({}).__polluted };
`,
		Wait: true,
	})
	if err != nil || r1.Status != model.WorkflowStatusCompleted {
		t.Fatalf("run 1 failed: rec=%+v err=%v", r1, err)
	}

	r2, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: `
const t0 = Date.now();
let sum = 0;
for (let i = 0; i < 50000; i++) sum += i;
const t1 = Date.now();
const rng = Math.random();
return {
  leakedType: typeof globalThis.__leakedSecret,
  pollutedType: typeof ({}).__polluted,
  globals: {
    os: typeof os,
    std: typeof std,
    bjson: typeof bjson,
    process: typeof process,
    require: typeof require,
    fetch: typeof fetch,
    setTimeout: typeof setTimeout,
  },
  clockFrozen: t0 === t1,
  rngInRange: rng >= 0 && rng < 1,
  sum,
};
`,
		Wait: true,
	})
	if err != nil || r2.Status != model.WorkflowStatusCompleted {
		t.Fatalf("run 2 failed: rec=%+v err=%v", r2, err)
	}
	res := r2.Result.(map[string]any)
	if res["leakedType"] != "undefined" || res["pollutedType"] != "undefined" {
		t.Fatalf("state leaked across runs: %#v", res)
	}
	if res["clockFrozen"] != true || res["rngInRange"] != true {
		t.Fatalf("clock/rng determinism failed: %#v", res)
	}
	globals := res["globals"].(map[string]any)
	for k, v := range globals {
		if v != "undefined" {
			t.Fatalf("unexpected ambient global %s=%v", k, v)
		}
	}
}

func TestCodemodeReplayPreservesRaceWinnerBetweenToolAndCachedStep(t *testing.T) {
	var fastCalls atomic.Int64
	var slowCalls atomic.Int64
	var recordCalls atomic.Int64
	var mu sync.Mutex
	var recordedWinner string

	toolSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Tool      string         `json:"tool"`
			Arguments map[string]any `json:"arguments"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch body.Tool {
		case "fast_tool":
			fastCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"tool": "fast", "ok": true})
		case "slow_tool":
			time.Sleep(80 * time.Millisecond)
			slowCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"tool": "slow", "ok": true})
		case "record_winner":
			recordCalls.Add(1)
			winner, _ := body.Arguments["winner"].(string)
			mu.Lock()
			recordedWinner = winner
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"chosen": winner})
		default:
			http.Error(w, "unknown tool", http.StatusBadRequest)
		}
	}))
	defer toolSrv.Close()

	dir := t.TempDir()
	st1, wf1, _, stop1 := makeWorkflowStack(t, dir, 30, nil)
	ag := seedWorkflowTenantAndAgent(t, st1, toolSrv.URL)
	ag.Tools = []model.CustomToolSpec{
		{Name: "fast_tool", URL: toolSrv.URL, Mutating: true},
		{Name: "slow_tool", URL: toolSrv.URL, Mutating: true},
		{Name: "record_winner", URL: toolSrv.URL, Mutating: true},
	}
	var err error
	ag, _, err = st1.UpsertAgent(context.Background(), store.UpsertAgentParams{Config: *ag})
	if err != nil {
		t.Fatal(err)
	}

	code := `
const fastP = wf.tool("fast_tool", {});
const stepP = wf.step("slow_step", async (sw) => {
  const r = await sw.tool("slow_tool", {});
  return { fromStep: r.tool };
});
const winner = await Promise.race([
  fastP.then(() => "fast"),
  stepP.then(() => "step"),
]);
const [fastRes, stepRes] = await Promise.all([fastP, stepP]);
await wf.sleep(100);
const after = await wf.tool("record_winner", { winner });
return { winner, fastRes, stepRes, after };
`
	rec, err := wf1.StartWorkflow(context.Background(), ag, workflow.StartOptions{
		Code: code,
		Wait: true,
	})
	if err != nil {
		t.Fatalf("StartWorkflow: %v", err)
	}
	if rec.Status != model.WorkflowStatusParked {
		t.Fatalf("expected parked workflow, got %s (err=%+v)", rec.Status, rec.Error)
	}
	if fastCalls.Load() != 1 || slowCalls.Load() != 1 || recordCalls.Load() != 0 {
		t.Fatalf("unexpected pre-park call counts fast=%d slow=%d record=%d", fastCalls.Load(), slowCalls.Load(), recordCalls.Load())
	}
	fastEnt, okFast := rec.StepCache["s0:tool:fast_tool"]
	stepEnt, okStep := rec.StepCache["s1:step:slow_step"]
	if !okFast || !okStep || fastEnt.DeliverySeq >= stepEnt.DeliverySeq {
		t.Fatalf("expected s0:tool:fast_tool seq < s1:step:slow_step seq; fast=%+v(%v) step=%+v(%v)", fastEnt, okFast, stepEnt, okStep)
	}
	stop1()

	st2, _, _, stop2 := makeWorkflowStack(t, dir, 30, nil)
	defer stop2()

	done := waitForWorkflow(t, st2, ag.ID, rec.WorkflowID, func(w *model.WorkflowRecord) bool {
		return w.Status == model.WorkflowStatusCompleted || w.Status == model.WorkflowStatusFailed
	})
	if done.Status != model.WorkflowStatusCompleted {
		t.Fatalf("expected completed after replay, got %s (err=%+v)", done.Status, done.Error)
	}
	if fastCalls.Load() != 1 || slowCalls.Load() != 1 || recordCalls.Load() != 1 {
		t.Fatalf("unexpected post-replay call counts fast=%d slow=%d record=%d", fastCalls.Load(), slowCalls.Load(), recordCalls.Load())
	}
	mu.Lock()
	gotRecorded := recordedWinner
	mu.Unlock()
	if gotRecorded != "fast" {
		t.Fatalf("replay flipped Promise.race winner! recordedWinner=%q, want \"fast\"", gotRecorded)
	}
	resMap := done.Result.(map[string]any)
	if resMap["winner"] != "fast" {
		t.Fatalf("unexpected result winner: %#v", resMap)
	}
	afterMap := resMap["after"].(map[string]any)
	if afterMap["chosen"] != "fast" {
		t.Fatalf("unexpected after tool result: %#v", afterMap)
	}
}

func TestCodemodeResumeRejectsPreludeMismatch(t *testing.T) {
	var toolCalls atomic.Int64
	toolSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := toolCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"n": n})
	}))
	defer toolSrv.Close()

	st, wfEng, ag := makeMemWorkflowEngine(t, 32, 5000, 30, toolSrv.URL)

	cases := []struct {
		name        string
		preludeHash string
		manual      bool
	}{
		{name: "v1_sobek_manual_resume", preludeHash: "v1-sobek", manual: true},
		{name: "empty_prelude_auto_wake", preludeHash: "", manual: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			beforeCalls := toolCalls.Load()
			rec, err := wfEng.StartWorkflow(context.Background(), ag, workflow.StartOptions{
				Code: `
await wf.tool("test_hook", { ok: true });
await wf.sleep(10000);
return "done";
`,
				Wait: true,
			})
			if err != nil || rec.Status != model.WorkflowStatusParked {
				t.Fatalf("expected parked workflow, got (%+v, %v)", rec, err)
			}
			if toolCalls.Load() != beforeCalls+1 {
				t.Fatalf("expected 1 tool call before park, got %d", toolCalls.Load()-beforeCalls)
			}

			_, err = st.UpdateWorkflowCAS(context.Background(), ag.ID, rec.WorkflowID, rec.AttemptEpoch, func(cur *model.WorkflowRecord) error {
				cur.PreludeHash = tc.preludeHash
				return nil
			})
			if err != nil {
				t.Fatalf("UpdateWorkflowCAS: %v", err)
			}

			resumed, err := wfEng.ResumeWorkflow(context.Background(), ag.ID, rec.WorkflowID, workflow.ResumeOptions{Manual: tc.manual})
			if err != nil {
				t.Fatalf("ResumeWorkflow: %v", err)
			}
			if resumed.Status != model.WorkflowStatusFailed || resumed.Error == nil {
				t.Fatalf("expected failed workflow on prelude mismatch, got %+v", resumed)
			}
			if resumed.Error.Code != "workflow_prelude_mismatch" {
				t.Fatalf("expected error code workflow_prelude_mismatch, got %q (msg=%q)", resumed.Error.Code, resumed.Error.Message)
			}
			if !strings.Contains(resumed.Error.Message, workflow.CurrentPreludeHash) {
				t.Fatalf("expected error message to mention %q, got %q", workflow.CurrentPreludeHash, resumed.Error.Message)
			}
			if toolCalls.Load() != beforeCalls+1 {
				t.Fatalf("tool executed on mismatched prelude resume! calls=%d", toolCalls.Load()-beforeCalls)
			}
			waits, _ := st.ListParkedWaits(context.Background(), ag.ID)
			for _, w := range waits {
				if w.WorkflowID == rec.WorkflowID {
					t.Fatalf("expected parked wait %s to be cleared on prelude mismatch, got %+v", w.ID, w)
				}
			}
		})
	}
}

func BenchmarkCodemodeTrivialRun(b *testing.B) {
	_, wfEng, ag := makeMemWorkflowEngine(b, 32, 5000, 2000, "")
	ctx := context.Background()

	// Warm up one-time WASM compilation before measuring per-execution instantiate+run.
	warm, err := wfEng.StartWorkflow(ctx, ag, workflow.StartOptions{
		Code: `return 1 + 2;`,
		Wait: true,
	})
	if err != nil || warm.Status != model.WorkflowStatusCompleted {
		b.Fatalf("warmup failed: rec=%+v err=%v", warm, err)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rec, err := wfEng.StartWorkflow(ctx, ag, workflow.StartOptions{
			Code: `return 1 + 2;`,
			Wait: true,
		})
		if err != nil || rec.Status != model.WorkflowStatusCompleted {
			b.Fatalf("run failed: rec=%+v err=%v", rec, err)
		}
	}
}

func TestWorkflowAttemptCleanup(t *testing.T) {
	_, e, ag := makeMemWorkflowEngine(t, 32, 5000, 60000, "")
	ctx := context.Background()
	rec, err := e.StartWorkflow(ctx, ag, workflow.StartOptions{Code: `return await wf.agent("no runner")`, Wait: true})
	if err != nil || rec.Error == nil || !strings.Contains(rec.Error.Message, "runner unavailable") {
		t.Fatal(rec, err)
	}
	before := runtime.NumGoroutine()
	rec, err = e.StartWorkflow(ctx, ag, workflow.StartOptions{Code: `for(let i=0;i<128;i++)wf.sleep(30000);return 1`, Wait: true})
	if err != nil || rec.Status != model.WorkflowStatusCompleted {
		t.Fatal(rec, err)
	}
	if runtime.NumGoroutine() > before+64 {
		t.Fatal("sleep workers survived attempt")
	}
	rec, err = e.StartWorkflow(ctx, ag, workflow.StartOptions{Code: `while(true){}`})
	if err != nil {
		t.Fatal(err)
	}
	rec, err = e.CancelWorkflow(ctx, ag.ID, rec.WorkflowID)
	if err != nil || rec.Status != model.WorkflowStatusStopped {
		t.Fatal(rec, err)
	}
	done := make(chan struct{})
	go func() { e.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("cancel left JS running")
	}
}

func TestWorkflowWallTimeoutIncludesInitialJSAndHostWait(t *testing.T) {
	_, e, ag := makeMemWorkflowEngine(t, 32, 10000, 60000, "")
	for _, code := range []string{`while(true){}`, `await wf.sleep(30000)`} {
		start := time.Now()
		rec, err := e.StartWorkflow(context.Background(), ag, workflow.StartOptions{Code: code, Wait: true, TimeoutSeconds: 1})
		if err != nil || rec.Error == nil || rec.Error.Code != "workflow_timeout" || rec.Error.Message != "Workflow timed out" || time.Since(start) > 5*time.Second {
			t.Fatal(rec, err, time.Since(start))
		}
	}
}
