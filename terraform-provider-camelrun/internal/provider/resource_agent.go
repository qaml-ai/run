package provider

import (
	"context"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

var (
	_ resource.ResourceWithImportState = (*agentResource)(nil)
	_ resource.ResourceWithModifyPlan  = (*agentResource)(nil)
)

// agentDeletionTimeout bounds the wait for an agent's asynchronous deletion.
var agentDeletionTimeout = 15 * time.Minute

type agentResource struct{ base }

// NewAgentResource is camelrun_agent: a durable keyed agent (`PUT /v2/agents/:key`).
func NewAgentResource() resource.Resource { return &agentResource{} }

func (r *agentResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_agent"
}

// agentKeepState are configuration attributes that keep their value when left out (the API has no value to reset them
// to, or it sets them itself).
var agentKeepState = map[string]bool{
	"thinking_level": true, "compact_threshold_tokens": true, "tool_identity": true, "repo_id": true, "branch": true,
}

// agentResets is what a configuration attribute left out of an agent without a definition is: the API's default, or
// null (cleared).
func agentResets(s schema.Schema) map[string]attr.Value {
	t := func(n string) attr.Type { return attrType(s, n) }
	obj := func(n string, vals map[string]attr.Value) attr.Value {
		return types.ObjectValueMust(t(n).(basetypes.ObjectType).AttrTypes, vals)
	}
	resets := map[string]attr.Value{
		"definition":        types.StringNull(),
		"model":             types.StringValue("camelrun/default"),
		"instructions":      types.StringValue(""),
		"key_scope":         types.StringNull(),
		"language":          types.StringNull(),
		"builtins":          types.SetValueMust(types.StringType, nil),
		"approval_required": types.ListValueMust(types.StringType, nil),
		"skills":            types.ListValueMust(types.StringType, nil),
		"tools":             types.ListValueMust(t("tools").(basetypes.ListType).ElemType, nil),
		"mcp_servers":       types.ListValueMust(t("mcp_servers").(basetypes.ListType).ElemType, nil),
		"queue":             obj("queue", map[string]attr.Value{"mode": types.StringValue("each"), "window_ms": types.Int64Value(0)}),
		"spend_limit_usd":   types.Float64Value(10),
		"idle_ttl_seconds":  types.Int64Value(86400),
		"dreaming":          obj("dreaming", map[string]attr.Value{"enabled": types.BoolValue(false), "idle_seconds": types.Int64Value(3600)}),
		"history_enabled":   types.BoolValue(true),
	}
	for _, n := range []string{"builtin_tools", "network", "web_tools", "workspace", "sandbox", "delegate_roster", "browser", "search", "compact_on_idle"} {
		resets[n] = nullOf(t(n))
	}
	return resets
}

func agentSchema() schema.Schema {
	attrs := configAttributes(forAgent)
	attrs["id"] = schema.StringAttribute{
		MarkdownDescription: "The agent's id (`agt_...`).",
		Computed:            true,
		PlanModifiers:       []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
	}
	attrs["key"] = schema.StringAttribute{
		MarkdownDescription: "The agent's key, unique in the account. Changing it replaces the agent.",
		Required:            true,
		PlanModifiers:       []planmodifier.String{stringplanmodifier.RequiresReplace()},
	}
	attrs["definition"] = schema.StringAttribute{
		MarkdownDescription: "A definition (`camelrun_definition`) the agent is made from. Fields this resource leaves " +
			"out take the definition's values (re-applied on every update); fields it sets win.",
		Optional: true, Computed: true,
	}
	attrs["repo_id"] = schema.StringAttribute{
		MarkdownDescription: "The repo the agent's workspace lives in. Left out, camelRun provisions `<key>-repo` when the " +
			"agent first needs a workspace and reports it here.",
		Optional: true, Computed: true,
	}
	attrs["branch"] = schema.StringAttribute{
		MarkdownDescription: "The workspace branch (default `refs/heads/main`).",
		Optional:            true, Computed: true,
	}
	attrs["agent_token"] = schema.StringAttribute{
		MarkdownDescription: "The agent's scoped token (`agt_tok_...`): runs, reads and answers inputs on this agent only. " +
			"Returned when the provider's key may receive it (scopes `agent:run`, `agent:read`, `agent:input`).",
		Computed: true, Sensitive: true,
		PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
	}
	attrs["effective_model"] = schema.StringAttribute{
		MarkdownDescription: "The concrete model the agent runs on now (`model` may be `camelrun/default`).",
		Computed:            true,
	}
	attrs["effective_instance_type"] = schema.StringAttribute{
		MarkdownDescription: "The VM size in use, either a named size or `custom:<vcpu>:<memoryMib>:<diskMb>`.",
		Computed:            true,
	}
	attrs["keep_repo_on_destroy"] = schema.BoolAttribute{
		MarkdownDescription: "On destroy, keep the repo camelRun provisioned for the agent (`DELETE /v2/agents/:id?keepRepo=true`). " +
			"Default false: that repo is deleted with the agent when nothing else uses it. A repo given in `repo_id` is never deleted with the agent.",
		Optional: true, Computed: true, Default: booldefault.StaticBool(false),
	}
	return schema.Schema{
		MarkdownDescription: "A durable session (a v2 agent) (`PUT /v2/agents/:key`). Destroying it starts camelRun's asynchronous " +
			"deletion and waits until it finishes (up to 15 minutes): runs are cancelled, usage is settled, VMs are " +
			"stopped and the agent's storage is wiped.\n\nImport by key or id: `terraform import camelrun_session.x support` or `agt_...`.",
		Attributes: attrs,
	}
}

func (r *agentResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = agentSchema()
	resp.Schema.MarkdownDescription = "Deprecated. Use `camelrun_session` and a `moved` block.\n\n" + strings.Replace(resp.Schema.MarkdownDescription, "camelrun_session.x", "camelrun_agent.x", 1)
	resp.Schema.DeprecationMessage = "Use camelrun_session. Rename the resource and update references, then apply a moved block before the next major release.\n\nmoved {\n  from = camelrun_agent.x\n  to   = camelrun_session.x\n}"
}

func (r *agentResource) ModifyPlan(ctx context.Context, req resource.ModifyPlanRequest, resp *resource.ModifyPlanResponse) {
	if req.Plan.Raw.IsNull() {
		return // destroy
	}
	s := agentSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	config, d := readValues(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	defConfigured := !config["definition"].IsNull()
	defUnchanged := state != nil && config["definition"].Equal(state["definition"])
	fromDefinition := []string{}
	resets := agentResets(s)
	for _, name := range append([]string{"definition"}, configFields...) {
		if !config[name].IsNull() || name == "definition" && defConfigured {
			continue
		}
		switch {
		case agentKeepState[name]:
			if state != nil {
				plan[name] = state[name]
			}
		case defConfigured:
			if state != nil && defUnchanged {
				plan[name] = state[name]
			} else {
				plan[name] = unknownOf(attrType(s, name))
			}
			fromDefinition = append(fromDefinition, name)
		default:
			plan[name] = resets[name]
		}
	}
	for _, name := range []string{"repo_id", "branch"} {
		if config[name].IsNull() && state != nil {
			plan[name] = state[name]
		}
	}
	if state != nil {
		// Terraform proposes null, not the prior value, for an optional and computed list of objects with required
		// fields (mcp_servers, tools) that the configuration leaves out, so the framework may have marked the derived
		// attributes unknown although nothing changes. They are restored here, and marked unknown again only when the
		// plan, with every configuration attribute settled above, differs from the state.
		for _, name := range []string{"effective_model", "effective_instance_type", "agent_token"} {
			plan[name] = state[name]
		}
		for _, name := range configFields {
			plan[name] = keepUnknownLeaves(plan[name], config[name], state[name])
		}
		raw, d := encode(ctx, s, plan)
		if addDiags(&resp.Diagnostics, d) {
			return
		}
		if !raw.Equal(req.State.Raw) {
			// An update: what the API derives may change with it.
			for _, name := range append([]string{"effective_model", "effective_instance_type"}, fromDefinition...) {
				plan[name] = unknownOf(attrType(s, name))
			}
			// An imported agent has no token in state (a read can't return it); the update's upsert returns one.
			if v := state["agent_token"]; v == nil || v.IsNull() {
				plan["agent_token"] = unknownOf(attrType(s, "agent_token"))
			}
		}
	}
	raw, d := encode(ctx, s, plan)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	resp.Plan.Raw = raw
}

// keepUnknownLeaves is plan with each field of a configured object that the configuration leaves out and the plan
// has as unknown taken from the state (a field the API fills in that nothing changes).
func keepUnknownLeaves(plan, config, state attr.Value) attr.Value {
	po, ok1 := plan.(basetypes.ObjectValue)
	co, ok2 := config.(basetypes.ObjectValue)
	so, ok3 := state.(basetypes.ObjectValue)
	if !ok1 || !ok2 || !ok3 || po.IsNull() || po.IsUnknown() || co.IsNull() || so.IsNull() || so.IsUnknown() {
		return plan
	}
	attrs := po.Attributes()
	out := make(map[string]attr.Value, len(attrs))
	for k, v := range attrs {
		out[k] = v
		if v.IsUnknown() && co.Attributes()[k].IsNull() {
			out[k] = so.Attributes()[k]
		} else {
			out[k] = keepUnknownLeaves(v, co.Attributes()[k], so.Attributes()[k])
		}
	}
	return types.ObjectValueMust(po.AttributeTypes(context.Background()), out)
}

// agentBody is the upsert body: every configuration attribute the configuration sets, and, for an agent without a
// definition, the reset of every one it leaves out, so the agent is exactly what the configuration says.
func agentBody(s schema.Schema, plan, config values) map[string]any {
	defConfigured := known(config["definition"])
	all := append([]string{"definition", "repo_id", "branch"}, configFields...)
	var send []string
	explicitNull := []string{}
	for _, name := range all {
		switch {
		case known(config[name]):
			send = append(send, name)
		case defConfigured || agentKeepState[name] || name == "repo_id" || name == "branch":
			// The definition's value, or the stored one.
		case plan[name] != nil && plan[name].IsNull():
			explicitNull = append(explicitNull, name)
		case known(plan[name]):
			send = append(send, name)
		}
	}
	body := configToAPI(plan, send)
	for _, name := range explicitNull {
		body[camel(name)] = nil
	}
	return body
}

func (r *agentResource) upsert(ctx context.Context, s schema.Schema, plan, config, state values, diags *diag.Diagnostics) (map[string]any, bool) {
	body := agentBody(s, plan, config)
	serverHeaders := headersByName(config["mcp_server_headers_wo"])
	toolHeaders := headersByName(config["tool_headers_wo"])
	if bad := headerNamesUnknown(plan, serverHeaders, toolHeaders); len(bad) > 0 {
		diags.AddError("Headers for an unknown MCP server or tool",
			"These header maps name no entry of mcp_servers or tools: "+strings.Join(bad, ", "))
		return nil, false
	}
	_, hasServers := body["mcpServers"]
	_, hasTools := body["tools"]
	if hasServers || hasTools {
		fresh := state == nil || !plan["headers_wo_version"].Equal(state["headers_wo_version"])
		var saved map[string]any
		if !fresh {
			if err := r.client.Get(ctx, "/v2/agents/"+client.Seg(strOf(state["id"])), nil, &saved); err != nil {
				apiError(diags, "Reading the agent's saved headers", err)
				return nil, false
			}
		}
		applyHeaders(body, fresh, serverHeaders, toolHeaders, saved)
	}
	headers := map[string]string{}
	if state == nil {
		headers["If-None-Match"] = "*"
	}
	key := strOf(plan["key"])
	var out map[string]any
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPut, Path: "/v2/agents/" + client.Seg(key), Headers: headers, Body: body}, &out); err != nil {
		what := "Updating agent " + key
		if state == nil {
			what = "Creating agent " + key
		}
		apiError(diags, what, err)
		return nil, false
	}
	return out, true
}

