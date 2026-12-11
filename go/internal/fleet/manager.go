package fleet

import (
	"context"

	"github.com/qaml-ai/run/go/internal/config"
	"github.com/qaml-ai/run/go/internal/store"
)

// Manager bundles the bucket-backed node registry, local fsync WAL, fleet replicator,
// and signed peer owner router under a single lifecycle owner.
type Manager struct {
	Cfg        config.Config
	Nodes      *Registry
	WAL        *WALStore
	Replicator *Replicator
	Router     *Router
}

// NewManager initializes a fleet Manager. When DURABILITY=fleet is set, WAL storage under
// cfg.FleetDataDir is opened; when only owner routing is enabled on bucket mode, no local WAL is required.
func NewManager(cfg config.Config, blobs store.ObjectStore, workerID string) (*Manager, error) {
	var wal *WALStore
	if cfg.DurabilityMode == "fleet" {
		dataDir := cfg.FleetDataDir
		if dataDir == "" {
			dataDir = "./camelrun-fleet-wal"
		}
		var err error
		wal, err = NewWALStore(dataDir)
		if err != nil {
			return nil, err
		}
	}
	nodes := NewRegistry(blobs, workerID, cfg.PeerAdvertiseURL, cfg.FleetZone, cfg.FleetNodeTTL, cfg.FleetHeartbeatInterval)
	rep := NewReplicator(cfg, blobs, wal, nodes)
	router := NewRouter(cfg, nodes, rep.replay)
	return &Manager{
		Cfg:        cfg,
		Nodes:      nodes,
		WAL:        wal,
		Replicator: rep,
		Router:     router,
	}, nil
}

// Start begins node heartbeat registration and (when DURABILITY=fleet) the async bucket uploader.
func (m *Manager) Start(ctx context.Context) {
	if m == nil {
		return
	}
	m.Replicator.Start(ctx)
}

// Close flushes lifecycle cleanup and deregisters this node cleanly.
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.Replicator.Close()
}
