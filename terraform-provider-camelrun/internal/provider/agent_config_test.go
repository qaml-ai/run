package provider

import (
	"encoding/json"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"
)

// agentValues is a full set of agent attribute values: those of api (in the API's shape), null for the rest.
func agentValues(api map[string]any) values {
	s := agentSchema()
	attrTypes := s.Type().(basetypes.ObjectType).AttrTypes
	names := make([]string, 0, len(attrTypes))
	for n := range attrTypes {
		names = append(names, n)
	}
	vals := configFromAPI(api, attrTypes, names, nil)
	return vals
}

func bodyJSON(t *testing.T, body map[string]any) map[string]any {
	t.Helper()
	b, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestAgentBodyWithoutDefinitionSendsEveryField(t *testing.T) {
	s := agentSchema()
	config := agentValues(map[string]any{
		"key": "support", "model": "anthropic/claude-x", "builtins": []any{"files"},
		"mcpServers": []any{map[string]any{"name": "docs", "url": "https://mcp.example.com", "runtimeAuth": true}},
		"history":    map[string]any{"enabled": false},
		"sandbox":    map[string]any{"setup": []any{"make", map[string]any{"command": "npm ci", "cwd": "web"}}},
	})
	// The plan: the configuration, and the resets for what it leaves out (ModifyPlan's job).
	plan := values{}
	for k, v := range config {
		plan[k] = v
	}
	for name, reset := range agentResets(s) {
		if config[name].IsNull() {
			plan[name] = reset
		}
	}
	body := bodyJSON(t, agentBody(s, plan, config))
	if body["model"] != "anthropic/claude-x" || body["instructions"] != "" || body["spendLimitUsd"] != float64(10) {
		t.Fatalf("scalars: %v", body)
	}
	for _, cleared := range []string{"network", "workspace", "sandbox", "webTools", "browser", "search", "delegateRoster", "builtinTools", "keyScope", "language", "definition", "compactOnIdle"} {
		if cleared == "sandbox" {
			continue
		}
		v, ok := body[cleared]
		if !ok || v != nil {
			t.Errorf("%s: want an explicit null, got %v (present %v)", cleared, v, ok)
		}
	}
	if _, ok := body["thinkingLevel"]; ok {
		t.Errorf("thinkingLevel has no reset and must be left out")
	}
	if h := body["history"].(map[string]any); h["enabled"] != false {
		t.Errorf("history: %v", h)
	}
	srv := body["mcpServers"].([]any)[0].(map[string]any)
	if srv["auth"].(map[string]any)["type"] != "runtime" || srv["runtimeAuth"] != nil {
		t.Errorf("runtime auth: %v", srv)
	}
	setup := body["sandbox"].(map[string]any)["setup"].([]any)
	if setup[0] != "make" || setup[1].(map[string]any)["cwd"] != "web" {
		t.Errorf("setup: %v", setup)
	}
	q := body["queue"].(map[string]any)
	if q["mode"] != "each" || q["windowMs"] != float64(0) {
		t.Errorf("queue reset: %v", q)
	}
}

func TestAgentBodyWithDefinitionSendsOnlyConfiguredFields(t *testing.T) {
	s := agentSchema()
	config := agentValues(map[string]any{"key": "a", "definition": "support", "skills": []any{"x"}})
	plan := values{}
	for k, v := range config {
		plan[k] = v
	}
	body := bodyJSON(t, agentBody(s, plan, config))
	if len(body) != 2 || body["definition"] != "support" || body["skills"].([]any)[0] != "x" {
		t.Fatalf("body = %v", body)
	}
}

func TestApplyHeaders(t *testing.T) {
	body := map[string]any{
		"mcpServers": []any{map[string]any{"name": "docs"}, map[string]any{"name": "other"}},
		"tools":      []any{map[string]any{"name": "lookup"}},
	}
	saved := map[string]any{
		"mcpServers": []any{map[string]any{"name": "docs", "headers": map[string]any{"Authorization": "***"}}},
		"tools":      []any{map[string]any{"name": "lookup", "headers": map[string]any{"X-Key": "***"}}},
	}
	applyHeaders(body, false, nil, nil, saved)
	if body["mcpServers"].([]any)[0].(map[string]any)["headers"].(map[string]any)["Authorization"] != "***" {
		t.Fatalf("saved server header not sent back masked: %v", body)
	}
	if _, ok := body["mcpServers"].([]any)[1].(map[string]any)["headers"]; ok {
		t.Fatalf("a server without saved headers got some")
	}
	if body["tools"].([]any)[0].(map[string]any)["headers"].(map[string]any)["X-Key"] != "***" {
		t.Fatalf("saved tool header not kept")
	}
	fresh := map[string]any{"mcpServers": []any{map[string]any{"name": "docs"}}}
	applyHeaders(fresh, true, map[string]map[string]string{"docs": {"Authorization": "Bearer new"}}, nil, saved)
	if fresh["mcpServers"].([]any)[0].(map[string]any)["headers"].(map[string]any)["Authorization"] != "Bearer new" {
		t.Fatalf("fresh headers not sent")
	}
}

func TestHeaderNamesUnknown(t *testing.T) {
	vals := agentValues(map[string]any{"mcpServers": []any{map[string]any{"name": "docs", "url": "https://x"}}})
	bad := headerNamesUnknown(vals, map[string]map[string]string{"docs": {}, "dcos": {}}, map[string]map[string]string{"t": {}})
	if len(bad) != 2 || bad[0] != "mcp_server_headers_wo.dcos" || bad[1] != "tool_headers_wo.t" {
		t.Fatalf("bad = %v", bad)
	}
}

func TestAgentStateSandbox(t *testing.T) {
	s := agentSchema()
	api := map[string]any{"id": "agt_1", "key": "a", "model": "camelrun/default", "sandbox": map[string]any{"instanceType": "standard-2"}}
	// No sandbox configured: the API's effective size alone is not a sandbox.
	st := agentState(s, api, agentValues(map[string]any{"key": "a"}))
	if !st["sandbox"].IsNull() || strOf(st["effective_instance_type"]) != "standard-2" {
		t.Fatalf("sandbox %v effective %v", st["sandbox"], st["effective_instance_type"])
	}
	// A sandbox configured without a size keeps no size.
	prior := agentValues(map[string]any{"key": "a", "sandbox": map[string]any{"env": map[string]any{"A": "1"}}})
	api["sandbox"] = map[string]any{"instanceType": "standard-2", "env": map[string]any{"A": "1"}}
	st = agentState(s, api, prior)
	sb := st["sandbox"].(basetypes.ObjectValue).Attributes()
	if !sb["instance_type"].IsNull() || stringMapOf(sb["env"])["A"] != "1" {
		t.Fatalf("sandbox = %v", st["sandbox"])
	}
	// A configured size is read back.
	prior = agentValues(map[string]any{"key": "a", "sandbox": map[string]any{"instanceType": "standard-2"}})
	api["sandbox"] = map[string]any{"instanceType": "standard-2"}
	st = agentState(s, api, prior)
	if strOf(st["sandbox"].(basetypes.ObjectValue).Attributes()["instance_type"]) != "standard-2" {
		t.Fatalf("size lost: %v", st["sandbox"])
	}
	// effective_model: a model of its own is its effective model.
	api["model"] = "mock/echo"
	if st = agentState(s, api, nil); strOf(st["effective_model"]) != "mock/echo" {
		t.Fatalf("effective_model = %v", st["effective_model"])
	}
	// Write-only attributes are never in state.
	prior["mcp_server_headers_wo"] = types.MapValueMust(types.MapType{ElemType: types.StringType}, map[string]attr.Value{})
	if st = agentState(s, api, prior); !st["mcp_server_headers_wo"].IsNull() {
		t.Fatalf("write-only value kept in state")
	}
}

func TestNormalizeAPIConfig(t *testing.T) {
	got := normalizeAPIConfig(map[string]any{
		"history":    map[string]any{"enabled": false},
		"mcpServers": []any{map[string]any{"name": "a", "auth": map[string]any{"type": "runtime"}, "headers": map[string]any{"X": "***"}}},
		"sandbox":    map[string]any{"setup": []any{"echo hi"}},
	})
	if got["historyEnabled"] != false {
		t.Errorf("historyEnabled = %v", got["historyEnabled"])
	}
	srv := got["mcpServers"].([]any)[0].(map[string]any)
	if srv["runtimeAuth"] != true || srv["headers"] != nil || srv["auth"] != nil {
		t.Errorf("server = %v", srv)
	}
	if got["sandbox"].(map[string]any)["setup"].([]any)[0].(map[string]any)["command"] != "echo hi" {
		t.Errorf("setup = %v", got["sandbox"])
	}
}