// agentState is the resource's state from an API agent (`GET /v2/agents/:idOrKey`), with prior the plan or state it
// replaces (nil after an import).
func agentState(s schema.Schema, api map[string]any, prior values) values {
	attrTypes := attrTypesOf(s)
	api = maps.Clone(api)
	if api == nil {
		api = map[string]any{}
	}
	effectiveInstance := ""
	if sb, ok := api["sandbox"].(map[string]any); ok {
		effectiveInstance, _ = sb["instanceType"].(string)
		var priorSandbox attr.Value
		if prior != nil {
			priorSandbox = prior["sandbox"]
		}
		if size, custom := sb["instanceType"].(map[string]any); custom {
			// Deployment defaults are always named, so an explicit custom size survives import.
			effectiveInstance = fmt.Sprintf("custom:%v:%v:%v", size["vcpu"], size["memoryMib"], size["diskMb"])
		} else if !known(priorSandbox) && !sandboxHasEnvironment(sb) {
			delete(api, "sandbox")
		} else if known(priorSandbox) {
			if po, ok := priorSandbox.(basetypes.ObjectValue); ok && po.Attributes()["instance_type"].IsNull() {
				c := maps.Clone(sb)
				delete(c, "instanceType")
				api["sandbox"] = c
			}
		}
	}
	// `GET /v2/agents/:idOrKey` has no effectiveModel (the upsert answer has): an agent with a model of its own runs on
	// it, and one that follows the default keeps what the last upsert reported.
	if _, ok := api["effectiveModel"]; !ok {
		if m, _ := api["model"].(string); m != "" && m != "camelrun/default" {
			api["effectiveModel"] = m
		} else if prior != nil && known(prior["effective_model"]) {
			api["effectiveModel"] = strOf(prior["effective_model"])
		}
	}
	names := append([]string{"definition", "repo_id", "branch", "id", "key", "effective_model"}, configFields...)
	out := configFromAPI(api, attrTypes, names, prior)
	if effectiveInstance != "" {
		out["effective_instance_type"] = types.StringValue(effectiveInstance)
	} else {
		out["effective_instance_type"] = types.StringNull()
	}
	if prior != nil {
		out["agent_token"] = prior["agent_token"]
		out["keep_repo_on_destroy"] = prior["keep_repo_on_destroy"]
		out["headers_wo_version"] = prior["headers_wo_version"]
	}
	if !known(out["keep_repo_on_destroy"]) {
		out["keep_repo_on_destroy"] = types.BoolValue(false)
	}
	if out["agent_token"] == nil || out["agent_token"].IsUnknown() {
		out["agent_token"] = types.StringNull()
	}
	if out["headers_wo_version"] == nil || out["headers_wo_version"].IsUnknown() {
		out["headers_wo_version"] = types.Int64Null()
	}
	clearWriteOnly(s, out)
	return out
}

