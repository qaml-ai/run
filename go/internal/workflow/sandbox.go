package workflow

/*
QuickJS-NG WASM Sandbox Architecture & License

This package executes untrusted workflow and codemode JavaScript inside an
isolated QuickJS-NG WebAssembly sandbox running on pure-Go wazero
(CGO_ENABLED=0, zero C toolchain required at build or runtime):

  - Engine: github.com/aperturerobotics/go-quickjs-wasi-reactor v0.15.1 (MIT),
    which embeds the upstream QuickJS-NG qjs-wasi-reactor.wasm build (MIT).
  - Runtime: github.com/tetratelabs/wazero v1.12.0 (Apache-2.0).

Why go-quickjs-wasi-reactor + wazero directly (instead of fastschema/qjs):
  - fastschema/qjs hardcodes WASI host directory mounting (WithDirMount),
    real walltime/nanotime/nanosleep, and qjs:os/qjs:std modules; lacks
    wazero WithMemoryLimitPages; and ignores its MaxExecutionTime field.
  - Running the official QuickJS-NG WASI reactor directly on wazero lets us:
      1. Compile the WASM module once per memory-limit tier (with a shared
         in-memory wazero.CompilationCache) and instantiate a fresh isolated WASM
         module + QuickJS runtime per workflow execution attempt (zero shared
         state across runs or tenants).
      2. Enforce hard per-execution memory caps at BOTH the WASM linear memory
         layer (wazero RuntimeConfig.WithMemoryLimitPages, default 32 MiB =
         512 pages, configurable via CAMELRUN_CODEMODE_MAX_MEMORY_MB) and the
         QuickJS allocator/stack layer (JS_SetMemoryLimit + JS_SetMaxStackSize).
         Note: JS_SetMaxStackSize is called on every runtime; in upstream
         QuickJS-NG __wasi__ builds, update_stack_limit sets stack_limit = 0,
         so runaway JS recursion is bounded cleanly by WithMemoryLimitPages
         and CAMELRUN_CODEMODE_TIMEOUT_MS.
      3. Enforce hard JS CPU execution timeouts + context cancellation via
         wazero RuntimeConfig.WithCloseOnContextDone(true) and a per-attempt
         pure-JS CPU budget (CAMELRUN_CODEMODE_TIMEOUT_MS, default 30000 ms).
         Time spent parked or waiting on Go host calls (LLM runs, tools, bash,
         sleeps) does NOT consume the JS CPU budget.
      4. Withhold all WASI filesystem, network, environment variables, CLI args,
         real clocks, and host PRNG from the sandbox. Only the deterministic
         wf.* orchestration bridge and bounded console capture are exposed.
*/

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	quickjswasi "github.com/aperturerobotics/go-quickjs-wasi-reactor"
	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
	"github.com/tetratelabs/wazero/sys"
)

const (
	// DefaultCodemodeMaxMemoryMB is the default WASM linear memory cap per codemode execution.
	DefaultCodemodeMaxMemoryMB = 32
	// DefaultCodemodeTimeoutMs is the default pure-JS CPU execution budget per attempt.
	DefaultCodemodeTimeoutMs = 30_000

	wasmPageBytes          = 65536
	defaultQuickJSMaxStack = 48 * 1024 // qjs-wasi.wasm has ~67 KiB C stack below __stack_pointer

	jsTagException        int32  = 6
	jsValUndefined        uint64 = uint64(3) << 32
	jsEvalTypeGlobal      uint64 = 0
	jsEvalFlagCompileOnly uint64 = 1 << 5
)

var errJSTimeout = errors.New("codemode JS execution timed out")

type compiledWasmHost struct {
	rt       wazero.Runtime
	compiled wazero.CompiledModule
}

var (
	sharedWasmCacheOnce sync.Once
	sharedWasmCache     wazero.CompilationCache

	hostPoolMu sync.Mutex
	hostPool   = make(map[uint32]*hostEntry)
)

func getWasmCache() wazero.CompilationCache {
	sharedWasmCacheOnce.Do(func() {
		sharedWasmCache = wazero.NewCompilationCache()
	})
	return sharedWasmCache
}

type hostEntry struct {
	ready chan struct{}
	host  *compiledWasmHost
	err   error
}

