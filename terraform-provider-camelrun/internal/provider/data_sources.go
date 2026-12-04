package provider

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"

	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/datasource/schema"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"
	"github.com/hashicorp/terraform-plugin-go/tftypes"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

// Data sources read with the same generic conversion as the resources (convert.go), on the datasource schema.

func dsRead(ctx context.Context, s schema.Schema, raw tftypes.Value) (values, diag.Diagnostics) {
	var diags diag.Diagnostics
	v, err := s.Type().ValueFromTerraform(ctx, raw)
	if err != nil {
		diags.AddError("Reading Terraform data", err.Error())
		return nil, diags
	}
	out := values{}
	for k, a := range v.(basetypes.ObjectValue).Attributes() {
		out[k] = a
	}
	return out, diags
}

func dsEncode(ctx context.Context, s schema.Schema, vals values, into *tftypes.Value, diags *diag.Diagnostics) {
	objType := s.Type().(basetypes.ObjectType)
	attrs := map[string]attr.Value{}
	for name, t := range objType.AttrTypes {
		if v, ok := vals[name]; ok && v != nil {
			attrs[name] = v
		} else {
			attrs[name] = nullOf(t)
		}
	}
	obj, d := types.ObjectValue(objType.AttrTypes, attrs)
	if addDiags(diags, d) {
		return
	}
	raw, err := obj.ToTerraformValue(ctx)
	if err != nil {
		diags.AddError("Writing Terraform data", err.Error())
		return
	}
	*into = raw
}

// fill sets each attribute of attrTypes not already in vals from the API object, by camelCase name.
func fill(vals values, attrTypes map[string]attr.Type, api map[string]any) {
	for name, t := range attrTypes {
		if _, done := vals[name]; done {
			continue
		}
		vals[name] = fromAPI(api[camel(name)], t, nil)
	}
}

func attrTypesOf(s schema.Schema) map[string]attr.Type {
	return s.Type().(basetypes.ObjectType).AttrTypes
}

// ---- camelrun_account ----

type accountDataSource struct{ dataBase }

// NewAccountDataSource is camelrun_account: `GET /v2/me`.
func NewAccountDataSource() datasource.DataSource { return &accountDataSource{} }

func (d *accountDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_account"
}

func accountSchema() schema.Schema {
	str := func(desc string) schema.StringAttribute {
		return schema.StringAttribute{MarkdownDescription: desc, Computed: true}
	}
	return schema.Schema{
		MarkdownDescription: "The account the provider's API key belongs to (`GET /v2/me`).",
		Attributes: map[string]schema.Attribute{
			"id":                     str("The account (tenant) id."),
			"tenant_id":              str("The account (tenant) id."),
			"name":                   str("The account's name."),
			"tier":                   str("The account's tier."),
			"balance_usd":            schema.Float64Attribute{MarkdownDescription: "Credit balance in USD.", Computed: true},
			"busy_agents_active":     schema.Int64Attribute{MarkdownDescription: "Agents running now.", Computed: true},
			"busy_agents_limit":      schema.Int64Attribute{MarkdownDescription: "Agents that may run at once.", Computed: true},
			"starter_credit_usd":     schema.Float64Attribute{MarkdownDescription: "Starter credit left, in USD.", Computed: true},
			"starter_credit_model":   str("The model starter credit pays for."),
			"default_model":          str("What an agent that follows the default runs on now."),
			"account_default_model":  str("The account default as set (null when none)."),
			"platform_default_model": str("The platform's default model."),
		},
	}
}

func (d *accountDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = accountSchema()
}

func (d *accountDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	s := accountSchema()
	var me map[string]any
	if err := d.client.Get(ctx, "/v2/me", nil, &me); err != nil {
		apiError(&resp.Diagnostics, "Reading the account", err)
		return
	}
	vals := values{"id": fromAPI(me["tenantId"], types.StringType, nil)}
	if busy, ok := me["busyAgents"].(map[string]any); ok {
		vals["busy_agents_active"] = fromAPI(busy["active"], types.Int64Type, nil)
		vals["busy_agents_limit"] = fromAPI(busy["limit"], types.Int64Type, nil)
	}
	fill(vals, attrTypesOf(s), me)
	dsEncode(ctx, s, vals, &resp.State.Raw, &resp.Diagnostics)
}

