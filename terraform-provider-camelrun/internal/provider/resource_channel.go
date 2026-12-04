package provider

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/hashicorp/terraform-plugin-framework-jsontypes/jsontypes"
	"github.com/hashicorp/terraform-plugin-framework-validators/resourcevalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/objectplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

var (
	_ resource.ResourceWithImportState      = (*channelResource)(nil)
	_ resource.ResourceWithConfigValidators = (*channelResource)(nil)
)

type channelResource struct{ base }

// NewChannelResource is camelrun_channel: a Telegram, Slack, email or HTTP channel (`POST /v2/channels`).
func NewChannelResource() resource.Resource { return &channelResource{} }

func (r *channelResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_channel"
}

// channelReadable are the attributes the API returns for a channel (the rest are write-only or never stored).
var channelReadable = []string{
	"id", "kind", "name", "definition", "agent", "scope", "key_template", "access", "limits", "settings", "outbound_url",
	"webhook_settings", "status", "status_reason", "webhook_url", "adapter", "has_secret", "credentials", "address",
	"install_url", "created_at",
}

func channelSchema() schema.Schema {
	keep := []planmodifier.String{stringplanmodifier.UseStateForUnknown()}
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	return schema.Schema{
		MarkdownDescription: "A channel: Telegram, Slack (your own app), email (Cloudflare Email Service) or HTTP, " +
			"answered by agents made from a definition or by one existing agent (`POST /v2/channels`). Credentials and " +
			"signing secrets are write-only: never stored in state, sent again when their `_wo_version` changes. " +
			"`agent_config` is not returned by the API, so changes made outside Terraform are not detected.\n\n" +
			"Import by id: `terraform import camelrun_channel.x ch_...`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{MarkdownDescription: "The channel's id (`ch_...`).", Computed: true, PlanModifiers: keep},
			"kind": schema.StringAttribute{
				MarkdownDescription: "`telegram`, `slack`, `email`, `http`, or the legacy `slack-webhook` / `email-webhook`. Changing it replaces the channel.",
				Required:            true, PlanModifiers: replace,
				Validators: []validator.String{stringvalidator.OneOf("telegram", "slack", "email", "http", "slack-webhook", "email-webhook")},
			},
			"name": schema.StringAttribute{MarkdownDescription: "The channel's name.", Optional: true, Computed: true, PlanModifiers: keep},
			"definition": schema.StringAttribute{
				MarkdownDescription: "The definition agents of this channel are made from.", Optional: true,
			},
			"agent": schema.StringAttribute{
				MarkdownDescription: "An existing agent (id or key) every conversation goes to, instead of `definition` " +
					"(Telegram, Slack and email; owner-only or allowlist access). The API reports the agent's id.",
				Optional: true,
			},
			"agent_config": schema.StringAttribute{
				MarkdownDescription: "Agent configuration merged over the definition, as JSON (`jsonencode`), in the API's " +
					"camelCase (`{ builtins = [\"files\"], instructions = \"...\" }`). Not read back.",
				CustomType: jsontypes.NormalizedType{}, Optional: true,
			},
			"credentials_wo": schema.MapAttribute{
				MarkdownDescription: "Write-only. Telegram `{ botToken }`; Slack `{ botToken, signingSecret }` (may come later). " +
					"Checked with the platform when sent. Change `credentials_wo_version` to send new values.",
				ElementType: types.StringType, Optional: true, WriteOnly: true, Sensitive: true,
			},
			"credentials_wo_version": schema.Int64Attribute{
				MarkdownDescription: "Change it to send `credentials_wo` again.", Optional: true,
			},
			"secret_wo": schema.StringAttribute{
				MarkdownDescription: "Write-only. The signing secret of an `http` channel (or a legacy kind): inbound requests " +
					"are signed with it. Change `secret_wo_version` to replace it (http channels; the old secret stops working at once).",
				Optional: true, WriteOnly: true, Sensitive: true,
			},
			"secret_wo_version": schema.Int64Attribute{
				MarkdownDescription: "Change it to send `secret_wo` again.", Optional: true,
			},
			"scope": schema.StringAttribute{
				MarkdownDescription: "How conversations map to agents: `thread` (default), `chat`, `user`, `shared` or `key`.",
				Optional:            true, Computed: true, PlanModifiers: keep,
				Validators: []validator.String{stringvalidator.OneOf("thread", "chat", "user", "shared", "key")},
			},
			"key_template": schema.StringAttribute{
				MarkdownDescription: "With `scope = \"key\"`: the agent key template (`{conversation}`, `{thread}`, `{sender}`, `{channel}`).",
				Optional:            true, Computed: true, PlanModifiers: keep,
			},
			"access": schema.SingleNestedAttribute{
				MarkdownDescription: "Who may write: `owner` (default; set by pairing), `allowlist`, `workspace` (Slack and email) or `anyone`.",
				Optional:            true, Computed: true,
				PlanModifiers: []planmodifier.Object{objectplanmodifier.UseStateForUnknown()},
				Attributes: map[string]schema.Attribute{
					"mode":      leafString("`owner`, `allowlist`, `workspace` or `anyone`.", stringvalidator.OneOf("owner", "allowlist", "workspace", "anyone")),
					"allow":     leafStrings("Senders let in (platform ids, or email addresses)."),
					"approvers": leafStrings("Senders who approve tool calls."),
					"owner":     leafString("The paired owner's platform id."),
				},
			},
			"confirm_anyone": schema.BoolAttribute{
				MarkdownDescription: "Must be true with `access.mode = \"anyone\"` (the API's `access.confirm`). Not stored.",
				Optional:            true,
			},
			"shared_agent": schema.BoolAttribute{
				MarkdownDescription: "Must be true when named senders share an existing `agent` (the API's `access.sharedAgent`). Not stored.",
				Optional:            true,
			},
			"limits": schema.SingleNestedAttribute{
				MarkdownDescription: "Rate limits (defaults 10, 200, 1000, 100; email 3, 50, 500, 100).",
				Optional:            true, Computed: true,
				PlanModifiers: []planmodifier.Object{objectplanmodifier.UseStateForUnknown()},
				Attributes: map[string]schema.Attribute{
					"per_sender_per_minute": leafInt("Inbound messages per sender per minute."),
					"per_sender_per_day":    leafInt("Inbound messages per sender per day."),
					"per_channel_per_day":   leafInt("Turns the channel starts per day."),
					"proactive_per_day":     leafInt("Proactive `send_channel_message` sends per day."),
				},
			},
			"settings": schema.SingleNestedAttribute{
				MarkdownDescription: "Email channels: `address` (`<local>` or `<local>@<domain>`; can't change) and `from_name`.",
				Optional:            true, Computed: true,
				PlanModifiers: []planmodifier.Object{objectplanmodifier.UseStateForUnknown()},
				Attributes: map[string]schema.Attribute{
					"address":   leafString("The channel's address."),
					"from_name": leafString("The From name of replies."),
				},
			},
			"outbound_url": schema.StringAttribute{
				MarkdownDescription: "HTTP channels: replies are POSTed here, signed. Changing it replaces the channel.",
				Optional:            true, PlanModifiers: replace,
			},
			"webhook_settings": schema.SingleNestedAttribute{
				MarkdownDescription: "HTTP channels: how inbound requests are verified and read. Changing it replaces the channel.",
				Optional:            true, Computed: true,
				PlanModifiers: []planmodifier.Object{objectplanmodifier.RequiresReplaceIfConfigured(), objectplanmodifier.UseStateForUnknown()},
				Attributes: map[string]schema.Attribute{
					"signature_type":     leafString("`hmac-sha256` or `token`.", stringvalidator.OneOf("hmac-sha256", "token")),
					"signature_header":   leafString("The signature's header."),
					"signature_prefix":   leafString("A prefix before the signature (`sha256=`)."),
					"signature_encoding": leafString("`hex` or `base64`.", stringvalidator.OneOf("hex", "base64")),
					"prompt_prefix":      leafString("Text put before the payload."),
					"sender":             leafString("Where the sender is in the payload."),
					"id_header":          leafString("A delivery id header for deduplication."),
					"conversation_key":   leafString("Where the conversation key is in the payload."),
				},
			},
			"status": schema.StringAttribute{
				MarkdownDescription: "`active` or `disabled` (an http channel can't be disabled yet).",
				Optional:            true, Computed: true, PlanModifiers: keep,
				Validators: []validator.String{stringvalidator.OneOf("active", "disabled")},
			},
			"status_reason": schema.StringAttribute{MarkdownDescription: "Why it is disabled or pending.", Computed: true},
			"webhook_url":   schema.StringAttribute{MarkdownDescription: "The platform's inbound URL.", Computed: true, PlanModifiers: keep},
			"adapter":       schema.StringAttribute{MarkdownDescription: "The channel's adapter (absent on legacy channels).", Computed: true, PlanModifiers: keep},
			"has_secret":    schema.BoolAttribute{MarkdownDescription: "Whether an http or legacy channel has a signing secret.", Computed: true},
			"credentials":   schema.MapAttribute{MarkdownDescription: "The credentials, masked (`1234:…abcd`).", ElementType: types.StringType, Computed: true},
			"address":       schema.StringAttribute{MarkdownDescription: "An email channel's address.", Computed: true, PlanModifiers: keep},
			"install_url":   schema.StringAttribute{MarkdownDescription: "Slack: the app manifest link.", Computed: true, PlanModifiers: keep},
			"pair_url":      schema.StringAttribute{MarkdownDescription: "The pairing link returned when the channel was made.", Computed: true, Sensitive: true, PlanModifiers: keep},
			"pairing_code":  schema.StringAttribute{MarkdownDescription: "The pairing code returned when the channel was made (single use, 24 hours).", Computed: true, Sensitive: true, PlanModifiers: keep},
			"created_at": schema.Int64Attribute{
				MarkdownDescription: "Creation time (Unix ms).", Computed: true,
				PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *channelResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = channelSchema()
}

func (r *channelResource) ConfigValidators(context.Context) []resource.ConfigValidator {
	return []resource.ConfigValidator{resourcevalidator.Conflicting(path.MatchRoot("agent"), path.MatchRoot("definition"))}
}

// channelAccess is the API's access object for the plan: access plus the two confirmations that are not stored.
func channelAccess(plan values) (map[string]any, bool) {
	x, ok := toAPI(plan["access"])
	m, _ := x.(map[string]any)
	if boolOf(plan["confirm_anyone"]) {
		if m == nil {
			m = map[string]any{}
		}
		m["confirm"] = true
		ok = true
	}
	if boolOf(plan["shared_agent"]) {
		if m == nil {
			m = map[string]any{}
		}
		m["sharedAgent"] = true
		ok = true
	}
	return m, ok
}

func channelState(s schema.Schema, api map[string]any, prior values) values {
	attrTypes := s.Type().(basetypes.ObjectType).AttrTypes
	p := func(n string) attr.Value {
		if prior == nil {
			return nil
		}
		return prior[n]
	}
	out := values{}
	for _, name := range channelReadable {
		out[name] = fromAPI(api[camel(name)], attrTypes[name], p(name))
	}
	// The API reports the agent's id; keep a key the configuration gave for it.
	if pa := p("agent"); known(pa) && known(out["agent"]) && strOf(pa) != strOf(out["agent"]) {
		out["agent"] = pa
	}
	if pa := p("agent"); known(pa) && !known(out["agent"]) {
		out["agent"] = types.StringNull()
	}
	for _, name := range []string{"agent_config", "credentials_wo_version", "secret_wo_version", "confirm_anyone", "shared_agent", "pair_url", "pairing_code"} {
		if v := p(name); v != nil && !v.IsUnknown() {
			out[name] = v
		} else {
			out[name] = nullOf(attrTypes[name])
		}
	}
	if pu, ok := api["pairUrl"].(string); ok {
		out["pair_url"] = types.StringValue(pu)
	}
	if pc, ok := api["pairingCode"].(string); ok {
		out["pairing_code"] = types.StringValue(pc)
	}
	clearWriteOnly(s, out)
	return out
}

func (r *channelResource) store(ctx context.Context, st values, into *tftypesValue, diags *diag.Diagnostics) {
	raw, d := encode(ctx, channelSchema(), st)
	if !addDiags(diags, d) {
		*into = raw
	}
}

func (r *channelResource) get(ctx context.Context, id string) (map[string]any, error) {
	var api map[string]any
	err := r.client.Get(ctx, "/v2/channels/"+client.Seg(id), nil, &api)
	return api, err
}

func (r *channelResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	s := channelSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	config, d := readValues(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	body := map[string]any{"kind": strOf(plan["kind"])}
	for _, n := range []string{"name", "definition", "agent", "scope", "key_template", "limits", "settings", "outbound_url", "webhook_settings", "agent_config"} {
		if known(config[n]) {
			if x, ok := toAPI(plan[n]); ok {
				body[camel(n)] = x
			}
		}
	}
	if a, ok := channelAccess(config); ok {
		body["access"] = a
	}
	if creds := stringMapOf(config["credentials_wo"]); creds != nil {
		body["credentials"] = creds
	}
	if known(config["secret_wo"]) {
		body["secret"] = strOf(config["secret_wo"])
	}
	var out map[string]any
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPost, Path: "/v2/channels", Body: body}, &out); err != nil {
		apiError(&resp.Diagnostics, "Creating "+strOf(plan["kind"])+" channel", err)
		return
	}
	id, _ := out["id"].(string)
	if known(config["status"]) && strOf(config["status"]) != "active" {
		if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPatch, Path: "/v2/channels/" + client.Seg(id), Body: map[string]any{"status": strOf(config["status"])}}, nil); err != nil {
			apiError(&resp.Diagnostics, "Setting channel "+id+"'s status", err)
		}
	}
	api, err := r.get(ctx, id)
	if err != nil {
		apiError(&resp.Diagnostics, "Reading channel "+id+" after creating it", err)
		return
	}
	for _, k := range []string{"pairUrl", "pairingCode"} {
		if v, ok := out[k]; ok {
			api[k] = v
		}
	}
	r.store(ctx, channelState(s, api, plan), &resp.State.Raw, &resp.Diagnostics)
}

