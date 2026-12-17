package provider

import (
	"context"
	"encoding/json"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework-jsontypes/jsontypes"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"
	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
)

// The framework checks every schema when it serves them (write-only rules, plan modifiers on the right kinds, ...).
func TestSchemasAreValid(t *testing.T) {
	server, err := testAccProviders["camelrun"]()
	if err != nil {
		t.Fatal(err)
	}
	resp, err := server.GetProviderSchema(context.Background(), &tfprotov6.GetProviderSchemaRequest{})
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range resp.Diagnostics {
		if d.Severity == tfprotov6.DiagnosticSeverityError {
			t.Errorf("%s: %s", d.Summary, d.Detail)
		}
	}
	var resources, sources []string
	for name := range resp.ResourceSchemas {
		resources = append(resources, name)
	}
	for name := range resp.DataSourceSchemas {
		sources = append(sources, name)
	}
	sort.Strings(resources)
	sort.Strings(sources)
	wantR := []string{"camelrun_agent", "camelrun_channel", "camelrun_definition", "camelrun_provider_key", "camelrun_repo", "camelrun_schedule", "camelrun_session", "camelrun_skill", "camelrun_token", "camelrun_webhook"}
	wantD := []string{"camelrun_account", "camelrun_agent", "camelrun_agents", "camelrun_model", "camelrun_models", "camelrun_session"}
	if !reflect.DeepEqual(resources, wantR) || !reflect.DeepEqual(sources, wantD) {
		t.Fatalf("resources %v, data sources %v", resources, sources)
	}
	for _, schemas := range []map[string]*tfprotov6.Schema{resp.ResourceSchemas, resp.DataSourceSchemas} {
		legacy := schemas["camelrun_agent"].Block
		session := schemas["camelrun_session"].Block
		if !legacy.Deprecated || !strings.Contains(legacy.DeprecationMessage, "camelrun_session") || session.Deprecated {
			t.Error("only the legacy agent should be deprecated in favor of camelrun_session")
		}
		if !reflect.DeepEqual(legacy.Attributes, session.Attributes) {
			t.Error("session attributes must match the legacy agent, including secret handling")
		}
	}
	// Secrets are write-only or sensitive.
	agent := resp.ResourceSchemas["camelrun_agent"].Block
	for _, a := range agent.Attributes {
		switch a.Name {
		case "mcp_server_headers_wo", "tool_headers_wo":
			if !a.WriteOnly || !a.Sensitive {
				t.Errorf("%s must be write-only and sensitive", a.Name)
			}
		case "agent_token":
			if !a.Sensitive || !a.Computed {
				t.Errorf("agent_token must be computed and sensitive")
			}
		}
	}
	for res, names := range map[string][]string{
		"camelrun_webhook":      {"secret_wo"},
		"camelrun_channel":      {"secret_wo", "credentials_wo"},
		"camelrun_provider_key": {"api_key_wo", "headers_wo"},
	} {
		for _, want := range names {
			found := false
			for _, a := range resp.ResourceSchemas[res].Block.Attributes {
				if a.Name == want {
					found = a.WriteOnly && a.Sensitive
				}
			}
			if !found {
				t.Errorf("%s.%s must be write-only and sensitive", res, want)
			}
		}
	}
}

func TestCamel(t *testing.T) {
	for in, want := range map[string]string{
		"allowed_hosts": "allowedHosts", "model": "model", "spend_limit_usd": "spendLimitUsd",
		"idle_ttl_seconds": "idleTtlSeconds", "mcp_servers": "mcpServers", "per_sender_per_minute": "perSenderPerMinute",
	} {
		if got := camel(in); got != want {
			t.Errorf("camel(%q) = %q, want %q", in, got, want)
		}
	}
}

func objType(attrs map[string]attr.Type) basetypes.ObjectType {
	return types.ObjectType{AttrTypes: attrs}
}

func TestFromAPIRoundTrip(t *testing.T) {
	ot := objType(map[string]attr.Type{
		"allowed_hosts":    types.SetType{ElemType: types.StringType},
		"package_managers": types.BoolType,
		"window_ms":        types.Int64Type,
		"limit":            types.Float64Type,
		"parameters":       jsontypes.NormalizedType{},
		"env":              types.MapType{ElemType: types.StringType},
	})
	api := map[string]any{
		"allowedHosts":    []any{"b.com", "a.com"},
		"packageManagers": true,
		"windowMs":        float64(500),
		"limit":           2.5,
		"parameters":      map[string]any{"type": "object"},
		"env":             map[string]any{"A": "1"},
	}
	v := fromAPI(api, ot, nil)
	back, ok := toAPI(v)
	if !ok {
		t.Fatal("not converted back")
	}
	b, _ := json.Marshal(back)
	var got map[string]any
	_ = json.Unmarshal(b, &got)
	if got["packageManagers"] != true || got["windowMs"] != float64(500) || got["limit"] != 2.5 {
		t.Fatalf("round trip lost scalars: %s", b)
	}
	if got["parameters"].(map[string]any)["type"] != "object" || got["env"].(map[string]any)["A"] != "1" {
		t.Fatalf("round trip lost nested values: %s", b)
	}
	if len(got["allowedHosts"].([]any)) != 2 {
		t.Fatalf("set lost elements: %s", b)
	}
}

