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