// ---- camelrun_agent / camelrun_agents ----

var agentRowAttrs = map[string]schema.Attribute{
	"id":              schema.StringAttribute{MarkdownDescription: "The agent's id.", Computed: true},
	"key":             schema.StringAttribute{MarkdownDescription: "The agent's key.", Computed: true},
	"model":           schema.StringAttribute{MarkdownDescription: "Its model (`camelrun/default` when it follows the default).", Computed: true},
	"effective_model": schema.StringAttribute{MarkdownDescription: "The concrete model it runs on now.", Computed: true},
	"key_scope":       schema.StringAttribute{MarkdownDescription: "Its model key scope.", Computed: true},
	"repo_id":         schema.StringAttribute{MarkdownDescription: "Its workspace repo.", Computed: true},
	"branch":          schema.StringAttribute{MarkdownDescription: "Its workspace branch.", Computed: true},
	"definition":      schema.StringAttribute{MarkdownDescription: "The definition it was made from.", Computed: true},
	"running":         schema.BoolAttribute{MarkdownDescription: "Whether it holds a concurrency slot now.", Computed: true},
	"created_at":      schema.Int64Attribute{MarkdownDescription: "Creation time (Unix ms).", Computed: true},
	"updated_at":      schema.Int64Attribute{MarkdownDescription: "Last change (Unix ms).", Computed: true},
}

type agentDataSource struct{ dataBase }

// NewAgentDataSource is camelrun_agent: one agent (`GET /v2/agents/:idOrKey`).
func NewAgentDataSource() datasource.DataSource { return &agentDataSource{} }

func (d *agentDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_agent"
}

func agentDataSchema() schema.Schema {
	return schema.Schema{
		MarkdownDescription: "One agent, by key or id (`GET /v2/agents/:idOrKey`). `config_json` is the whole configuration " +
			"as the API returns it (header values masked).",
		Attributes: map[string]schema.Attribute{
			"id_or_key":    schema.StringAttribute{MarkdownDescription: "The agent's key or id.", Required: true},
			"id":           agentRowAttrs["id"],
			"key":          agentRowAttrs["key"],
			"model":        agentRowAttrs["model"],
			"key_scope":    agentRowAttrs["key_scope"],
			"repo_id":      agentRowAttrs["repo_id"],
			"branch":       agentRowAttrs["branch"],
			"definition":   agentRowAttrs["definition"],
			"instructions": schema.StringAttribute{MarkdownDescription: "Its instructions.", Computed: true},
			"builtins":     schema.ListAttribute{MarkdownDescription: "Its builtin tool suites.", ElementType: types.StringType, Computed: true},
			"status":       schema.StringAttribute{MarkdownDescription: "`running` or `idle`.", Computed: true},
			"config_json":  schema.StringAttribute{MarkdownDescription: "The agent as `GET /v2/agents/:idOrKey` returns it, as JSON.", Computed: true},
		},
	}
}

func (d *agentDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = agentDataSchema()
}

func (d *agentDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	s := agentDataSchema()
	in, diags := dsRead(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, diags) {
		return
	}
	idOrKey := strOf(in["id_or_key"])
	var api map[string]any
	if err := d.client.Get(ctx, "/v2/agents/"+client.Seg(idOrKey), nil, &api); err != nil {
		apiError(&resp.Diagnostics, "Reading agent "+idOrKey, err)
		return
	}
	b, _ := json.Marshal(api)
	vals := values{"id_or_key": in["id_or_key"], "config_json": types.StringValue(string(b))}
	fill(vals, attrTypesOf(s), api)
	dsEncode(ctx, s, vals, &resp.State.Raw, &resp.Diagnostics)
}

type agentsDataSource struct{ dataBase }

// NewAgentsDataSource is camelrun_agents: every agent of the account, optionally filtered (`GET /v2/agents`, paged).
func NewAgentsDataSource() datasource.DataSource { return &agentsDataSource{} }

func (d *agentsDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_agents"
}