func getCompiledHost(ctx context.Context, maxMemoryMB int) (*compiledWasmHost, error) {
	if maxMemoryMB <= 0 {
		maxMemoryMB = DefaultCodemodeMaxMemoryMB
	}
	pages := uint32(maxMemoryMB) * 16 // 1 MiB = 16 * 64 KiB WASM pages
	if pages == 0 || pages > 65536 {
		pages = 65536
	}

	hostPoolMu.Lock()
	entry := hostPool[pages]
	if entry == nil {
		entry = &hostEntry{ready: make(chan struct{})}
		hostPool[pages] = entry
		// Compilation is shared. A cancelled caller can leave immediately.
		go func() {
			entry.host, entry.err = compileHost(pages)
			if entry.err != nil {
				hostPoolMu.Lock()
				delete(hostPool, pages)
				hostPoolMu.Unlock()
			}
			close(entry.ready)
		}()
	}
	hostPoolMu.Unlock()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-entry.ready:
		return entry.host, entry.err
	}
}

func compileHost(pages uint32) (*compiledWasmHost, error) {
	bg := context.Background()
	rcfg := wazero.NewRuntimeConfig().
		WithCompilationCache(getWasmCache()).
		WithMemoryLimitPages(pages).
		WithCloseOnContextDone(true).
		WithDebugInfoEnabled(false)

	rt := wazero.NewRuntimeWithConfig(bg, rcfg)
	if _, err := wasi_snapshot_preview1.Instantiate(bg, rt); err != nil {
		_ = rt.Close(bg)
		return nil, fmt.Errorf("wasi instantiate: %w", err)
	}
	compiled, err := rt.CompileModule(bg, quickjswasi.QuickJSWASM)
	if err != nil {
		_ = rt.Close(bg)
		return nil, fmt.Errorf("compile quickjs wasm: %w", err)
	}

	return &compiledWasmHost{rt: rt, compiled: compiled}, nil
}

type qjsHostCall struct {
	ID      int64          `json:"id"`
	Kind    string         `json:"kind"`
	Payload map[string]any `json:"payload"`
}

type qjsTurnResult struct {
	Calls     []qjsHostCall   `json:"calls"`
	Logs      []string        `json:"logs"`
	State     string          `json:"state"` // "pending" | "fulfilled" | "rejected"
	HasResult bool            `json:"hasResult"`
	Result    json.RawMessage `json:"result"`
	Error     string          `json:"error"`
}

// qjsVM owns one isolated QuickJS-NG WASM instance for a single workflow attempt.
type qjsVM struct {
	mod api.Module
	mem api.Memory

	fnMalloc       api.Function
	fnFree         api.Function
	fnNewRuntime   api.Function
	fnNewContext   api.Function
	fnSetMemLimit  api.Function
	fnSetMaxStack  api.Function
	fnUpdateStack  api.Function
	fnEval         api.Function
	fnCall         api.Function
	fnGetPropStr   api.Function
	fnNewStringLen api.Function
	fnToCString    api.Function
	fnFreeCString  api.Function
	fnFreeValue    api.Function
	fnGetException api.Function
	fnExecJob      api.Function

	rtPtr      uint64
	ctxPtr     uint64
	scratchPtr uint32
	jsMemLim   uint32

	factory   uint64
	bridgeVal uint64
	fnStart   uint64
	fnDeliver uint64
	fnDrain   uint64

	jsBudget  time.Duration
	jsElapsed time.Duration
	closed    bool
}