func (r *agentResource) get(ctx context.Context, idOrKey string) (map[string]any, error) {
	var api map[string]any
	err := r.client.Get(ctx, "/v2/agents/"+client.Seg(idOrKey), nil, &api)
	return api, err
}

func (r *agentResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	s := agentSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	config, d := readValues(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	out, ok := r.upsert(ctx, s, plan, config, nil, &resp.Diagnostics)
	if !ok {
		return
	}
	id, _ := out["id"].(string)
	api, err := r.get(ctx, id)
	if err != nil {
		apiError(&resp.Diagnostics, "Reading agent "+id+" after creating it", err)
		return
	}
	if em, ok := out["effectiveModel"].(string); ok {
		api["effectiveModel"] = em
	}
	if tok, ok := out["agentToken"].(string); ok && tok != "" {
		plan["agent_token"] = types.StringValue(tok)
	} else {
		plan["agent_token"] = types.StringNull()
	}
	storeState(ctx, s, agentState(s, api, plan), &resp.State.Raw, &resp.Diagnostics)
}

func (r *agentResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	s := agentSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	api, err := r.get(ctx, strOf(state["id"]))
	if client.IsNotFound(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		apiError(&resp.Diagnostics, "Reading agent "+strOf(state["key"]), err)
		return
	}
	storeState(ctx, s, agentState(s, api, state), &resp.State.Raw, &resp.Diagnostics)
}

func (r *agentResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	s := agentSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	config, d := readValues(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	out, ok := r.upsert(ctx, s, plan, config, state, &resp.Diagnostics)
	if !ok {
		return
	}
	api, err := r.get(ctx, strOf(state["id"]))
	if err != nil {
		apiError(&resp.Diagnostics, "Reading agent "+strOf(state["key"])+" after updating it", err)
		return
	}
	if em, ok := out["effectiveModel"].(string); ok {
		api["effectiveModel"] = em
	}
	plan["agent_token"] = state["agent_token"]
	if tok, ok := out["agentToken"].(string); ok && tok != "" {
		plan["agent_token"] = types.StringValue(tok)
	}
	storeState(ctx, s, agentState(s, api, plan), &resp.State.Raw, &resp.Diagnostics)
}

func (r *agentResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	s := agentSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	id := strOf(state["id"])
	q := url.Values{"keepRepo": {fmt.Sprint(boolOf(state["keep_repo_on_destroy"]))}}
	var del map[string]any
	_, err := r.client.Do(ctx, client.Request{Method: http.MethodDelete, Path: "/v2/agents/" + client.Seg(id), Query: q}, &del)
	if client.IsNotFound(err) {
		return
	}
	if err != nil {
		apiError(&resp.Diagnostics, "Deleting agent "+strOf(state["key"]), err)
		return
	}
	if err := waitAgentDeleted(ctx, r.client, id, del); err != nil {
		resp.Diagnostics.AddError("Deleting agent "+strOf(state["key"]), err.Error())
	}
}

// waitAgentDeleted polls `GET /v2/agents/:id/deletion` until the deletion the DELETE started is `deleted`.
func waitAgentDeleted(ctx context.Context, c *client.Client, id string, first map[string]any) error {
	ctx, cancel := context.WithTimeout(ctx, agentDeletionTimeout)
	defer cancel()
	status, _ := first["status"].(string)
	wait := 500 * time.Millisecond
	for status != "deleted" {
		if status == "failed" {
			return fmt.Errorf("camelRun reports the agent's deletion failed: %v (destroy again to retry it)", first["error"])
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("the agent's deletion did not finish within %s (last status %q); it continues in camelRun: "+
				"check GET /v2/agents/%s/deletion", agentDeletionTimeout, status, id)
		case <-time.After(wait):
		}
		if wait < 5*time.Second {
			wait *= 2
		}
		first = nil
		if err := c.Get(ctx, "/v2/agents/"+client.Seg(id)+"/deletion", nil, &first); err != nil {
			if client.IsNotFound(err) {
				return nil
			}
			return err
		}
		status, _ = first["status"].(string)
	}
	return nil
}

func (r *agentResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	s := agentSchema()
	api, err := r.get(ctx, req.ID)
	if err != nil {
		apiError(&resp.Diagnostics, "Importing agent "+req.ID, err)
		return
	}
	storeState(ctx, s, agentState(s, api, nil), &resp.State.Raw, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("keep_repo_on_destroy"), false)...)
}