func TestFromAPIKeepsWhatTheAPIOmits(t *testing.T) {
	// The API leaves out `packageManagers: false`: a configured false stays false, not null.
	if v := fromAPI(nil, types.BoolType, types.BoolValue(false)); !v.Equal(types.BoolValue(false)) {
		t.Fatalf("false became %v", v)
	}
	// ... but a configured true the API no longer has is drift.
	if v := fromAPI(nil, types.BoolType, types.BoolValue(true)); !v.IsNull() {
		t.Fatalf("true stayed %v", v)
	}
	// An empty list where the configuration has none stays null.
	if v := fromAPI([]any{}, types.ListType{ElemType: types.StringType}, types.ListNull(types.StringType)); !v.IsNull() {
		t.Fatalf("empty list became %v", v)
	}
	// After an import (no prior) it is the API's empty list.
	if v := fromAPI([]any{}, types.ListType{ElemType: types.StringType}, nil); v.IsNull() {
		t.Fatalf("empty list without prior became null")
	}
	// An unknown prior (a computed value in the plan) takes the API's value.
	if v := fromAPI("x", types.StringType, types.StringUnknown()); !v.Equal(types.StringValue("x")) {
		t.Fatalf("unknown prior: %v", v)
	}
}

func TestFromAPIMaskedCredentials(t *testing.T) {
	prior := types.StringValue("https://mcp.example.com/mcp?api_key=s3cr3t&x=1")
	if v := fromAPI("https://mcp.example.com/mcp?api_key=***&x=1", types.StringType, prior); !v.Equal(prior) {
		t.Fatalf("masked URL replaced the configured one: %v", v)
	}
	// Another host is a change.
	if v := fromAPI("https://other.example.com/mcp?api_key=***&x=1", types.StringType, prior); v.Equal(prior) {
		t.Fatalf("a different URL was kept")
	}
	if !maskMatches("https://***@host/x", "https://user:pw@host/x") || maskMatches("a***c", "abd") {
		t.Fatalf("maskMatches wrong")
	}
}

func TestFromAPIKeepsJSONFormatting(t *testing.T) {
	prior := jsontypes.NewNormalizedValue("{\n  \"type\": \"object\"\n}")
	if v := fromAPI(map[string]any{"type": "object"}, jsontypes.NormalizedType{}, prior); !v.Equal(prior) {
		t.Fatalf("equal JSON replaced: %v", v)
	}
	if v := fromAPI(map[string]any{"type": "string"}, jsontypes.NormalizedType{}, prior); v.Equal(prior) {
		t.Fatalf("different JSON kept")
	}
}

func TestSessionMoveState(t *testing.T) {
	server, err := testAccProviders["camelrun"]()
	if err != nil {
		t.Fatal(err)
	}
	req := tfprotov6.MoveResourceStateRequest{
		SourceProviderAddress: RegistryAddress,
		SourceTypeName:        "camelrun_agent",
		TargetTypeName:        "camelrun_session",
		SourceState:           &tfprotov6.RawState{JSON: []byte(`{"id":"agt_example","key":"support","agent_token":"synthetic","keep_repo_on_destroy":true,"headers_wo_version":2}`)},
	}
	resp, err := server.MoveResourceState(context.Background(), &req)
	if err != nil || resp.TargetState == nil {
		t.Fatalf("move failed: %v, %v", err, resp.Diagnostics)
	}
	state, err := resp.TargetState.Unmarshal(agentSchema().Type().TerraformType(context.Background()))
	if err != nil {
		t.Fatal(err)
	}
	want, err := req.SourceState.Unmarshal(state.Type())
	if err != nil || !state.Equal(want) {
		t.Fatal("move changed session state")
	}
	for _, raw := range []string{`{"id":`, `{"id":"agt_example","keep_repo_on_destroy":"not-a-bool"}`} {
		bad := req
		bad.SourceState = &tfprotov6.RawState{JSON: []byte(raw)}
		failed, err := server.MoveResourceState(context.Background(), &bad)
		if err != nil || failed.TargetState != nil || len(failed.Diagnostics) != 1 ||
			failed.Diagnostics[0].Severity != tfprotov6.DiagnosticSeverityError ||
			failed.Diagnostics[0].Summary != "Unable to move camelrun_agent state" {
			t.Fatalf("expected a decode diagnostic and no target state, got %v, %v", failed, err)
		}
	}
	for _, source := range []struct{ address, name string }{
		{RegistryAddress, "camelrun_definition"},
		{"registry.terraform.io/other/camelrun", "camelrun_agent"},
	} {
		other := req
		other.SourceProviderAddress, other.SourceTypeName = source.address, source.name
		failed, err := server.MoveResourceState(context.Background(), &other)
		if err != nil || failed.TargetState != nil || len(failed.Diagnostics) == 0 || failed.Diagnostics[0].Severity != tfprotov6.DiagnosticSeverityError {
			t.Fatalf("expected rejection of %v", source)
		}
	}
	req.SourceSchemaVersion = 1
	resp, err = server.MoveResourceState(context.Background(), &req)
	if err != nil || len(resp.Diagnostics) == 0 || resp.Diagnostics[0].Severity != tfprotov6.DiagnosticSeverityError {
		t.Fatal("expected an error moving future agent state")
	}
}