func newQJSVM(ctx context.Context, maxMemoryMB int, jsBudget time.Duration) (*qjsVM, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if maxMemoryMB <= 0 {
		maxMemoryMB = DefaultCodemodeMaxMemoryMB
	}
	if jsBudget <= 0 {
		jsBudget = time.Duration(DefaultCodemodeTimeoutMs) * time.Millisecond
	}

	host, err := getCompiledHost(ctx, maxMemoryMB)
	if err != nil {
		return nil, err
	}

	// Anonymous module config with zero WASI filesystem, env, args, clocks, or rand.
	mcfg := wazero.NewModuleConfig().
		WithName("").
		WithStartFunctions("_initialize")

	mod, err := host.rt.InstantiateModule(ctx, host.compiled, mcfg)
	if err != nil {
		return nil, err
	}

	vm := &qjsVM{
		mod:      mod,
		mem:      mod.Memory(),
		jsBudget: jsBudget,
	}
	cleanupOnErr := true
	defer func() {
		if cleanupOnErr {
			vm.Close()
		}
	}()

	if vm.mem == nil {
		return nil, errors.New("quickjs wasm module has no linear memory")
	}

	reqFn := func(name string) (api.Function, error) {
		fn := mod.ExportedFunction(name)
		if fn == nil {
			return nil, fmt.Errorf("quickjs wasm missing export %q", name)
		}
		return fn, nil
	}
	if vm.fnMalloc, err = reqFn(quickjswasi.ExportMalloc); err != nil {
		return nil, err
	}
	if vm.fnFree, err = reqFn(quickjswasi.ExportFree); err != nil {
		return nil, err
	}
	if vm.fnNewRuntime, err = reqFn(quickjswasi.ExportJSNewRuntime); err != nil {
		return nil, err
	}
	if vm.fnNewContext, err = reqFn(quickjswasi.ExportJSNewContext); err != nil {
		return nil, err
	}
	if vm.fnSetMemLimit, err = reqFn(quickjswasi.ExportJSSetMemoryLimit); err != nil {
		return nil, err
	}
	if vm.fnSetMaxStack, err = reqFn(quickjswasi.ExportJSSetMaxStackSize); err != nil {
		return nil, err
	}
	if vm.fnUpdateStack, err = reqFn("JS_UpdateStackTop"); err != nil {
		return nil, err
	}
	if vm.fnEval, err = reqFn(quickjswasi.ExportJSEval); err != nil {
		return nil, err
	}
	if vm.fnCall, err = reqFn(quickjswasi.ExportJSCall); err != nil {
		return nil, err
	}
	if vm.fnGetPropStr, err = reqFn(quickjswasi.ExportJSGetPropertyStr); err != nil {
		return nil, err
	}
	if vm.fnNewStringLen, err = reqFn(quickjswasi.ExportJSNewStringLen); err != nil {
		return nil, err
	}
	if vm.fnToCString, err = reqFn(quickjswasi.ExportJSToCStringLen2); err != nil {
		return nil, err
	}
	if vm.fnFreeCString, err = reqFn(quickjswasi.ExportJSFreeCString); err != nil {
		return nil, err
	}
	if vm.fnFreeValue, err = reqFn(quickjswasi.ExportJSFreeValue); err != nil {
		return nil, err
	}
	if vm.fnGetException, err = reqFn(quickjswasi.ExportJSGetException); err != nil {
		return nil, err
	}
	if vm.fnExecJob, err = reqFn(quickjswasi.ExportJSExecutePendingJob); err != nil {
		return nil, err
	}

	res, err := vm.fnNewRuntime.Call(ctx)
	if err != nil {
		return nil, vm.mapErr(ctx, err)
	}
	vm.rtPtr = uint64(uint32(res[0]))
	if vm.rtPtr == 0 {
		return nil, errors.New("JS_NewRuntime returned NULL")
	}

	// Cap QuickJS heap at 75% of the WASM linear memory cap so OOM surfaces cleanly
	// as a JS InternalError with room left in WASM memory for libc and error formatting.
	limBytes := uint64(maxMemoryMB) * 1024 * 1024 * 3 / 4
	if limBytes < 2*1024*1024 {
		limBytes = 2 * 1024 * 1024
	}
	if limBytes > 0x7fffffff {
		limBytes = 0x7fffffff
	}
	vm.jsMemLim = uint32(limBytes)

	if _, err := vm.fnSetMemLimit.Call(ctx, vm.rtPtr, uint64(vm.jsMemLim)); err != nil {
		return nil, vm.mapErr(ctx, err)
	}
	if _, err := vm.fnSetMaxStack.Call(ctx, vm.rtPtr, uint64(defaultQuickJSMaxStack)); err != nil {
		return nil, vm.mapErr(ctx, err)
	}
	if _, err := vm.fnUpdateStack.Call(ctx, vm.rtPtr); err != nil {
		return nil, vm.mapErr(ctx, err)
	}

	res, err = vm.fnNewContext.Call(ctx, vm.rtPtr)
	if err != nil {
		return nil, vm.mapErr(ctx, err)
	}
	vm.ctxPtr = uint64(uint32(res[0]))
	if vm.ctxPtr == 0 {
		return nil, errors.New("JS_NewContext returned NULL")
	}

	// Reserve 16 bytes: [0..7] for JS_Call single-arg argv, [8..15] for pctx / len out-pointers.
	res, err = vm.fnMalloc.Call(ctx, 16)
	if err != nil {
		return nil, vm.mapErr(ctx, err)
	}
	vm.scratchPtr = uint32(res[0])
	if vm.scratchPtr == 0 {
		return nil, errors.New("quickjs wasm scratch allocation failed")
	}

	cleanupOnErr = false
	return vm, nil
}

func (vm *qjsVM) loadFactory(ctx context.Context) error {
	var err error
	// Evaluate only the factory expression. Date and random are initialized
	// inside the factory after checkout, with this attempt's journaled inputs.
	vm.factory, err = vm.evalJS(ctx, workflowHarnessJS, "harness.js", jsEvalTypeGlobal)
	return err
}

func (v *qjsVM) Close() {
	if v == nil || v.closed {
		return
	}
	v.closed = true
	if v.mod != nil {
		_ = v.mod.Close(context.Background())
		v.mod = nil
	}
}

