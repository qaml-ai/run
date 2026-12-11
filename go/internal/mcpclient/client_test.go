package mcpclient

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/qaml-ai/run/go/internal/model"
)

func TestMCPClientDiscoverSyncAndTasksLifecycle(t *testing.T) {
	var mu sync.Mutex
	stage := "working"
	var gotAction string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Mcp-Session-Id", "sess_1")

		reply := func(result any) {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  result,
			})
		}

		switch req.Method {
		case "initialize":
			reply(map[string]any{
				"protocolVersion": ProtocolVersion20260728,
				"capabilities": map[string]any{
					"tasks": map[string]any{"requests": map[string]any{"tools": map[string]any{"call": map[string]any{}}}},
				},
			})
		case "tools/list":
			reply(map[string]any{
				"tools": []map[string]any{
					{"name": "quick", "description": "sync tool", "inputSchema": map[string]any{"type": "object"}},
					{"name": "long_job", "description": "task tool", "inputSchema": map[string]any{"type": "object"}, "execution": map[string]any{"taskSupport": "required"}},
				},
			})
		case "tools/call":
			name, _ := req.Params["name"].(string)
			if name == "quick" {
				reply(map[string]any{
					"content": []map[string]any{{"type": "text", "text": "sync-ok"}},
				})
				return
			}
			reply(map[string]any{
				"task": map[string]any{
					"taskId":         "tsk_1",
					"status":         "working",
					"pollIntervalMs": 50,
				},
			})
		case "tasks/get":
			mu.Lock()
			st := stage
			mu.Unlock()
			switch st {
			case "working":
				reply(map[string]any{"taskId": "tsk_1", "status": "working", "pollIntervalMs": 50})
			case "input_required":
				reply(map[string]any{
					"taskId": "tsk_1",
					"status": "input_required",
					"inputRequests": map[string]any{
						"confirm_1": map[string]any{
							"method": "elicitation/create",
							"params": map[string]any{
								"mode":            "form",
								"message":         "Confirm deploy?",
								"requestedSchema": map[string]any{"type": "object"},
							},
						},
					},
				})
			case "completed":
				reply(map[string]any{
					"taskId": "tsk_1",
					"status": "completed",
					"result": map[string]any{
						"content": []map[string]any{{"type": "text", "text": "task-finished:" + gotAction}},
					},
				})
			}
		case "tasks/update":
			mu.Lock()
			if resps, ok := req.Params["inputResponses"].(map[string]any); ok {
				if entry, ok := resps["confirm_1"].(map[string]any); ok {
					if resp, ok := entry["response"].(map[string]any); ok {
						gotAction, _ = resp["action"].(string)
					}
				}
			}
			stage = "completed"
			mu.Unlock()
			reply(map[string]any{"taskId": "tsk_1", "status": "working"})
		default:
			reply(map[string]any{})
		}
	}))
	defer srv.Close()

	client := New(true, nil)
	client.MinPollIntervalMs = 20

	spec := model.McpServerSpec{
		Name:          "srv",
		URL:           srv.URL,
		MutatingTools: []string{"long_job"},
	}
	if !IsOwnerMutating(spec, "long_job") {
		t.Fatal("expected IsOwnerMutating to honor MutatingTools")
	}

	ag := &model.AgentConfig{ID: "agt_1", TenantID: "tnt_1", MCPServers: []model.McpServerSpec{spec}}
	ctx := context.Background()
	tools, err := client.DiscoverTools(ctx, ag, spec)
	if err != nil || len(tools) != 2 {
		t.Fatalf("DiscoverTools = (%d, %v)", len(tools), err)
	}

	// Sync call
	syncOut, err := client.CallTool(ctx, ag, tools[0], "run_1", "c1", map[string]any{}, true)
	if err != nil || syncOut.ImmediateText != "sync-ok" {
		t.Fatalf("sync CallTool = (%+v, %v)", syncOut, err)
	}

	// Task call
	taskOut, err := client.CallTool(ctx, ag, tools[1], "run_1", "c2", map[string]any{}, true)
	if err != nil || taskOut.Task == nil || taskOut.Task.TaskID != "tsk_1" {
		t.Fatalf("task CallTool = (%+v, %v)", taskOut, err)
	}

	// Transition to elicitation
	mu.Lock()
	stage = "input_required"
	mu.Unlock()
	tr1, err := client.GetTask(ctx, ag, spec, taskOut.Task.SessionID, "tsk_1")
	if err != nil || tr1.Status != "input_required" || tr1.InputKey != "confirm_1" || tr1.InputRequest == nil || tr1.InputRequest.Mode != "form" {
		t.Fatalf("GetTask elicitation = (%+v, %v)", tr1, err)
	}

	// Answer elicitation
	if _, err := client.UpdateTask(ctx, ag, spec, tr1.SessionID, "tsk_1", "confirm_1", "accept", map[string]any{"yes": true}); err != nil {
		t.Fatalf("UpdateTask: %v", err)
	}
	tr2, err := client.GetTask(ctx, ag, spec, tr1.SessionID, "tsk_1")
	if err != nil || tr2.Status != "completed" || !strings.Contains(tr2.ResultText, "task-finished:accept") {
		t.Fatalf("GetTask completed = (%+v, %v)", tr2, err)
	}
}
