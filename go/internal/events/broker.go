// Package events implements per-agent in-process pub/sub and the v2 SSE/WS replay bridge
// matching v2/worker/src/sse-bridge.ts.
package events

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/qaml-ai/run/go/internal/model"
	"github.com/qaml-ai/run/go/internal/store"
)

var terminalEvents = map[string]bool{
	"run_completed":  true,
	"run_failed":     true,
	"run_cancelled":  true,
	"input_required": true,
}

// Broker fans out real-time AgentEventRecords per agent ID to SSE and WebSocket listeners.
type Broker struct {
	mu     sync.RWMutex
	subs   map[string]map[uint64]chan model.AgentEventRecord
	nextID uint64
}

// NewBroker constructs a new Broker.
func NewBroker() *Broker {
	return &Broker{
		subs: make(map[string]map[uint64]chan model.AgentEventRecord),
	}
}

// Subscribe registers a live listener channel for agentID. Always invoke the returned cancel func.
func (b *Broker) Subscribe(agentID string) (<-chan model.AgentEventRecord, func()) {
	ch := make(chan model.AgentEventRecord, 256)
	b.mu.Lock()
	b.nextID++
	id := b.nextID
	if b.subs[agentID] == nil {
		b.subs[agentID] = make(map[uint64]chan model.AgentEventRecord)
	}
	b.subs[agentID][id] = ch
	b.mu.Unlock()

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			b.mu.Lock()
			if m := b.subs[agentID]; m != nil {
				delete(m, id)
				if len(m) == 0 {
					delete(b.subs, agentID)
				}
			}
			b.mu.Unlock()
		})
	}
	return ch, cancel
}

// Publish emits an event to all current subscribers for agentID without blocking.
func (b *Broker) Publish(agentID string, ev model.AgentEventRecord) {
	b.mu.RLock()
	m := b.subs[agentID]
	if len(m) == 0 {
		b.mu.RUnlock()
		return
	}
	chans := make([]chan model.AgentEventRecord, 0, len(m))
	for _, ch := range m {
		chans = append(chans, ch)
	}
	b.mu.RUnlock()

	for _, ch := range chans {
		select {
		case ch <- ev:
		default:
			// Slow consumer dropped event; SSE clients reconnect using Last-Event-ID.
		}
	}
}

// SSEOptions configures GET /v2/agents/:idOrKey/events?format=sse streaming.
type SSEOptions struct {
	After             int64
	RunID             string
	Follow            bool
	HeartbeatInterval time.Duration
	MaxDuration       time.Duration
	SkipHeaders       bool
}

// FormatWSFrame serializes ev in the v2 WebSocket event frame shape.
func FormatWSFrame(ev model.AgentEventRecord) []byte {
	frame := struct {
		Type  string  `json:"type"`
		RunID *string `json:"runId"`
		Seq   int64   `json:"seq"`
		Event struct {
			Type      string         `json:"type"`
			Data      map[string]any `json:"data"`
			CreatedAt int64          `json:"createdAt"`
		} `json:"event"`
	}{
		Type:  "event",
		RunID: ev.RunID,
		Seq:   ev.Seq,
	}
	frame.Event.Type = ev.Type
	frame.Event.Data = ev.Data
	if frame.Event.Data == nil {
		frame.Event.Data = map[string]any{}
	}
	frame.Event.CreatedAt = ev.CreatedAt
	b, _ := json.Marshal(frame)
	return b
}

func formatSSEFrame(ev model.AgentEventRecord) []byte {
	b, _ := json.Marshal(ev)
	if ev.Seq == 0 {
		return []byte(fmt.Sprintf("event: %s\ndata: %s\n\n", ev.Type, string(b)))
	}
	return []byte(fmt.Sprintf("id: %d\nevent: %s\ndata: %s\n\n", ev.Seq, ev.Type, string(b)))
}

