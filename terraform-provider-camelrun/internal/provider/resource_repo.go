package provider

import (
	"context"
	"net/http"

	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

var _ resource.ResourceWithImportState = (*repoResource)(nil)

type repoResource struct{ base }

// NewRepoResource is camelrun_repo: a camelFS repository (`POST /v2/repos`).
func NewRepoResource() resource.Resource { return &repoResource{} }

func (r *repoResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_repo"
}

func repoSchema() schema.Schema {
	keep := []planmodifier.String{stringplanmodifier.UseStateForUnknown()}
	return schema.Schema{
		MarkdownDescription: "A camelFS repository (`POST /v2/repos`): a workspace agents can share through `camelrun_agent.repo_id`. " +
			"A repo given to an agent this way is never deleted with the agent. The API has no rename: changing `name` " +
			"replaces the repo, and destroying it deletes its files.\n\nImport by id: `terraform import camelrun_repo.x repo_...`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{MarkdownDescription: "The repo's id (`repo_...`).", Computed: true, PlanModifiers: keep},
			"name": schema.StringAttribute{
				MarkdownDescription: "The repo's name (default its id). Changing it replaces the repo.",
				Optional:            true, Computed: true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplaceIfConfigured(), stringplanmodifier.UseStateForUnknown()},
			},
			"lineage":        schema.StringAttribute{MarkdownDescription: "Its camelFS lineage.", Computed: true, PlanModifiers: keep},
			"default_ref":    schema.StringAttribute{MarkdownDescription: "Its default ref (`refs/heads/main`).", Computed: true, PlanModifiers: keep},
			"commit":         schema.StringAttribute{MarkdownDescription: "The default ref's commit when last read.", Computed: true, PlanModifiers: keep},
			"owner_agent_id": schema.StringAttribute{MarkdownDescription: "The agent camelRun provisioned it for, if any.", Computed: true, PlanModifiers: keep},
			"created_at": schema.Int64Attribute{
				MarkdownDescription: "Creation time (Unix ms).", Computed: true,
				PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *repoResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = repoSchema()
}

func (r *repoResource) read(ctx context.Context, s schema.Schema, id string, diags *diag.Diagnostics) values {
	var api map[string]any
	err := r.client.Get(ctx, "/v2/repos/"+client.Seg(id), nil, &api)
	if client.IsNotFound(err) {
		return nil
	}
	if err != nil {
		apiError(diags, "Reading repo "+id, err)
		return nil
	}
	attrTypes := s.Type().(basetypes.ObjectType).AttrTypes
	out := values{}
	for name, t := range attrTypes {
		out[name] = fromAPI(api[camel(name)], t, nil)
	}
	out["id"] = fromAPI(api["repoId"], types.StringType, nil)
	return out
}

func (r *repoResource) store(ctx context.Context, s schema.Schema, st values, into *tftypesValue, diags *diag.Diagnostics) {
	raw, d := encode(ctx, s, st)
	if !addDiags(diags, d) {
		*into = raw
	}
}

func (r *repoResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	s := repoSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	body := map[string]any{}
	if known(plan["name"]) {
		body["name"] = strOf(plan["name"])
	}
	var out map[string]any
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPost, Path: "/v2/repos", Body: body}, &out); err != nil {
		apiError(&resp.Diagnostics, "Creating repo", err)
		return
	}
	id, _ := out["repoId"].(string)
	st := r.read(ctx, s, id, &resp.Diagnostics)
	if st == nil {
		if !resp.Diagnostics.HasError() {
			resp.Diagnostics.AddError("Creating repo", "repo "+id+" was created but reads back as not found")
		}
		return
	}
	r.store(ctx, s, st, &resp.State.Raw, &resp.Diagnostics)
}

func (r *repoResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	s := repoSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	st := r.read(ctx, s, strOf(state["id"]), &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if st == nil {
		resp.State.RemoveResource(ctx)
		return
	}
	r.store(ctx, s, st, &resp.State.Raw, &resp.Diagnostics)
}

// Update has nothing to send: every configurable attribute replaces the repo.
func (r *repoResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	resp.State.Raw = req.Plan.Raw
}

func (r *repoResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	s := repoSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	id := strOf(state["id"])
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodDelete, Path: "/v2/repos/" + client.Seg(id)}, nil); err != nil && !client.IsNotFound(err) {
		apiError(&resp.Diagnostics, "Deleting repo "+id, err)
	}
}

func (r *repoResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	s := repoSchema()
	st := r.read(ctx, s, req.ID, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if st == nil {
		resp.Diagnostics.AddError("Importing repo", "no repo has the id "+req.ID)
		return
	}
	r.store(ctx, s, st, &resp.State.Raw, &resp.Diagnostics)
}
