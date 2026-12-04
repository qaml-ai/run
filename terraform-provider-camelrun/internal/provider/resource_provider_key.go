package provider

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework-jsontypes/jsontypes"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

var _ resource.ResourceWithImportState = (*providerKeyResource)(nil)

type providerKeyResource struct{ base }

// NewProviderKeyResource is camelrun_provider_key: a sealed provider record (`PUT /v2/providers/:provider`).
func NewProviderKeyResource() resource.Resource { return &providerKeyResource{} }

func (r *providerKeyResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_provider_key"
}

func providerKeySchema() schema.Schema {
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	return schema.Schema{
		MarkdownDescription: "The account's own key for a provider, sealed by camelRun (`PUT /v2/providers/:provider`, or " +
			"`/v2/key-scopes/:scope/providers/:provider` with `key_scope`): a model provider (`anthropic`, `openai`, " +
			"`openrouter`, `azure`, ...; runs on it are billed by the provider, not camelRun), a `web_search` provider " +
			"(`exa`, `brave`, `parallel`), the account's own browser (`cdp`) or a browser credential " +
			"(`browser-credential-<name>`). The key and headers are write-only: never stored in state, and sent on every " +
			"change (the API replaces the record whole), so keep them in the configuration. Change `credentials_wo_version` " +
			"to rotate them.\n\nImport with `<provider>` or `<key scope>/<provider>`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				MarkdownDescription: "`<provider>`, or `<key_scope>/<provider>`.", Computed: true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"provider_name": schema.StringAttribute{
				MarkdownDescription: "The provider id (`anthropic`, `openrouter`, `exa`, `cdp`, `browser-credential-<name>`, ...). " +
					"Changing it replaces the record. (`provider` is a Terraform meta-argument, hence the name.)",
				Required: true, PlanModifiers: replace,
			},
			"key_scope": schema.StringAttribute{
				MarkdownDescription: "A key scope (1-100 characters) to hold the record in, instead of the account. Agents with " +
					"that `key_scope` use only the scope's records.",
				Optional: true, PlanModifiers: replace,
			},
			"api_key_wo": schema.StringAttribute{
				MarkdownDescription: "Write-only. The API key (for `browser-credential-*`, cookies as a `Cookie` header value). " +
					"`api_key_wo` or `headers_wo` is required, except for `cdp`.",
				Optional: true, WriteOnly: true, Sensitive: true,
			},
			"headers_wo": schema.MapAttribute{
				MarkdownDescription: "Write-only. Headers sent with every request to the provider.",
				ElementType:         types.StringType, Optional: true, WriteOnly: true, Sensitive: true,
			},
			"credentials_wo_version": schema.Int64Attribute{
				MarkdownDescription: "Change it to send a new `api_key_wo` / `headers_wo` when nothing else changed.",
				Optional:            true,
			},
			"base_url": schema.StringAttribute{
				MarkdownDescription: "The provider's endpoint, when not the default (an Azure resource, a gateway, the `cdp` " +
					"DevTools WebSocket URL, a credential's exact origin). Listed by the API: keep tokens out of it.",
				Optional: true,
			},
			"api_style": schema.StringAttribute{
				MarkdownDescription: "The wire protocol of a custom endpoint: `openai-chat`, `openai-responses`, `openai-codex`, `anthropic` or `gemini`.",
				Optional:            true,
			},
			"model_aliases": schema.MapAttribute{
				MarkdownDescription: "Model ids mapped to upstream model or deployment names (an Azure deployment).",
				ElementType:         types.StringType, Optional: true,
			},
			"models": schema.StringAttribute{
				MarkdownDescription: "Declared models the catalog lacks, as JSON: `{ \"<model id>\": { contextWindow, maxTokens, input?, reasoning? } }`.",
				CustomType:          jsontypes.NormalizedType{}, Optional: true,
			},
			"updated_at": schema.Int64Attribute{MarkdownDescription: "Last change (Unix ms).", Computed: true},
		},
	}
}

func (r *providerKeyResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = providerKeySchema()
}

func providerRecordPath(scope, provider string) string {
	if scope != "" {
		return "/v2/key-scopes/" + client.Seg(scope) + "/providers/" + client.Seg(provider)
	}
	return "/v2/providers/" + client.Seg(provider)
}

func (r *providerKeyResource) find(ctx context.Context, scope, provider string, diags *diag.Diagnostics) map[string]any {
	var list struct {
		Providers []map[string]any `json:"providers"`
	}
	p := "/v2/providers"
	if scope != "" {
		p = "/v2/key-scopes/" + client.Seg(scope) + "/providers"
	}
	if err := r.client.Get(ctx, p, url.Values{}, &list); err != nil {
		apiError(diags, "Reading provider keys", err)
		return nil
	}
	for _, rec := range list.Providers {
		if name, _ := rec["provider"].(string); strings.EqualFold(name, provider) {
			return rec
		}
	}
	return nil
}

