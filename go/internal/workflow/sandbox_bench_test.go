package workflow

import (
	"context"
	"testing"
	"time"
)

func BenchmarkQuickJSVMInstantiateAndRun(b *testing.B) {
	ctx := context.Background()

	// Warm up compiled module cache.
	warmVM, err := newQJSVM(ctx, DefaultCodemodeMaxMemoryMB, 5*time.Second)
	if err != nil {
		b.Fatal(err)
	}
	if _, err := warmVM.startWorkflow(ctx, `return 1 + 2;`, 1000, 1); err != nil {
		warmVM.Close()
		b.Fatal(err)
	}
	warmVM.Close()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		vm, err := newQJSVM(ctx, DefaultCodemodeMaxMemoryMB, 5*time.Second)
		if err != nil {
			b.Fatal(err)
		}
		turn, err := vm.startWorkflow(ctx, `return 1 + 2;`, 1000, 1)
		vm.Close()
		if err != nil {
			b.Fatal(err)
		}
		if turn.State != "fulfilled" {
			b.Fatalf("unexpected state: %+v", turn)
		}
	}
}

// Exclude replacement work from the timed interval. Use the end-to-end
// benchmark for sustained demand including misses and background refill.
func BenchmarkQuickJSPoolHitAndRun(b *testing.B) {
	ctx := context.Background()
	p := newVMPool(32, 1)
	defer (&Engine{pool: p}).Close()
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		waitReady(b, p)
		b.StartTimer()
		vm, err := p.take(ctx, 32, 5*time.Second)
		if err != nil {
			b.Fatal(err)
		}
		turn, err := vm.startWorkflow(ctx, `return 1 + 2;`, 1000, 1)
		vm.Close()
		if err != nil || turn.State != "fulfilled" {
			b.Fatal(turn, err)
		}
	}
	b.StopTimer()
}

func waitReady(t testing.TB, p *vmPool) {
	deadline := time.Now().Add(20 * time.Second)
	for len(p.ready) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("pool did not fill")
		}
		time.Sleep(time.Millisecond)
	}
}