func isJSException(val uint64) bool {
	return int32(val>>32) == jsTagException
}

func (v *qjsVM) mapErr(parentCtx context.Context, err error) error {
	if err == nil {
		return nil
	}
	var exitErr *sys.ExitError
	if errors.As(err, &exitErr) {
		switch exitErr.ExitCode() {
		case sys.ExitCodeDeadlineExceeded:
			if parentCtx.Err() != nil {
				return parentCtx.Err()
			}
			return errJSTimeout
		case sys.ExitCodeContextCanceled:
			if parentCtx.Err() != nil {
				return parentCtx.Err()
			}
			return context.Canceled
		}
	}
	if parentCtx.Err() != nil {
		return parentCtx.Err()
	}
	return err
}

// runTimed executes fn within the remaining pure-JS CPU budget without charging host waits.
func (v *qjsVM) runTimed(parentCtx context.Context, fn func(callCtx context.Context) error) error {
	if err := parentCtx.Err(); err != nil {
		return err
	}
	rem := v.jsBudget - v.jsElapsed
	if rem <= 0 {
		return errJSTimeout
	}
	callCtx, cancel := context.WithTimeout(parentCtx, rem)
	defer cancel()

	start := time.Now()
	err := fn(callCtx)
	v.jsElapsed += time.Since(start)
	if err == nil {
		return nil
	}
	if errors.Is(callCtx.Err(), context.DeadlineExceeded) && parentCtx.Err() == nil {
		return errJSTimeout
	}
	return v.mapErr(parentCtx, err)
}

func (v *qjsVM) allocCString(ctx context.Context, s string) (uint32, error) {
	need := uint64(len(s)) + 1
	res, err := v.fnMalloc.Call(ctx, need)
	if err != nil {
		return 0, err
	}
	ptr := uint32(res[0])
	if ptr == 0 {
		return 0, errors.New("out of memory allocating WASM string")
	}
	if len(s) > 0 {
		if !v.mem.WriteString(ptr, s) {
			_, _ = v.fnFree.Call(ctx, uint64(ptr))
			return 0, errors.New("WASM memory write out of bounds")
		}
	}
	if !v.mem.WriteByte(ptr+uint32(len(s)), 0) {
		_, _ = v.fnFree.Call(ctx, uint64(ptr))
		return 0, errors.New("WASM memory write out of bounds")
	}
	return ptr, nil
}

func (v *qjsVM) freePtr(ctx context.Context, ptr uint32) {
	if ptr != 0 {
		_, _ = v.fnFree.Call(ctx, uint64(ptr))
	}
}

func (v *qjsVM) freeJSValue(ctx context.Context, val uint64) {
	if val != 0 && val != jsValUndefined {
		_, _ = v.fnFreeValue.Call(ctx, v.ctxPtr, val)
	}
}

func (v *qjsVM) newJSString(ctx context.Context, s string) (uint64, error) {
	ptr, err := v.allocCString(ctx, s)
	if err != nil {
		return 0, err
	}
	defer v.freePtr(ctx, ptr)

	res, err := v.fnNewStringLen.Call(ctx, v.ctxPtr, uint64(ptr), uint64(len(s)))
	if err != nil {
		return 0, err
	}
	val := res[0]
	if isJSException(val) {
		return 0, v.extractException(ctx)
	}
	return val, nil
}

func (v *qjsVM) jsValueToString(ctx context.Context, val uint64) (string, error) {
	lenOutPtr := uint64(v.scratchPtr + 8)
	res, err := v.fnToCString.Call(ctx, v.ctxPtr, lenOutPtr, val, 0)
	if err != nil {
		return "", err
	}
	cstrPtr := uint32(res[0])
	if cstrPtr == 0 {
		return "", nil
	}
	defer func() {
		_, _ = v.fnFreeCString.Call(ctx, v.ctxPtr, uint64(cstrPtr))
	}()

	lenBytes, ok := v.mem.Read(v.scratchPtr+8, 4)
	if !ok {
		return "", errors.New("WASM memory read out of bounds")
	}
	n := binary.LittleEndian.Uint32(lenBytes)
	if n == 0 {
		return "", nil
	}
	raw, ok := v.mem.Read(cstrPtr, n)
	if !ok {
		return "", errors.New("WASM string read out of bounds")
	}
	return string(raw), nil
}

