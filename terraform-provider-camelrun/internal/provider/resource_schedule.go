package provider

import (
	"context"
	"net/http"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework-validators/resourcevalidator"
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
	_ resource.ResourceWithImportState      = (*scheduleResource)(nil)
	_ resource.ResourceWithConfigValidators = (*scheduleResource)(nil)
)

type scheduleResource struct{ base }

// NewScheduleResource is camelrun_schedule: an agent's schedule (`POST /v2/agents/:idOrKey/schedules`).
func NewScheduleResource() resource.Resource { return &scheduleResource{} }

func (r *scheduleResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_schedule"
}

func scheduleSchema() schema.Schema {
	return schema.Schema{
		MarkdownDescription: "A schedule that starts a run of an agent with a prompt: every `interval_seconds`, on a `cron` " +
			"expression (in `time_zone`, default UTC), or once at `run_at` (`POST /v2/agents/:idOrKey/schedules`, which " +
			"upserts by schedule id: changes apply in place). A one-off `run_at` schedule that has fired is gone from the " +
			"agent, so the next apply makes it again: remove it from the configuration once it has run.\n\nImport with " +
			"`<agent id or key>/<schedule id>`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				MarkdownDescription: "`<agent>/<schedule_id>`.", Computed: true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"agent": schema.StringAttribute{
				MarkdownDescription: "The agent's id or key (`camelrun_agent.x.id`). Changing it replaces the schedule.",
				Required:            true,
				PlanModifiers:       []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"schedule_id": schema.StringAttribute{
				MarkdownDescription: "The schedule's id (default `sch_...`, generated). Changing it replaces the schedule.",
				Optional:            true, Computed: true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplaceIfConfigured(), stringplanmodifier.UseStateForUnknown()},
			},
			"prompt":           schema.StringAttribute{MarkdownDescription: "The run's prompt.", Required: true},
			"interval_seconds": schema.Int64Attribute{MarkdownDescription: "Run every this many seconds.", Optional: true},
			"cron": schema.StringAttribute{
				MarkdownDescription: "A cron expression (`0 9 * * 1-5`).", Optional: true,
			},
			"time_zone": schema.StringAttribute{
				MarkdownDescription: "An IANA time zone for `cron` (`America/Chicago`); default UTC.", Optional: true,
			},
			"run_at": schema.StringAttribute{
				MarkdownDescription: "Run once at this time (RFC 3339). Not read back.", Optional: true,
			},
			"enabled": schema.BoolAttribute{
				MarkdownDescription: "`false` keeps the schedule without running it (default true).",
				Optional:            true, Computed: true, Default: booldefault.StaticBool(true),
			},
			"next_due_at": schema.Int64Attribute{MarkdownDescription: "When it next fires (Unix ms).", Computed: true},
		},
	}
}

func (r *scheduleResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = scheduleSchema()
}

func (r *scheduleResource) ConfigValidators(context.Context) []resource.ConfigValidator {
	return []resource.ConfigValidator{
		resourcevalidator.AtLeastOneOf(path.MatchRoot("interval_seconds"), path.MatchRoot("cron"), path.MatchRoot("run_at")),
	}
}

func schedulesPath(agent string) string { return "/v2/agents/" + client.Seg(agent) + "/schedules" }

func (r *scheduleResource) find(ctx context.Context, agent, id string, diags *diag.Diagnostics) (map[string]any, bool) {
	var list struct {
		Schedules []map[string]any `json:"schedules"`
	}
	err := r.client.Get(ctx, schedulesPath(agent), nil, &list)
	if client.IsNotFound(err) {
		return nil, false
	}
	if err != nil {
		apiError(diags, "Reading the schedules of agent "+agent, err)
		return nil, false
	}
	for _, s := range list.Schedules {
		if s["id"] == id {
			return s, true
		}
	}
	return nil, false
}