func agentsDataSchema() schema.Schema {
	return schema.Schema{
		MarkdownDescription: "The account's agents (`GET /v2/agents`, every page, in id order).",
		Attributes: map[string]schema.Attribute{
			"prefix":     schema.StringAttribute{MarkdownDescription: "Only agents whose key (ignoring case) or id starts with this.", Optional: true},
			"definition": schema.StringAttribute{MarkdownDescription: "Only agents made from this definition.", Optional: true},
			"total":      schema.Int64Attribute{MarkdownDescription: "How many agents match.", Computed: true},
			"agents": schema.ListNestedAttribute{
				MarkdownDescription: "The agents.", Computed: true,
				NestedObject: schema.NestedAttributeObject{Attributes: agentRowAttrs},
			},
		},
	}
}

func (d *agentsDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = agentsDataSchema()
}

func (d *agentsDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	s := agentsDataSchema()
	in, diags := dsRead(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, diags) {
		return
	}
	rowType := attrTypesOf(s)["agents"].(basetypes.ListType).ElemType.(basetypes.ObjectType)
	var rows []attr.Value
	var total any
	cursor := ""
	for page := 0; page < 10000; page++ {
		q := url.Values{"limit": {"200"}, "order": {"id"}}
		if p := strOf(in["prefix"]); p != "" {
			q.Set("prefix", p)
		}
		if def := strOf(in["definition"]); def != "" {
			q.Set("definitionId", def)
		}
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		var out struct {
			Agents     []map[string]any `json:"agents"`
			NextCursor *string          `json:"nextCursor"`
			Total      any              `json:"total"`
		}
		if err := d.client.Get(ctx, "/v2/agents", q, &out); err != nil {
			apiError(&resp.Diagnostics, "Listing agents", err)
			return
		}
		total = out.Total
		for _, a := range out.Agents {
			rows = append(rows, fromAPI(a, rowType, nil))
		}
		if out.NextCursor == nil || *out.NextCursor == "" {
			break
		}
		cursor = *out.NextCursor
	}
	vals := values{
		"prefix": in["prefix"], "definition": in["definition"],
		"total":  fromAPI(total, types.Int64Type, nil),
		"agents": types.ListValueMust(rowType, rows),
	}
	if !known(vals["total"]) {
		vals["total"] = types.Int64Value(int64(len(rows)))
	}
	dsEncode(ctx, s, vals, &resp.State.Raw, &resp.Diagnostics)
}

// ---- camelrun_model / camelrun_models ----

var modelAttrs = map[string]schema.Attribute{
	"id":                 schema.StringAttribute{MarkdownDescription: "The model id (`provider/model`).", Computed: true},
	"provider_name":      schema.StringAttribute{MarkdownDescription: "The provider (`anthropic`, `openrouter`, ...).", Computed: true},
	"model_id":           schema.StringAttribute{MarkdownDescription: "The provider's model id.", Computed: true},
	"reasoning":          schema.BoolAttribute{MarkdownDescription: "Whether it reasons.", Computed: true},
	"context_window":     schema.Int64Attribute{MarkdownDescription: "Context window, in tokens.", Computed: true},
	"max_tokens":         schema.Int64Attribute{MarkdownDescription: "Maximum output tokens.", Computed: true},
	"input":              schema.ListAttribute{MarkdownDescription: "Input kinds (`text`, `image`).", ElementType: types.StringType, Computed: true},
	"available":          schema.BoolAttribute{MarkdownDescription: "Whether the account can run it.", Computed: true},
	"unavailable_reason": schema.StringAttribute{MarkdownDescription: "Why it can't, when it can't.", Computed: true},
	"replacement":        schema.StringAttribute{MarkdownDescription: "For a retired model: the model to use.", Computed: true},
	"cost_json":          schema.StringAttribute{MarkdownDescription: "Its price per million tokens, as JSON.", Computed: true},
}

func modelValue(m map[string]any, t basetypes.ObjectType) attr.Value {
	m = copyMap(m)
	m["providerName"] = m["provider"]
	if c, ok := m["cost"]; ok && c != nil {
		b, _ := json.Marshal(c)
		m["costJson"] = string(b)
	}
	return fromAPI(m, t, nil)
}