func (v *qjsVM) extractException(ctx context.Context) error {
	res, err := v.fnGetException.Call(ctx, v.ctxPtr)
	if err != nil {
		return err
	}
	excVal := res[0]
	if excVal == 0 || excVal == jsValUndefined {
		return errors.New("JavaScript exception")
	}
	defer v.freeJSValue(ctx, excVal)

	// Give QuickJS a small formatting headroom in case the VM just hit jsMemLim.
	if v.jsMemLim > 0 {
		_, _ = v.fnSetMemLimit.Call(ctx, v.rtPtr, uint64(v.jsMemLim)+512*1024)
		defer func() {
			_, _ = v.fnSetMemLimit.Call(ctx, v.rtPtr, uint64(v.jsMemLim))
		}()
	}

	msg, err := v.jsValueToString(ctx, excVal)
	if err != nil {
		return err
	}
	msg = strings.TrimSpace(msg)
	if msg == "" {
		return errors.New("out of memory")
	}
	return errors.New(msg)
}

func (v *qjsVM) evalJS(ctx context.Context, code, filename string, flags uint64) (uint64, error) {
	codePtr, err := v.allocCString(ctx, code)
	if err != nil {
		return 0, err
	}
	defer v.freePtr(ctx, codePtr)

	filePtr, err := v.allocCString(ctx, filename)
	if err != nil {
		return 0, err
	}
	defer v.freePtr(ctx, filePtr)

	res, err := v.fnEval.Call(ctx, v.ctxPtr, uint64(codePtr), uint64(len(code)), uint64(filePtr), flags)
	if err != nil {
		return 0, err
	}
	val := res[0]
	if isJSException(val) {
		return 0, v.extractException(ctx)
	}
	return val, nil
}

func (v *qjsVM) getPropertyStr(ctx context.Context, obj uint64, prop string) (uint64, error) {
	propPtr, err := v.allocCString(ctx, prop)
	if err != nil {
		return 0, err
	}
	defer v.freePtr(ctx, propPtr)

	res, err := v.fnGetPropStr.Call(ctx, v.ctxPtr, obj, uint64(propPtr))
	if err != nil {
		return 0, err
	}
	val := res[0]
	if isJSException(val) {
		return 0, v.extractException(ctx)
	}
	return val, nil
}

func (v *qjsVM) callJS(ctx context.Context, fnVal, thisVal uint64, arg0 ...uint64) (uint64, error) {
	argc := uint64(0)
	argvPtr := uint64(0)
	if len(arg0) > 0 {
		argc = 1
		var buf [8]byte
		binary.LittleEndian.PutUint64(buf[:], arg0[0])
		if !v.mem.Write(v.scratchPtr, buf[:]) {
			return 0, errors.New("WASM argv write out of bounds")
		}
		argvPtr = uint64(v.scratchPtr)
	}
	res, err := v.fnCall.Call(ctx, v.ctxPtr, fnVal, thisVal, argc, argvPtr)
	if err != nil {
		return 0, err
	}
	val := res[0]
	if isJSException(val) {
		return 0, v.extractException(ctx)
	}
	return val, nil
}

func (v *qjsVM) pumpJobs(ctx context.Context) error {
	pctxOut := uint64(v.scratchPtr + 8)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		res, err := v.fnExecJob.Call(ctx, v.rtPtr, pctxOut)
		if err != nil {
			return err
		}
		rc := int32(res[0])
		if rc == 0 {
			return nil
		}
		if rc < 0 {
			return v.extractException(ctx)
		}
	}
}

func (v *qjsVM) drainTurn(ctx context.Context) (qjsTurnResult, error) {
	rawVal, err := v.callJS(ctx, v.fnDrain, v.bridgeVal)
	if err != nil {
		return qjsTurnResult{}, err
	}
	defer v.freeJSValue(ctx, rawVal)

	rawJSON, err := v.jsValueToString(ctx, rawVal)
	if err != nil {
		return qjsTurnResult{}, err
	}
	var out qjsTurnResult
	if err := json.Unmarshal([]byte(rawJSON), &out); err != nil {
		return qjsTurnResult{}, fmt.Errorf("decode quickjs turn result: %w", err)
	}
	return out, nil
}

