package provider

import (
	"context"
	"net/http"

	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/listplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

var _ resource.ResourceWithImportState = (*tokenResource)(nil)

type tokenResource struct{ base }

// NewTokenResource is camelrun_token: an account API key (`POST /v2/tokens`).
func NewTokenResource() resource.Resource { return &tokenResource{} }

func (r *tokenResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_token"
}

func tokenSchema() schema.Schema {
	keep := []planmodifier.String{stringplanmodifier.UseStateForUnknown()}
	return schema.Schema{
		MarkdownDescription: "An API key for the account, optionally scoped (`POST /v2/tokens`). The secret (`token`) is " +
			"returned once, when the key is made: it is kept in state (sensitive) and can't be read back, so an imported " +
			"key has none. Keys can't be changed: a new `name` or `scopes` makes a new key and revokes the old one. " +
			"The key the provider itself uses can't be revoked through it (`409 cannot_revoke_active_key`).\n\n" +
			"Agent tokens (`agt_tok_...`, one agent only) are `camelrun_agent.agent_token`.\n\nImport by id: " +
			"`terraform import camelrun_token.x <id>`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{MarkdownDescription: "The key's id.", Computed: true, PlanModifiers: keep},
			"name": schema.StringAttribute{
				MarkdownDescription: "The key's name (not `console-session` or `scan-login-session`).", Required: true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"scopes": schema.ListAttribute{
				MarkdownDescription: "Scopes, such as `agent:*`, `agent:run`, `repo:read`, `billing:read`, `tokens:write`. " +
					"Left out, full access (`*`). A scoped key can only mint scopes it holds.",
				ElementType: types.StringType, Optional: true, Computed: true,
				PlanModifiers: []planmodifier.List{listplanmodifier.RequiresReplaceIfConfigured(), listplanmodifier.UseStateForUnknown()},
			},
			"token": schema.StringAttribute{
				MarkdownDescription: "The secret (`cr_live_...`), returned only when the key is made.",
				Computed:            true, Sensitive: true, PlanModifiers: keep,
			},
			"prefix": schema.StringAttribute{MarkdownDescription: "The key's visible prefix.", Computed: true, PlanModifiers: keep},
			"created_at": schema.Int64Attribute{
				MarkdownDescription: "Creation time (Unix ms).", Computed: true,
				PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *tokenResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = tokenSchema()
}

func (r *tokenResource) find(ctx context.Context, id string, diags *diag.Diagnostics) map[string]any {
	var list struct {
		Tokens []map[string]any `json:"tokens"`
	}
	if err := r.client.Get(ctx, "/v2/tokens", nil, &list); err != nil {
		apiError(diags, "Reading API keys", err)
		return nil
	}
	for _, t := range list.Tokens {
		if t["id"] == id {
			return t
		}
	}
	return nil
}

func tokenState(s schema.Schema, api map[string]any, prior values) values {
	attrTypes := s.Type().(basetypes.ObjectType).AttrTypes
	out := values{}
	for _, name := range []string{"id", "name", "scopes", "prefix", "created_at"} {
		out[name] = fromAPI(api[camel(name)], attrTypes[name], prior[name])
	}
	out["token"] = types.StringNull()
	if prior != nil && known(prior["token"]) {
		out["token"] = prior["token"]
	}
	return out
}

func (r *tokenResource) store(ctx context.Context, s schema.Schema, st values, into *tftypesValue, diags *diag.Diagnostics) {
	raw, d := encode(ctx, s, st)
	if !addDiags(diags, d) {
		*into = raw
	}
}

func (r *tokenResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	s := tokenSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	body := map[string]any{"name": strOf(plan["name"])}
	if x, ok := toAPI(plan["scopes"]); ok {
		body["scopes"] = x
	}
	var out map[string]any
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPost, Path: "/v2/tokens", Body: body}, &out); err != nil {
		apiError(&resp.Diagnostics, "Creating API key "+strOf(plan["name"]), err)
		return
	}
	if tok, ok := out["token"].(string); ok {
		plan["token"] = types.StringValue(tok)
	}
	r.store(ctx, s, tokenState(s, out, plan), &resp.State.Raw, &resp.Diagnostics)
}

func (r *tokenResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	s := tokenSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	api := r.find(ctx, strOf(state["id"]), &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if api == nil {
		resp.State.RemoveResource(ctx)
		return
	}
	r.store(ctx, s, tokenState(s, api, state), &resp.State.Raw, &resp.Diagnostics)
}

// Update has nothing to send: every configurable attribute replaces the key.
func (r *tokenResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	resp.State.Raw = req.Plan.Raw
}

func (r *tokenResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	s := tokenSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	id := strOf(state["id"])
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodDelete, Path: "/v2/tokens/" + client.Seg(id)}, nil); err != nil && !client.IsNotFound(err) {
		apiError(&resp.Diagnostics, "Revoking API key "+strOf(state["name"]), err)
	}
}

func (r *tokenResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	s := tokenSchema()
	api := r.find(ctx, req.ID, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if api == nil {
		resp.Diagnostics.AddError("Importing API key", "no API key has the id "+req.ID)
		return
	}
	r.store(ctx, s, tokenState(s, api, nil), &resp.State.Raw, &resp.Diagnostics)
}