func scheduleState(s schema.Schema, agent string, api map[string]any, prior values) values {
	attrTypes := s.Type().(basetypes.ObjectType).AttrTypes
	p := func(n string) attr.Value {
		if prior == nil {
			return nil
		}
		return prior[n]
	}
	id, _ := api["id"].(string)
	out := values{
		"id":               types.StringValue(agent + "/" + id),
		"agent":            types.StringValue(agent),
		"schedule_id":      types.StringValue(id),
		"prompt":           fromAPI(api["prompt"], types.StringType, p("prompt")),
		"interval_seconds": fromAPI(api["intervalSeconds"], types.Int64Type, p("interval_seconds")),
		"cron":             fromAPI(api["cronExpr"], types.StringType, p("cron")),
		"time_zone":        fromAPI(api["timeZone"], types.StringType, p("time_zone")),
		"enabled":          fromAPI(api["enabled"], types.BoolType, p("enabled")),
		"next_due_at":      fromAPI(api["nextDueAt"], attrTypes["next_due_at"], nil),
		"run_at":           types.StringNull(),
	}
	if v := p("run_at"); v != nil && !v.IsUnknown() {
		out["run_at"] = v
	}
	return out
}

func (r *scheduleResource) save(ctx context.Context, plan values, diags *diag.Diagnostics) map[string]any {
	body := map[string]any{"prompt": strOf(plan["prompt"]), "enabled": boolOf(plan["enabled"])}
	if known(plan["schedule_id"]) {
		body["id"] = strOf(plan["schedule_id"])
	}
	for _, n := range []string{"interval_seconds", "time_zone", "run_at"} {
		if x, ok := toAPI(plan[n]); ok {
			body[camel(n)] = x
		}
	}
	if x, ok := toAPI(plan["cron"]); ok {
		body["cronExpr"] = x
	}
	agent := strOf(plan["agent"])
	var out map[string]any
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPost, Path: schedulesPath(agent), Body: body}, &out); err != nil {
		apiError(diags, "Saving a schedule of agent "+agent, err)
		return nil
	}
	return out
}

func (r *scheduleResource) store(ctx context.Context, st values, into *tftypesValue, diags *diag.Diagnostics) {
	raw, d := encode(ctx, scheduleSchema(), st)
	if !addDiags(diags, d) {
		*into = raw
	}
}

func (r *scheduleResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	s := scheduleSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	out := r.save(ctx, plan, &resp.Diagnostics)
	if out == nil {
		return
	}
	r.store(ctx, scheduleState(s, strOf(plan["agent"]), out, plan), &resp.State.Raw, &resp.Diagnostics)
}

func (r *scheduleResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	s := scheduleSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	agent := strOf(state["agent"])
	api, ok := r.find(ctx, agent, strOf(state["schedule_id"]), &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if !ok {
		resp.State.RemoveResource(ctx)
		return
	}
	r.store(ctx, scheduleState(s, agent, api, state), &resp.State.Raw, &resp.Diagnostics)
}

func (r *scheduleResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	s := scheduleSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	plan["schedule_id"] = state["schedule_id"]
	out := r.save(ctx, plan, &resp.Diagnostics)
	if out == nil {
		return
	}
	r.store(ctx, scheduleState(s, strOf(plan["agent"]), out, plan), &resp.State.Raw, &resp.Diagnostics)
}

func (r *scheduleResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	s := scheduleSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	agent := strOf(state["agent"])
	path := schedulesPath(agent) + "/" + client.Seg(strOf(state["schedule_id"]))
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodDelete, Path: path}, nil); err != nil && !client.IsNotFound(err) {
		apiError(&resp.Diagnostics, "Deleting a schedule of agent "+agent, err)
	}
}

func (r *scheduleResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	i := strings.LastIndex(req.ID, "/")
	if i <= 0 || i == len(req.ID)-1 {
		resp.Diagnostics.AddError("Importing schedule", "use <agent id or key>/<schedule id>, got "+req.ID)
		return
	}
	agent, id := req.ID[:i], req.ID[i+1:]
	api, ok := r.find(ctx, agent, id, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if !ok {
		resp.Diagnostics.AddError("Importing schedule", "agent "+agent+" has no schedule "+id)
		return
	}
	r.store(ctx, scheduleState(scheduleSchema(), agent, api, nil), &resp.State.Raw, &resp.Diagnostics)
}