// WriteSSE streams replayed + live agent events to w with subscribe-before-replay deduplication.
func WriteSSE(w http.ResponseWriter, r *http.Request, st store.Store, broker *Broker, agentID string, opts SSEOptions) error {
	ctx := r.Context()
	if opts.MaxDuration > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, opts.MaxDuration)
		defer cancel()
	}
	hbInterval := opts.HeartbeatInterval
	if hbInterval <= 0 {
		hbInterval = 10 * time.Second
	}

	// Subscribe BEFORE reading durable events so nothing published between high-water read and live tail is missed.
	ch, unsub := broker.Subscribe(agentID)
	defer unsub()

	if !opts.SkipHeaders {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache, no-transform")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)
	}

	fl, _ := w.(http.Flusher)
	if !opts.SkipHeaders {
		if _, err := w.Write([]byte(": connected\n\nretry: 100\n\n")); err != nil {
			return err
		}
		if fl != nil {
			fl.Flush()
		}
	}

	var runRec *model.RunRecord
	if opts.RunID != "" {
		rec, err := st.GetRun(ctx, agentID, opts.RunID)
		if err == nil {
			runRec = rec
		}
	}
	replayOnly := false
	if opts.RunID != "" && runRec != nil {
		replayOnly = runRec.Status != model.RunStatusRunning && runRec.Status != model.RunStatusQueued
	} else if opts.RunID == "" && !opts.Follow {
		activeID, _, err := st.ListRuns(ctx, agentID, 1)
		if err == nil && activeID == nil {
			replayOnly = true
		}
	}

	cursor := opts.After
	var duringReplay []model.AgentEventRecord
	var duringReplayEphemeral []model.AgentEventRecord
	liveMode := false

	// Bound the combined replay backlog by the subscriber capacity.
	// Leave excess events on the broker channel for the live loop.
	drainChanNonBlocking := func() {
		for len(duringReplay)+len(duringReplayEphemeral) < cap(ch) && ctx.Err() == nil {
			select {
			case ev := <-ch:
				if opts.RunID != "" && (ev.RunID == nil || *ev.RunID != opts.RunID) {
					continue
				}
				if ev.Seq == 0 {
					duringReplayEphemeral = append(duringReplayEphemeral, ev)
				} else {
					duringReplay = append(duringReplay, ev)
				}
			default:
				return
			}
		}
	}

	writeEvent := func(ev model.AgentEventRecord) (terminal bool, err error) {
		if ev.Seq == 0 {
			if !liveMode {
				return false, nil
			}
			if _, wErr := w.Write(formatSSEFrame(ev)); wErr != nil {
				return false, wErr
			}
			if fl != nil {
				fl.Flush()
			}
			return false, nil
		}
		if ev.Seq > cursor {
			if _, wErr := w.Write(formatSSEFrame(ev)); wErr != nil {
				return false, wErr
			}
			if fl != nil {
				fl.Flush()
			}
			cursor = ev.Seq
		}
		if opts.RunID != "" && terminalEvents[ev.Type] {
			return true, nil
		}
		return false, nil
	}

	drainBufferedBefore := func(limitSeq int64) (bool, error) {
		drainChanNonBlocking()
		for len(duringReplay) > 0 && duringReplay[0].Seq < limitSeq {
			ev := duringReplay[0]
			duringReplay = duringReplay[1:]
			term, err := writeEvent(ev)
			if err != nil || term {
				return term, err
			}
		}
		return false, nil
	}

	_, head, err := st.GetEvents(ctx, agentID, 0, true, opts.RunID, 0)
	if err != nil {
		return err
	}
	for cursor < head && ctx.Err() == nil {
		evs, _, err := st.GetEvents(ctx, agentID, cursor, false, opts.RunID, 200)
		if err != nil {
			return err
		}
		if len(evs) == 0 || evs[0].Seq > head {
			break
		}
		prev := cursor
		passedHead := false
		for _, ev := range evs {
			if ev.Seq > head {
				passedHead = true
				break
			}
			term, err := drainBufferedBefore(ev.Seq)
			if err != nil {
				return err
			}
			if term {
				return nil
			}
			term, err = writeEvent(ev)
			if err != nil {
				return err
			}
			if term {
				return nil
			}
		}
		if passedHead || cursor == prev {
			break
		}
	}

	if replayOnly {
		return nil
	}

	liveMode = true

	// Flush remaining buffered events received during replay, deduplicated by cursor.
	drainChanNonBlocking()
	for _, ev := range duringReplay {
		term, err := writeEvent(ev)
		if err != nil || term {
			return err
		}
	}
	duringReplay = nil
	for _, ev := range duringReplayEphemeral {
		if _, err := writeEvent(ev); err != nil {
			return err
		}
	}
	duringReplayEphemeral = nil

	// Check once more if target run finished while we replayed without emitting via live channel.
	if opts.RunID != "" {
		if latest, err := st.GetRun(ctx, agentID, opts.RunID); err == nil {
			if latest.Status != model.RunStatusRunning && latest.Status != model.RunStatusQueued {
				// One final tail check for any missed terminal events in DB > cursor.
				for ctx.Err() == nil {
					prev := cursor
					evs, head, err := st.GetEvents(ctx, agentID, cursor, false, opts.RunID, 50)
					if err != nil {
						return err
					}
					for _, ev := range evs {
						terminal, err := writeEvent(ev)
						if err != nil || terminal {
							return err
						}
					}
					if cursor == prev || cursor >= head {
						break
					}
				}
				return nil
			}
		}
	}

	ticker := time.NewTicker(hbInterval)
	defer ticker.Stop()
	s3Poll := time.NewTicker(150 * time.Millisecond)
	defer s3Poll.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil
		case ev := <-ch:
			if opts.RunID != "" && (ev.RunID == nil || *ev.RunID != opts.RunID) {
				continue
			}
			term, err := writeEvent(ev)
			if err != nil || term {
				return err
			}
		case <-s3Poll.C:
			if evs, _, gErr := st.GetEvents(ctx, agentID, cursor, false, opts.RunID, 50); gErr == nil {
				for _, ev := range evs {
					term, err := writeEvent(ev)
					if err != nil || term {
						return err
					}
				}
			}
		case <-ticker.C:
			if _, err := w.Write([]byte(": heartbeat\n\n")); err != nil {
				return err
			}
			if fl != nil {
				fl.Flush()
			}
		}
	}
}