func (b *dataBase) listModels(ctx context.Context, provider string, includeUnavailable bool, diags *diag.Diagnostics) []map[string]any {
	q := url.Values{}
	if provider != "" {
		q.Set("provider", provider)
	}
	if includeUnavailable {
		q.Set("include", "unavailable")
	}
	var raw json.RawMessage
	if err := b.client.Get(ctx, "/v2/models", q, &raw); err != nil {
		apiError(diags, "Listing models", err)
		return nil
	}
	// An array, or (in some versions) { models: [...] }.
	var list []map[string]any
	if json.Unmarshal(raw, &list) != nil {
		var wrapped struct {
			Models []map[string]any `json:"models"`
		}
		if err := json.Unmarshal(raw, &wrapped); err != nil {
			diags.AddError("Listing models", "unexpected answer from GET /v2/models: "+err.Error())
			return nil
		}
		list = wrapped.Models
	}
	return list
}

type modelDataSource struct{ dataBase }

// NewModelDataSource is camelrun_model: one model of `GET /v2/models`.
func NewModelDataSource() datasource.DataSource { return &modelDataSource{} }

func (d *modelDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_model"
}

func modelDataSchema() schema.Schema {
	attrs := map[string]schema.Attribute{}
	for k, v := range modelAttrs {
		attrs[k] = v
	}
	attrs["id"] = schema.StringAttribute{MarkdownDescription: "The model id (`provider/model`), as `GET /v2/models` lists it.", Required: true}
	return schema.Schema{
		MarkdownDescription: "One model of the catalog (`GET /v2/models?include=unavailable`), with whether the account can run it. " +
			"An id the catalog lacks is an error, never another model.",
		Attributes: attrs,
	}
}

func (d *modelDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = modelDataSchema()
}

func (d *modelDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	s := modelDataSchema()
	in, diags := dsRead(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, diags) {
		return
	}
	id := strOf(in["id"])
	list := d.listModels(ctx, "", true, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	for _, m := range list {
		if m["id"] == id {
			obj := modelValue(m, s.Type().(basetypes.ObjectType)).(basetypes.ObjectValue)
			vals := values{}
			for k, v := range obj.Attributes() {
				vals[k] = v
			}
			dsEncode(ctx, s, vals, &resp.State.Raw, &resp.Diagnostics)
			return
		}
	}
	resp.Diagnostics.AddError("Model not found", "GET /v2/models lists no model "+strconv.Quote(id))
}

type modelsDataSource struct{ dataBase }

// NewModelsDataSource is camelrun_models: the model catalog (`GET /v2/models`).
func NewModelsDataSource() datasource.DataSource { return &modelsDataSource{} }

func (d *modelsDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_models"
}

func modelsDataSchema() schema.Schema {
	return schema.Schema{
		MarkdownDescription: "The models the account can run (`GET /v2/models`), or every model of the catalog with `include_unavailable`.",
		Attributes: map[string]schema.Attribute{
			"provider_name":       schema.StringAttribute{MarkdownDescription: "Only this provider's models.", Optional: true},
			"include_unavailable": schema.BoolAttribute{MarkdownDescription: "Also list models the account can't run, with `unavailable_reason`.", Optional: true},
			"models": schema.ListNestedAttribute{
				MarkdownDescription: "The models.", Computed: true,
				NestedObject: schema.NestedAttributeObject{Attributes: modelAttrs},
			},
		},
	}
}

func (d *modelsDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = modelsDataSchema()
}

func (d *modelsDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	s := modelsDataSchema()
	in, diags := dsRead(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, diags) {
		return
	}
	list := d.listModels(ctx, strOf(in["provider_name"]), boolOf(in["include_unavailable"]), &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	rowType := attrTypesOf(s)["models"].(basetypes.ListType).ElemType.(basetypes.ObjectType)
	rows := make([]attr.Value, 0, len(list))
	for _, m := range list {
		rows = append(rows, modelValue(m, rowType))
	}
	vals := values{"provider_name": in["provider_name"], "include_unavailable": in["include_unavailable"], "models": types.ListValueMust(rowType, rows)}
	dsEncode(ctx, s, vals, &resp.State.Raw, &resp.Diagnostics)
}
