package events

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sync"
)

type wsClient struct {
	id    string
	tools map[string]bool
	send  func([]byte) error
}

// WSHub tracks live WebSocket client connections per agent and routes local client tool calls.
type WSHub struct {
	mu      sync.RWMutex
	clients map[string]map[string]*wsClient // agentID -> socketID -> client
}

// NewWSHub creates a WSHub.
func NewWSHub() *WSHub {
	return &WSHub{
		clients: make(map[string]map[string]*wsClient),
	}
}

func randomSockID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return "ws_" + hex.EncodeToString(b[:])
}

// RegisterConnection adds a connected socket for agentID and returns its unique socketID
// and an unregister cleanup callback.
func (h *WSHub) RegisterConnection(agentID string, send func([]byte) error) (socketID string, unregister func()) {
	id := randomSockID()
	h.mu.Lock()
	if h.clients[agentID] == nil {
		h.clients[agentID] = make(map[string]*wsClient)
	}
	h.clients[agentID][id] = &wsClient{
		id:    id,
		tools: make(map[string]bool),
		send:  send,
	}
	h.mu.Unlock()

	return id, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if m := h.clients[agentID]; m != nil {
			delete(m, id)
			if len(m) == 0 {
				delete(h.clients, agentID)
			}
		}
	}
}

// RegisterTools updates the set of local client tools owned by socketID on agentID.
func (h *WSHub) RegisterTools(agentID, socketID string, tools []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.clients[agentID]
	if m == nil {
		return
	}
	c, ok := m[socketID]
	if !ok {
		return
	}
	next := make(map[string]bool, len(tools))
	for _, t := range tools {
		if t != "" {
			next[t] = true
		}
	}
	c.tools = next
}

// HasTool reports whether any live socket on agentID has registered toolName.
func (h *WSHub) HasTool(agentID, toolName string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, c := range h.clients[agentID] {
		if c.tools[toolName] {
			return true
		}
	}
	return false
}

// SocketOwnsTool reports whether socketID is currently live on agentID and registered toolName.
func (h *WSHub) SocketOwnsTool(agentID, socketID, toolName string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	c := h.clients[agentID][socketID]
	return c != nil && c.tools[toolName]
}

// DispatchToolCall selects a live socket owning toolName, invokes beforeSend(socketID) so the durable park
// is recorded BEFORE the client sees the frame, and transmits the `tool_call` JSON frame.
func (h *WSHub) DispatchToolCall(
	agentID, toolName, runID, callID string,
	args map[string]any,
	beforeSend func(socketID string) error,
) (string, error) {
	h.mu.RLock()
	var chosen *wsClient
	for _, c := range h.clients[agentID] {
		if c.tools[toolName] {
			chosen = c
			break
		}
	}
	h.mu.RUnlock()

	if chosen == nil {
		return "", fmt.Errorf("No connected WebSocket registered tool '%s'", toolName)
	}
	if beforeSend != nil {
		if err := beforeSend(chosen.id); err != nil {
			return "", err
		}
	}
	frame, err := json.Marshal(map[string]any{
		"type":   "tool_call",
		"callId": callID,
		"runId":  runID,
		"name":   toolName,
		"args":   args,
	})
	if err != nil {
		return "", err
	}
	if err := chosen.send(frame); err != nil {
		return "", fmt.Errorf("failed to dispatch tool_call to WebSocket %s: %w", chosen.id, err)
	}
	return chosen.id, nil
}