func (r *channelResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	s := channelSchema()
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
		apiError(&resp.Diagnostics, "Reading channel "+strOf(state["id"]), err)
		return
	}
	r.store(ctx, channelState(s, api, state), &resp.State.Raw, &resp.Diagnostics)
}

func (r *channelResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	s := channelSchema()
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
	id := strOf(state["id"])
	// Only what changed: a PATCH of an unchanged `agent` or `access` can ask for confirmations nothing needs.
	body := map[string]any{}
	changed := func(n string) bool { return !plan[n].Equal(state[n]) }
	for _, n := range []string{"name", "scope", "key_template", "limits", "status"} {
		if changed(n) {
			if x, ok := toAPI(plan[n]); ok {
				body[camel(n)] = x
			}
		}
	}
	if changed("settings") {
		if x, ok := toAPI(plan["settings"]); ok {
			m := x.(map[string]any)
			delete(m, "address")
			body["settings"] = m
		}
	}
	for _, n := range []string{"definition", "agent"} {
		if changed(n) {
			if x, ok := toAPI(plan[n]); ok {
				body[n] = x
			} else {
				body[n] = nil
			}
		}
	}
	if changed("agent_config") {
		if x, ok := toAPI(plan["agent_config"]); ok {
			body["agentConfig"] = x
		} else {
			body["agentConfig"] = json.RawMessage("{}")
		}
	}
	if changed("access") || changed("confirm_anyone") || changed("shared_agent") || (changed("agent") && boolOf(plan["shared_agent"])) {
		if a, ok := channelAccess(plan); ok {
			body["access"] = a
		}
	}
	if changed("credentials_wo_version") {
		if creds := stringMapOf(config["credentials_wo"]); creds != nil {
			body["credentials"] = creds
		}
	}
	if changed("secret_wo_version") && known(config["secret_wo"]) {
		body["secret"] = strOf(config["secret_wo"])
	}
	if len(body) > 0 {
		if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPatch, Path: "/v2/channels/" + client.Seg(id), Body: body}, nil); err != nil {
			apiError(&resp.Diagnostics, "Updating channel "+id, err)
			return
		}
	}
	api, err := r.get(ctx, id)
	if err != nil {
		apiError(&resp.Diagnostics, "Reading channel "+id+" after updating it", err)
		return
	}
	plan["pair_url"], plan["pairing_code"] = state["pair_url"], state["pairing_code"]
	r.store(ctx, channelState(s, api, plan), &resp.State.Raw, &resp.Diagnostics)
}

func (r *channelResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	s := channelSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	id := strOf(state["id"])
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodDelete, Path: "/v2/channels/" + client.Seg(id)}, nil); err != nil && !client.IsNotFound(err) {
		apiError(&resp.Diagnostics, "Deleting channel "+id, err)
	}
}

func (r *channelResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	api, err := r.get(ctx, req.ID)
	if err != nil {
		apiError(&resp.Diagnostics, "Importing channel "+req.ID, err)
		return
	}
	r.store(ctx, channelState(channelSchema(), api, nil), &resp.State.Raw, &resp.Diagnostics)
}