func (v *qjsVM) startWorkflow(parentCtx context.Context, code string, virtualNowMs int64, seed uint32) (qjsTurnResult, error) {
	var out qjsTurnResult
	if v.factory == 0 {
		if err := v.loadFactory(parentCtx); err != nil {
			return out, err
		}
	}
	err := v.runTimed(parentCtx, func(callCtx context.Context) error {
		defer v.freeJSValue(callCtx, v.factory)

		initBytes, err := json.Marshal(struct {
			Now   int64             `json:"now"`
			Seed  uint32            `json:"seed"`
			Hints map[string]string `json:"hints"`
		}{
			Now:   virtualNowMs,
			Seed:  seed,
			Hints: wfHintMethods,
		})
		if err != nil {
			return err
		}
		initStr, err := v.newJSString(callCtx, string(initBytes))
		if err != nil {
			return err
		}
		defer v.freeJSValue(callCtx, initStr)

		v.bridgeVal, err = v.callJS(callCtx, v.factory, jsValUndefined, initStr)
		if err != nil {
			return err
		}
		if v.fnStart, err = v.getPropertyStr(callCtx, v.bridgeVal, "start"); err != nil {
			return err
		}
		if v.fnDeliver, err = v.getPropertyStr(callCtx, v.bridgeVal, "deliver"); err != nil {
			return err
		}
		if v.fnDrain, err = v.getPropertyStr(callCtx, v.bridgeVal, "drain"); err != nil {
			return err
		}

		userSource := "(async function(wf, camelrun) {\n" + code + "\n})"
		userFn, err := v.evalJS(callCtx, userSource, "workflow.js", jsEvalTypeGlobal)
		if err != nil {
			return err
		}
		defer v.freeJSValue(callCtx, userFn)

		startRes, err := v.callJS(callCtx, v.fnStart, v.bridgeVal, userFn)
		if err != nil {
			return err
		}
		v.freeJSValue(callCtx, startRes)

		if err := v.pumpJobs(callCtx); err != nil {
			return err
		}
		out, err = v.drainTurn(callCtx)
		return err
	})
	return out, err
}

func (v *qjsVM) deliver(parentCtx context.Context, nowMs int64, callID int64, ok bool, outcomeJSON []byte, errMsg string) (qjsTurnResult, error) {
	hasVal := ok && len(outcomeJSON) > 0
	rawVal := json.RawMessage("null")
	if hasVal {
		if json.Valid(outcomeJSON) {
			rawVal = outcomeJSON
		} else {
			b, _ := json.Marshal(string(outcomeJSON))
			rawVal = b
		}
	}

	msgBytes, err := json.Marshal(struct {
		Now    int64           `json:"now"`
		ID     int64           `json:"id"`
		OK     bool            `json:"ok"`
		HasVal bool            `json:"hasVal"`
		Val    json.RawMessage `json:"val"`
		Err    string          `json:"err,omitempty"`
	}{
		Now:    nowMs,
		ID:     callID,
		OK:     ok,
		HasVal: hasVal,
		Val:    rawVal,
		Err:    errMsg,
	})
	if err != nil {
		return qjsTurnResult{}, err
	}

	var out qjsTurnResult
	err = v.runTimed(parentCtx, func(callCtx context.Context) error {
		msgStr, err := v.newJSString(callCtx, string(msgBytes))
		if err != nil {
			return err
		}
		defer v.freeJSValue(callCtx, msgStr)

		delivRes, err := v.callJS(callCtx, v.fnDeliver, v.bridgeVal, msgStr)
		if err != nil {
			return err
		}
		v.freeJSValue(callCtx, delivRes)

		if err := v.pumpJobs(callCtx); err != nil {
			return err
		}
		out, err = v.drainTurn(callCtx)
		return err
	})
	return out, err
}

func validateWorkflowSyntax(wrappedCode string) error {
	return (&Engine{}).validateWorkflowSyntaxCtx(context.Background(), wrappedCode)
}

func (e *Engine) validateWorkflowSyntaxCtx(ctx context.Context, wrappedCode string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	// A cold syntax check needs no harness. Prefer to leave the last
	// warm factory for execution, where it saves more work.
	p := e.pool
	if p != nil && len(p.ready) < 2 {
		p = nil
	}
	vm, err := p.take(ctx, e.codemodeMaxMemoryMB(), 2*time.Second)
	if err != nil {
		return err
	}
	defer vm.Close()

	return vm.runTimed(ctx, func(callCtx context.Context) error {
		val, err := vm.evalJS(callCtx, wrappedCode, "workflow.js", jsEvalTypeGlobal|jsEvalFlagCompileOnly)
		if err != nil {
			return err
		}
		vm.freeJSValue(callCtx, val)
		return nil
	})
}

