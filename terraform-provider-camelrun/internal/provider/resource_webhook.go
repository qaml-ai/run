package provider

import (
	"context"
	"net/http"

	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/listplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

var _ resource.ResourceWithImportState = (*webhookResource)(nil)

type webhookResource struct{ base }

// NewWebhookResource is camelrun_webhook: an account webhook endpoint (`POST /v2/webhooks`).
func NewWebhookResource() resource.Resource { return &webhookResource{} }

func (r *webhookResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_webhook"
}

func webhookSchema() schema.Schema {
	return schema.Schema{
		MarkdownDescription: "A webhook endpoint for the account's events (`POST /v2/webhooks`), signed with HMAC-SHA256 in " +
			"`X-CamelRun-Signature`. `url`, `events` and `enabled` change in place; the API can't change a secret, so a new " +
			"`secret_wo_version` replaces the webhook.\n\nImport by id: `terraform import camelrun_webhook.x wh_...` (the " +
			"secret can't be read back).",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				MarkdownDescription: "The webhook's id (`wh_...`).", Computed: true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"url": schema.StringAttribute{MarkdownDescription: "The https URL events are POSTed to.", Required: true},
			"events": schema.ListAttribute{
				MarkdownDescription: "Event types it gets; left out, every type except opt-in ones (`*`). `usage.tool_recorded`, `repo.checkpoint`, `repo.forked` and `repo.restored` are opt-in.",
				ElementType:         types.StringType, Optional: true, Computed: true,
				PlanModifiers: []planmodifier.List{listplanmodifier.UseStateForUnknown()},
			},
			"enabled": schema.BoolAttribute{
				MarkdownDescription: "`false` pauses deliveries (default true).", Optional: true, Computed: true,
				Default: booldefault.StaticBool(true),
			},
			"secret_wo": schema.StringAttribute{
				MarkdownDescription: "Write-only. The signing secret (a `whsec_` secret's base64 is decoded as the key). Never " +
					"stored in state. Left out, camelRun generates one and returns it once, in `signing_secret`.",
				Optional: true, WriteOnly: true, Sensitive: true,
			},
			"secret_wo_version": schema.Int64Attribute{
				MarkdownDescription: "Change it to replace the webhook with one signed by the current `secret_wo`.",
				Optional:            true,
				PlanModifiers:       []planmodifier.Int64{int64planmodifier.RequiresReplace()},
			},
			"signing_secret": schema.StringAttribute{
				MarkdownDescription: "The secret camelRun generated when `secret_wo` was not given (null otherwise, and after an import).",
				Computed:            true, Sensitive: true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"created_at": schema.Int64Attribute{
				MarkdownDescription: "Creation time (Unix ms).", Computed: true,
				PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *webhookResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = webhookSchema()
}

// find reads the webhook from `GET /v2/webhooks` (the API has no single-webhook read).
func (r *webhookResource) find(ctx context.Context, id string, diags *diag.Diagnostics) map[string]any {
	var list struct {
		Webhooks []map[string]any `json:"webhooks"`
	}
	if err := r.client.Get(ctx, "/v2/webhooks", nil, &list); err != nil {
		apiError(diags, "Reading webhooks", err)
		return nil
	}
	for _, w := range list.Webhooks {
		if w["id"] == id {
			return w
		}
	}
	return nil
}

func webhookState(s schema.Schema, api map[string]any, prior values) values {
	attrTypes := s.Type().(basetypes.ObjectType).AttrTypes
	out := values{}
	for _, name := range []string{"id", "url", "events", "enabled", "created_at"} {
		out[name] = fromAPI(api[camel(name)], attrTypes[name], prior[name])
	}
	out["secret_wo_version"] = types.Int64Null()
	out["signing_secret"] = types.StringNull()
	if prior != nil {
		if prior["secret_wo_version"] != nil {
			out["secret_wo_version"] = prior["secret_wo_version"]
		}
		if known(prior["signing_secret"]) {
			out["signing_secret"] = prior["signing_secret"]
		}
	}
	clearWriteOnly(s, out)
	return out
}

func (r *webhookResource) store(ctx context.Context, s schema.Schema, st values, into *tftypesValue, diags *diag.Diagnostics) {
	raw, d := encode(ctx, s, st)
	if !addDiags(diags, d) {
		*into = raw
	}
}

func (r *webhookResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	s := webhookSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	config, d := readValues(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	body := map[string]any{"url": strOf(plan["url"])}
	if x, ok := toAPI(plan["events"]); ok {
		body["events"] = x
	}
	secretGiven := known(config["secret_wo"])
	if secretGiven {
		body["secret"] = strOf(config["secret_wo"])
	}
	var out map[string]any
	status, err := r.client.Do(ctx, client.Request{Method: http.MethodPost, Path: "/v2/webhooks", Body: body}, &out)
	if err != nil {
		apiError(&resp.Diagnostics, "Creating webhook", err)
		return
	}
	id, _ := out["id"].(string)
	if status == http.StatusOK {
		// POST /v2/webhooks returns an enabled webhook with the same URL and events (200) instead of adding one. The
		// client never retries a create that timed out, so this webhook was made outside this resource: adopting it
		// would pause it (enabled = false) or delete it on destroy without saying so.
		resp.Diagnostics.AddError("Creating webhook", webhookExistsMessage(id))
		return
	}
	if !boolOf(plan["enabled"]) {
		if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPatch, Path: "/v2/webhooks/" + client.Seg(id), Body: map[string]any{"enabled": false}}, &out); err != nil {
			apiError(&resp.Diagnostics, "Pausing webhook "+id, err)
		}
	}
	plan["signing_secret"] = types.StringNull()
	if sec, ok := out["secret"].(string); ok && !secretGiven {
		plan["signing_secret"] = types.StringValue(sec)
	}
	api := r.find(ctx, id, &resp.Diagnostics)
	if api == nil {
		if !resp.Diagnostics.HasError() {
			resp.Diagnostics.AddError("Creating webhook", "webhook "+id+" was created but is not listed")
		}
		return
	}
	r.store(ctx, s, webhookState(s, api, plan), &resp.State.Raw, &resp.Diagnostics)
}

func (r *webhookResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	s := webhookSchema()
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
	r.store(ctx, s, webhookState(s, api, state), &resp.State.Raw, &resp.Diagnostics)
}

func (r *webhookResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	s := webhookSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	id := strOf(state["id"])
	body := map[string]any{"url": strOf(plan["url"]), "enabled": boolOf(plan["enabled"])}
	if x, ok := toAPI(plan["events"]); ok {
		body["events"] = x
	}
	var out map[string]any
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPatch, Path: "/v2/webhooks/" + client.Seg(id), Body: body}, &out); err != nil {
		apiError(&resp.Diagnostics, "Updating webhook "+id, err)
		return
	}
	plan["signing_secret"] = state["signing_secret"]
	r.store(ctx, s, webhookState(s, out, plan), &resp.State.Raw, &resp.Diagnostics)
}

func (r *webhookResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	s := webhookSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	id := strOf(state["id"])
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodDelete, Path: "/v2/webhooks/" + client.Seg(id)}, nil); err != nil && !client.IsNotFound(err) {
		apiError(&resp.Diagnostics, "Deleting webhook "+id, err)
	}
}

func (r *webhookResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	s := webhookSchema()
	api := r.find(ctx, req.ID, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if api == nil {
		resp.Diagnostics.AddError("Importing webhook", "no webhook has the id "+req.ID)
		return
	}
	r.store(ctx, s, webhookState(s, api, nil), &resp.State.Raw, &resp.Diagnostics)
}

func webhookExistsMessage(id string) string {
	return "webhook " + id + " already sends these events to this URL. To manage it here, import it: " +
		"terraform import <resource address> " + id + ". Otherwise change url or events."
}
