package fleet

import (
	"context"
	"sync"
	"time"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/store"
)

// Manager bundles the bucket-backed node registry, replay guard, and signed peer owner router
// under a single lifecycle owner.
type Manager struct {
	Cfg    config.Config
	Nodes  *Registry
	Replay *ReplayGuard
	Router *Router

	mu     sync.Mutex
	cancel context.CancelFunc
	done   <-chan struct{}
}

// NewManager initializes an owner routing Manager backed by the shared ObjectStore.
func NewManager(cfg config.Config, blobs store.ObjectStore, workerID string) (*Manager, error) {
	if cfg.OwnerRoutingEnabled && len(cfg.FleetSecret) < MinFleetSecretLen {
		return nil, ErrWeakPeerSecret
	}
	nodes := NewRegistry(blobs, workerID, cfg.PeerAdvertiseURL, cfg.FleetNodeTTL, cfg.FleetHeartbeatInterval)
	replay := NewReplayGuard()
	router := NewRouter(cfg, nodes, replay)
	return &Manager{
		Cfg:    cfg,
		Nodes:  nodes,
		Replay: replay,
		Router: router,
	}, nil
}

// Start begins periodic node heartbeat registration in the shared bucket.
func (m *Manager) Start(ctx context.Context) {
	if m == nil || m.Nodes == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil {
		return
	}
	hbCtx, cancel := context.WithCancel(ctx)
	m.cancel = cancel
	m.done = m.Nodes.StartHeartbeat(hbCtx)
}

// Close stops heartbeat registration and waits briefly for bucket deregistration to complete.
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.mu.Lock()
	cancel := m.cancel
	done := m.done
	m.cancel = nil
	m.done = nil
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		timer := time.NewTimer(2 * time.Second)
		select {
		case <-done:
			timer.Stop()
		case <-timer.C:
		}
	}
}
