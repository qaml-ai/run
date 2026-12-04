package provider

import (
	"context"
	"net/http"
	"strings"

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

var _ resource.ResourceWithImportState = (*skillResource)(nil)

type skillResource struct{ base }

// NewSkillResource is camelrun_skill: a tenant skill (`PUT /v2/skills/:slug`).
func NewSkillResource() resource.Resource { return &skillResource{} }

func (r *skillResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_skill"
}

func skillSchema() schema.Schema {
	return schema.Schema{
		MarkdownDescription: "A skill: a `SKILL.md` and up to 50 reference files that agents read on demand (`PUT /v2/skills/:slug`; " +
			"512 KiB in all). Agents attach skills with `skills = [\"slug\"]` or a glob.\n\nImport by slug: " +
			"`terraform import camelrun_skill.x camel-bots/sql-storage`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				MarkdownDescription: "The slug.", Computed: true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"slug": schema.StringAttribute{
				MarkdownDescription: "The slug: `^[a-z0-9][a-z0-9/_-]{0,127}$`, flat (`sql-storage`) or namespaced " +
					"(`camel-bots/sql-storage`). Changing it replaces the skill.",
				Required:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"markdown": schema.StringAttribute{
				MarkdownDescription: "`SKILL.md`, usually with YAML frontmatter (`name`, `description`, `tags`). Use `file(...)`.",
				Required:            true,
			},
			"files": schema.MapAttribute{
				MarkdownDescription: "Reference files by relative path (`references/sdk.d.ts`), as text.",
				ElementType:         types.StringType, Optional: true,
			},
			"name": schema.StringAttribute{
				MarkdownDescription: "Overrides the frontmatter's `name` (else the slug's last part).", Optional: true, Computed: true,
			},
			"description": schema.StringAttribute{
				MarkdownDescription: "Overrides the frontmatter's `description` (one of the two is required).", Optional: true, Computed: true,
			},
			"tags": schema.ListAttribute{
				MarkdownDescription: "Overrides the frontmatter's `tags`.", ElementType: types.StringType, Optional: true, Computed: true,
			},
			"version":      schema.Int64Attribute{MarkdownDescription: "Increments when the content changes.", Computed: true},
			"content_hash": schema.StringAttribute{MarkdownDescription: "SHA-256 of the canonical content.", Computed: true},
			"created_at": schema.Int64Attribute{
				MarkdownDescription: "Creation time (Unix ms).", Computed: true,
				PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown()},
			},
			"updated_at": schema.Int64Attribute{MarkdownDescription: "Last change (Unix ms).", Computed: true},
		},
	}
}

func (r *skillResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = skillSchema()
}

// skillPath is the skill's URL path, each slash-separated part escaped.
func skillPath(slug string) string {
	parts := strings.Split(slug, "/")
	for i, p := range parts {
		parts[i] = client.Seg(p)
	}
	return "/v2/skills/" + strings.Join(parts, "/")
}

func (r *skillResource) put(ctx context.Context, plan values, diags *diag.Diagnostics) bool {
	body := map[string]any{"markdown": strOf(plan["markdown"])}
	files := map[string]any{}
	for k, v := range stringMapOf(plan["files"]) {
		files[k] = v
	}
	body["files"] = files
	for _, n := range []string{"name", "description", "tags"} {
		if x, ok := toAPI(plan[n]); ok {
			body[n] = x
		}
	}
	slug := strOf(plan["slug"])
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPut, Path: skillPath(slug), Body: body}, nil); err != nil {
		apiError(diags, "Saving skill "+slug, err)
		return false
	}
	return true
}

func (r *skillResource) read(ctx context.Context, s schema.Schema, slug string, prior values, diags *diag.Diagnostics) values {
	var api map[string]any
	err := r.client.Get(ctx, skillPath(slug), nil, &api)
	if client.IsNotFound(err) {
		return nil
	}
	if err != nil {
		apiError(diags, "Reading skill "+slug, err)
		return nil
	}
	attrTypes := s.Type().(basetypes.ObjectType).AttrTypes
	out := values{}
	for name, t := range attrTypes {
		var p = prior[name]
		out[name] = fromAPI(api[camel(name)], t, p)
	}
	out["id"] = out["slug"]
	return out
}

func (r *skillResource) finish(ctx context.Context, s schema.Schema, slug string, prior values, into *tftypesValue, diags *diag.Diagnostics) {
	st := r.read(ctx, s, slug, prior, diags)
	if diags.HasError() {
		return
	}
	if st == nil {
		diags.AddError("Skill "+slug+" not found", "the skill was saved but reads back as not found")
		return
	}
	raw, d := encode(ctx, s, st)
	if !addDiags(diags, d) {
		*into = raw
	}
}

func (r *skillResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	s := skillSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) || !r.put(ctx, plan, &resp.Diagnostics) {
		return
	}
	r.finish(ctx, s, strOf(plan["slug"]), plan, &resp.State.Raw, &resp.Diagnostics)
}

func (r *skillResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	s := skillSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	st := r.read(ctx, s, strOf(state["slug"]), state, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if st == nil {
		resp.State.RemoveResource(ctx)
		return
	}
	raw, d := encode(ctx, s, st)
	if !addDiags(&resp.Diagnostics, d) {
		resp.State.Raw = raw
	}
}

func (r *skillResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	s := skillSchema()
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) || !r.put(ctx, plan, &resp.Diagnostics) {
		return
	}
	r.finish(ctx, s, strOf(plan["slug"]), plan, &resp.State.Raw, &resp.Diagnostics)
}

func (r *skillResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	s := skillSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	slug := strOf(state["slug"])
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodDelete, Path: skillPath(slug)}, nil); err != nil && !client.IsNotFound(err) {
		apiError(&resp.Diagnostics, "Deleting skill "+slug, err)
	}
}

func (r *skillResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	r.finish(ctx, skillSchema(), req.ID, nil, &resp.State.Raw, &resp.Diagnostics)
}
