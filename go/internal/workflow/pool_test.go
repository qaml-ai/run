package workflow

import (
	"context"
	"errors"
	"runtime"
	"sync"
	"testing"
	"time"
)

func TestPoolIsolation(t *testing.T) {
	ctx := context.Background()
	p := newVMPool(32, 1)
	defer (&Engine{pool: p}).Close()
	take := func() *qjsVM {
		waitReady(t, p)
		vm, err := p.take(ctx, 32, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if vm.jsElapsed != 0 || vm.jsMemLim != 24<<20 {
			t.Fatal("incorrect initial limits")
		}
		if _, ok := vm.mem.Grow(513); ok {
			t.Fatal("linear memory exceeded cap")
		}
		return vm
	}
	first := take()
	defer first.Close()
	turn, err := first.startWorkflow(ctx, `globalThis.secret=123;Object.prototype.dirty=true;wf.sleep(100).then(()=>globalThis.late=true);return 1`, 1, 2)
	if err != nil || len(turn.Calls) == 0 {
		t.Fatal(turn, err)
	}
	// Leave a queued microtask and a marker in a newly grown page.
	if _, err := first.evalJS(ctx, `Promise.resolve().then(()=>globalThis.late=true)`, "pending.js", 0); err != nil {
		t.Fatal(err)
	}
	page, ok := first.mem.Grow(1)
	if !ok || !first.mem.WriteByte(page*wasmPageBytes, 99) {
		t.Fatal("marker")
	}
	first.Close()
	run := func(seed uint32) string {
		vm := take()
		defer vm.Close()
		// Read an actual fresh page, not an out-of-bounds sentinel.
		if pages, ok := vm.mem.Grow(0); ok && pages <= page {
			if _, ok := vm.mem.Grow(page + 1 - pages); !ok {
				t.Fatal("grow fresh page")
			}
		}
		if b, ok := vm.mem.ReadByte(page * wasmPageBytes); !ok || b != 0 {
			t.Fatal("linear memory leaked")
		}
		turn, err := vm.startWorkflow(ctx, `await Promise.resolve();if(globalThis.secret||({}).dirty||globalThis.late||typeof setTimeout!=="undefined"||Date.now()!==42) throw Error("leak"); return Math.random()`, 42, seed)
		if err != nil || turn.State != "fulfilled" || len(turn.Calls) != 0 {
			t.Fatal(turn, err)
		}
		return string(turn.Result)
	}
	if a := run(3); a != run(3) || a == run(4) {
		t.Fatal("seeding")
	}
	vm := take()
	defer vm.Close()
	result, err := vm.startWorkflow(ctx, `return new Uint8Array(26*1024*1024).length`, 1, 1)
	if err == nil && result.State != "rejected" {
		t.Fatal(result)
	}
}

func TestPoolInterrupt(t *testing.T) {
	p := newVMPool(32, 1)
	defer (&Engine{pool: p}).Close()
	for _, want := range []error{errJSTimeout, context.Canceled} {
		waitReady(t, p)
		ctx, cancel := context.WithCancel(context.Background())
		budget := 50 * time.Millisecond
		if want == context.Canceled {
			budget = 5 * time.Second
		}
		vm, err := p.take(ctx, 32, budget)
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		if want == context.Canceled {
			time.AfterFunc(50*time.Millisecond, cancel)
		}
		start := time.Now()
		_, err = vm.startWorkflow(ctx, `while(true){}`, 1, 1)
		cancel()
		vm.Close()
		if !errors.Is(err, want) || time.Since(start) > 2*time.Second {
			t.Fatal(err)
		}
	}
}

func TestPoolConcurrentShutdown(t *testing.T) {
	if newVMPool(32, 0) != nil {
		t.Fatal("zero should disable")
	}
	before := runtime.NumGoroutine()
	p := newVMPool(32, 2)
	e := &Engine{pool: p}
	waitReady(t, p)
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Go(func() {
			ctx := context.Background()
			mb := 32
			if i == 0 {
				mb = 8
			}
			vm, err := p.take(ctx, mb, time.Second)
			if err != nil {
				t.Error(err)
				return
			}
			defer vm.Close()
			if vm.jsMemLim != uint32(mb)*3<<18 {
				t.Error("wrong tier")
			}
			turn, err := vm.startWorkflow(ctx, `return 42`, 0, 1)
			if err != nil || string(turn.Result) != "42" {
				t.Error(turn, err)
			}
		})
	}
	wg.Go(e.Close)
	wg.Wait()
	e.Close()
	if len(p.ready) != 0 {
		t.Fatal("not drained")
	}
	for range 5 {
		engine := &Engine{pool: newVMPool(32, 2)}
		waitReady(t, engine.pool)
		engine.Close()
	}
	deadline := time.Now().Add(2 * time.Second)
	for runtime.NumGoroutine() > before && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > before {
		t.Fatalf("goroutines %d -> %d", before, n)
	}
}
