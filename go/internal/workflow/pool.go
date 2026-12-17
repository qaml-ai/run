package workflow

import (
	"context"
	"sync"
	"time"
)

// One fixed memory tier per engine. Only the producer sends to ready.
// Ownership transfers permanently to the caller, including on JS errors.
type vmPool struct {
	memoryMB int
	ready    chan *qjsVM
	refill   chan struct{}
	cancel   context.CancelFunc
	done     chan struct{}
	once     sync.Once
}

func newVMPool(memoryMB, size int) *vmPool {
	if size <= 0 {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &vmPool{memoryMB: memoryMB, ready: make(chan *qjsVM, size), refill: make(chan struct{}, 1), cancel: cancel, done: make(chan struct{})}
	go p.fill(ctx)
	return p
}

func (p *vmPool) fill(ctx context.Context) {
	defer close(p.done)
	for {
		for len(p.ready) < cap(p.ready) && ctx.Err() == nil {
			vm, err := newQJSVM(ctx, p.memoryMB, 0)
			if err != nil {
				break // Retry on demand, never spin on initialization failure.
			}
			if err := vm.loadFactory(ctx); err != nil {
				vm.Close()
				break
			}
			p.ready <- vm
		}
		select {
		case <-ctx.Done():
			return
		case <-p.refill:
		}
	}
}

func (p *vmPool) take(ctx context.Context, memoryMB int, budget time.Duration) (*qjsVM, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if p != nil && p.memoryMB == memoryMB {
		var vm *qjsVM
		select {
		case vm = <-p.ready:
		default:
		}
		select {
		case p.refill <- struct{}{}:
		default:
		}
		if vm != nil {
			// wazero monitors each exported Call's context, including runTimed's
			// deadline. The initialization context does not own subsequent calls.
			vm.jsBudget = budget
			return vm, nil
		}
	}
	return newQJSVM(ctx, memoryMB, budget)
}

// Close stops warmup and drains unused instances. Active attempts own
// their VMs until completion. Later calls can still use the cold path.
func (e *Engine) Close() {
	if p := e.pool; p != nil {
		p.once.Do(func() {
			p.cancel()
			<-p.done
			close(p.ready)
			for vm := range p.ready {
				vm.Close()
			}
		})
	}
}