func providerKeyState(s schema.Schema, scope string, api map[string]any, prior values) values {
	attrTypes := s.Type().(basetypes.ObjectType).AttrTypes
	p := func(n string) attr.Value {
		if prior == nil {
			return nil
		}
		return prior[n]
	}
	out := values{}
	for _, n := range []string{"base_url", "api_style", "model_aliases", "models", "updated_at"} {
		out[n] = fromAPI(api[camel(n)], attrTypes[n], p(n))
	}
	out["provider_name"] = fromAPI(api["provider"], types.StringType, p("provider_name"))
	provider := strOf(out["provider_name"])
	out["id"] = types.StringValue(provider)
	out["key_scope"] = types.StringNull()
	if scope != "" {
		out["id"] = types.StringValue(scope + "/" + provider)
		out["key_scope"] = types.StringValue(scope)
	}
	out["credentials_wo_version"] = types.Int64Null()
	if v := p("credentials_wo_version"); v != nil && !v.IsUnknown() {
		out["credentials_wo_version"] = v
	}
	clearWriteOnly(s, out)
	return out
}

func (r *providerKeyResource) put(ctx context.Context, s schema.Schema, plan, config values, diags *diag.Diagnostics) bool {
	body := map[string]any{}
	if known(config["api_key_wo"]) {
		body["apiKey"] = strOf(config["api_key_wo"])
	}
	if h := stringMapOf(config["headers_wo"]); h != nil {
		body["headers"] = h
	}
	for _, n := range []string{"base_url", "api_style", "model_aliases", "models"} {
		if x, ok := toAPI(plan[n]); ok {
			body[camel(n)] = x
		}
	}
	provider := strings.ToLower(strOf(plan["provider_name"]))
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPut, Path: providerRecordPath(strOf(plan["key_scope"]), provider), Body: body}, nil); err != nil {
		apiError(diags, "Saving provider key "+provider, err)
		return false
	}
	return true
}

func (r *providerKeyResource) finish(ctx context.Context, s schema.Schema, plan values, into *tftypesValue, diags *diag.Diagnostics) {
	scope := strOf(plan["key_scope"])
	api := r.find(ctx, scope, strOf(plan["provider_name"]), diags)
	if diags.HasError() {
		return
	}
	if api == nil {
		diags.AddError("Provider key not found", "provider key "+strOf(plan["provider_name"])+" was saved but is not listed")
		return
	}
	st := providerKeyState(s, scope, api, plan)
	// The API stores the provider id lowercased; keep the configuration's spelling.
	if strings.EqualFold(strOf(plan["provider_name"]), strOf(st["provider_name"])) {
		st["provider_name"] = plan["provider_name"]
	}
	raw, d := encode(ctx, s, st)
	if !addDiags(diags, d) {
		*into = raw
	}
}

func (r *providerKeyResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	s := providerKeySchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	config, d := readValues(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, d) || !r.put(ctx, s, plan, config, &resp.Diagnostics) {
		return
	}
	r.finish(ctx, s, plan, &resp.State.Raw, &resp.Diagnostics)
}

func (r *providerKeyResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	s := providerKeySchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	scope := strOf(state["key_scope"])
	api := r.find(ctx, scope, strOf(state["provider_name"]), &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if api == nil {
		resp.State.RemoveResource(ctx)
		return
	}
	st := providerKeyState(s, scope, api, state)
	if strings.EqualFold(strOf(state["provider_name"]), strOf(st["provider_name"])) {
		st["provider_name"] = state["provider_name"]
	}
	raw, d := encode(ctx, s, st)
	if !addDiags(&resp.Diagnostics, d) {
		resp.State.Raw = raw
	}
}

func (r *providerKeyResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	s := providerKeySchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	config, d := readValues(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, d) || !r.put(ctx, s, plan, config, &resp.Diagnostics) {
		return
	}
	r.finish(ctx, s, plan, &resp.State.Raw, &resp.Diagnostics)
}

func (r *providerKeyResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	s := providerKeySchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	provider := strings.ToLower(strOf(state["provider_name"]))
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodDelete, Path: providerRecordPath(strOf(state["key_scope"]), provider)}, nil); err != nil && !client.IsNotFound(err) {
		apiError(&resp.Diagnostics, "Deleting provider key "+provider, err)
	}
}

func (r *providerKeyResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	s := providerKeySchema()
	scope, provider := "", req.ID
	if i := strings.LastIndex(req.ID, "/"); i >= 0 {
		scope, provider = req.ID[:i], req.ID[i+1:]
	}
	api := r.find(ctx, scope, provider, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if api == nil {
		resp.Diagnostics.AddError("Importing provider key", "no provider key "+req.ID)
		return
	}
	raw, d := encode(ctx, s, providerKeyState(s, scope, api, nil))
	if !addDiags(&resp.Diagnostics, d) {
		resp.State.Raw = raw
	}
}