// workflowHarnessJS evaluates to a factory function taking initJSON and returning
// the private host bridge ({ start, deliver, drain }), without exposing bridge
// primitives on globalThis.
const workflowHarnessJS = `(function(initJSON) {
  "use strict";
  const __JSONParse = JSON.parse;
  const __JSONStringify = JSON.stringify;
  const __Promise = Promise;
  const __Map = Map;
  const __Error = Error;
  const __TypeError = TypeError;
  const __Object = Object;
  const __Array = Array;
  const __Proxy = Proxy;
  const __Reflect = Reflect;
  const __OrigDate = Date;
  const __MathImul = Math.imul;
  const __String = String;
  const __Number = Number;
  const __Boolean = Boolean;

  const __init = __JSONParse(initJSON);
  let __nowMs = __Number(__init.now) || 0;
  const __hints = __init.hints || {};

  // Deterministic virtual clock (no host wall-clock leakage).
  const __Date = function(...args) {
    if (new.target) {
      if (args.length === 0) return new __OrigDate(__nowMs);
      return new __OrigDate(...args);
    }
    if (args.length === 0) return new __OrigDate(__nowMs).toString();
    return __OrigDate(...args);
  };
  __Date.prototype = __OrigDate.prototype;
  __Date.now = () => __nowMs;
  __Date.UTC = __OrigDate.UTC;
  __Date.parse = __OrigDate.parse;
  globalThis.Date = __Date;

  // Deterministic mulberry32 PRNG seeded per workflow creation.
  Math.random = (function(a) {
    return function() {
      a = (a + 0x6D2B79F5) | 0;
      let t = __MathImul(a ^ (a >>> 15), 1 | a);
      t = (t + __MathImul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })(__init.seed >>> 0);

  const __logs = [];
  const __formatLogArg = (a) => {
    if (a !== null && typeof a === "object") {
      try {
        return __JSONStringify(a);
      } catch (_) {
        return __String(a);
      }
    }
    return __String(a);
  };
  const __pushLog = (args) => {
    if (__logs.length >= 500) return;
    let line = args.map(__formatLogArg).join(" ");
    if (line.length > 4096) line = line.slice(0, 4096);
    __logs.push(line);
  };
  globalThis.console = {
    log: (...args) => __pushLog(args),
    warn: (...args) => __pushLog(args),
    error: (...args) => __pushLog(args),
    info: (...args) => __pushLog(args),
  };

  const __pending = new __Map();
  let __nextCallId = 1;
  let __outbox = [];
  let __outerState = "pending";
  let __outerHasResult = false;
  let __outerResult = null;
  let __outerError = "";

  const __wfHostCall = (kind, payload) => {
    let snap;
    try {
      const raw = __JSONStringify(payload);
      snap = raw === undefined ? {} : __JSONParse(raw);
    } catch (e) {
      return __Promise.reject(e);
    }
    const id = __nextCallId++;
    return new __Promise((resolve, reject) => {
      __pending.set(id, { resolve, reject });
      __outbox.push({ id, kind, payload: snap });
    });
  };

  const __scopeSeq = __Object.create(null);
  const __nextStepKey = (boundScope, op, explicitKey) => {
    if (explicitKey) return __String(explicitKey);
    const k = boundScope || "__root";
    const idx = __scopeSeq[k] || 0;
    __scopeSeq[k] = idx + 1;
    return (boundScope ? boundScope + "/s" : "s") + idx + ":" + op;
  };
  const __splitStepKey = (opts) => {
    if (!opts || typeof opts !== "object" || !("stepKey" in opts)) return [undefined, opts || {}];
    const copy = __Object.assign({}, opts);
    const sk = copy.stepKey;
    delete copy.stepKey;
    return [sk, copy];
  };

  const __makeWfRaw = (boundScope) => ({
    sleep: (ms = 0, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:sleep", { stepKey: __nextStepKey(boundScope, "sleep", sk), ms: __Number(ms) || 0, opts: rest });
    },
    tool: (name, args = {}, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:tool", { stepKey: __nextStepKey(boundScope, "tool:" + __String(name), sk), name: __String(name), args: args || {}, opts: rest });
    },
    bash: (command, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:bash", { stepKey: __nextStepKey(boundScope, "bash", sk), command: __String(command), opts: rest });
    },
    commit: (message = "checkpoint", opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:commit", { stepKey: __nextStepKey(boundScope, "commit", sk), message: __String(message), opts: rest });
    },
    agent: (prompt, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:agent", { stepKey: __nextStepKey(boundScope, "agent", sk), prompt: __String(prompt), opts: rest });
    },
    run: (target, prompt, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:run", { stepKey: __nextStepKey(boundScope, "run", sk), target, prompt: __String(prompt), opts: rest });
    },
    askHuman: (prompt, opts = {}) => {
      const [sk, rest] = __splitStepKey(opts);
      return __wfHostCall("wf:human", { stepKey: __nextStepKey(boundScope, "human", sk), prompt: __String(prompt), opts: rest });
    },
    step: async (name, fn) => {
      const stepKey = __nextStepKey(boundScope, "step:" + __String(name));
      const hit = await __wfHostCall("wf:stepCheck", { stepKey });
      if (hit && hit.found) return hit.value;
      const val = await fn(__makeWf(stepKey));
      await __wfHostCall("wf:stepSave", { stepKey, value: val });
      return val;
    },
    phase: async (nameOrId, fn) => {
      const phaseScope = __nextStepKey(boundScope, "phase:" + __String(nameOrId));
      const pid = await __wfHostCall("wf:phaseBegin", { name: __String(nameOrId) });
      try {
        return await fn(__makeWf(phaseScope));
      } finally {
        await __wfHostCall("wf:phaseEnd", { pid });
      }
    },
    map: async (items, fn, opts = {}) => {
      if (!__Array.isArray(items)) throw new __Error("wf.map expects an array");
      const mapScope = __nextStepKey(boundScope, "map");
      const conc = (opts && opts.concurrency > 0) ? Math.min(__Number(opts.concurrency), 64) : 10;
      const settle = __Boolean(opts && opts.settle === true);
      const results = new __Array(items.length);
      let next = 0;
      const worker = async () => {
        while (true) {
          const i = next++;
          if (i >= items.length) return;
          const itemWf = __makeWf(mapScope + ".i" + i);
          try {
            const v = await fn(items[i], i, itemWf);
            results[i] = settle ? { ok: true, value: v } : v;
          } catch (err) {
            if (settle) {
              results[i] = { ok: false, error: { message: err instanceof __Error ? err.message : __String(err) } };
            } else {
              throw err;
            }
          }
        }
      };
      const nWorkers = Math.min(conc, Math.max(1, items.length));
      await __Promise.all(__Array.from({ length: nWorkers }, () => worker()));
      return results;
    },
    parallel: async (tasks, opts = {}) => {
      if (!__Array.isArray(tasks)) throw new __Error("wf.parallel expects an array");
      const pScope = __nextStepKey(boundScope, "parallel");
      const settle = __Boolean(opts && opts.settle === true);
      return __Promise.all(tasks.map(async (item, i) => {
        const branchWf = __makeWf(pScope + ".b" + i);
        try {
          let v;
          if (typeof item === "function") v = await item(i, branchWf);
          else if (typeof item === "string") v = await branchWf.agent(item);
          else if (item && typeof item === "object" && "prompt" in item) v = await branchWf.agent(item.prompt, item);
          else v = item;
          return settle ? { ok: true, value: v } : v;
        } catch (err) {
          if (settle) {
            return { ok: false, error: { message: err instanceof __Error ? err.message : __String(err) } };
          }
          throw err;
        }
      }));
    },
  });

  const __makeWf = (boundScope) => new __Proxy(__makeWfRaw(boundScope), {
    get(target, prop, receiver) {
      if (typeof prop !== "string" || prop in target || prop === "then" || prop === "toJSON" || prop in __Object.prototype) {
        return __Reflect.get(target, prop, receiver);
      }
      const hint = __hints[prop];
      throw new __TypeError("wf." + prop + " is not a workflow method" + (hint ? ": " + hint : ""));
    }
  });

  const wf = __makeWf("");

  const __errMsg = (err) => {
    if (err && typeof err === "object" && err.message !== undefined) {
      return __String(err.message);
    }
    return __String(err);
  };

  return {
    start(userFn) {
      try {
        const p = __Promise.resolve(userFn(wf, wf));
        p.then(
          (val) => {
            if (val === undefined) {
              __outerState = "fulfilled";
              __outerHasResult = false;
              __outerResult = null;
              return;
            }
            try {
              const encoded = __JSONStringify(val);
              if (encoded === undefined) {
                __outerState = "fulfilled";
                __outerHasResult = false;
                __outerResult = null;
              } else {
                __outerState = "fulfilled";
                __outerHasResult = true;
                __outerResult = __JSONParse(encoded);
              }
            } catch (e) {
              __outerState = "rejected";
              __outerError = "workflow result is not JSON-serializable: " + __errMsg(e);
            }
          },
          (err) => {
            __outerState = "rejected";
            __outerError = __errMsg(err);
          }
        );
      } catch (e) {
        __outerState = "rejected";
        __outerError = __errMsg(e);
      }
    },
    deliver(msgJSON) {
      const msg = __JSONParse(msgJSON);
      if (typeof msg.now === "number" && msg.now > __nowMs) {
        __nowMs = msg.now;
      }
      const entry = __pending.get(msg.id);
      if (!entry) return;
      __pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.hasVal ? msg.val : undefined);
      } else {
        entry.reject(new __Error(msg.err || "Step failed"));
      }
    },
    drain() {
      const res = {
        calls: __outbox,
        logs: __logs.splice(0, __logs.length),
        state: __outerState,
        hasResult: __outerHasResult,
        result: __outerResult,
        error: __outerError,
      };
      __outbox = [];
      return __JSONStringify(res);
    },
  };
})`
