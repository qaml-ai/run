package main

import (
	"runtime/debug"
	"testing"

	"github.com/qaml-ai/run/go/internal/config"
)

func TestApplyMemoryLimit(t *testing.T) {
	prev := debug.SetMemoryLimit(-1)
	defer debug.SetMemoryLimit(prev)

	if applied, _ := applyMemoryLimit(config.Config{}); applied {
		t.Fatal("expected unset MemoryLimitBytes not to override runtime limit")
	}

	const targetLimit = int64(256 << 20)
	applied, gotPrev := applyMemoryLimit(config.Config{MemoryLimitBytes: targetLimit})
	if !applied || gotPrev != prev {
		t.Fatalf("applyMemoryLimit = (%v, %d), want (true, %d)", applied, gotPrev, prev)
	}
	if cur := debug.SetMemoryLimit(-1); cur != targetLimit {
		t.Fatalf("runtime memory limit = %d, want %d", cur, targetLimit)
	}
}
