package provider

import (
	"context"
	"net/http"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

var _ resource.ResourceWithImportState = (*definitionResource)(nil)

type definitionResource struct{ base }

// NewDefinitionResource is camelrun_definition: a reusable agent configuration (`PUT /v2/definitions/:slug`).
func NewDefinitionResource() resource.Resource { return &definitionResource{} }

func (r *definitionResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_definition"
}

func definitionSchema() schema.Schema {
	attrs := configAttributes(forDefinition)
	attrs["slug"] = schema.StringAttribute{
		MarkdownDescription: "The definition's slug. Changing it replaces the definition.",
		Required:            true,
		PlanModifiers:       []planmodifier.String{stringplanmodifier.RequiresReplace()},
	}
	attrs["id"] = schema.StringAttribute{
		MarkdownDescription: "The slug.",
		Computed:            true,
		PlanModifiers:       []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
	}
	attrs["created_at"] = schema.Int64Attribute{MarkdownDescription: "Creation time (Unix ms).", Computed: true}
	attrs["updated_at"] = schema.Int64Attribute{MarkdownDescription: "Last change (Unix ms).", Computed: true}
	return schema.Schema{
		MarkdownDescription: "A definition: an agent configuration that agents (`camelrun_session.definition`), channels and " +
			"delegated children are made from (`PUT /v2/definitions/:slug`). The definition is exactly the fields set " +
			"here: a field left out is not part of it.\n\nImport by slug: `terraform import camelrun_definition.x support`.",
		Attributes: attrs,
	}
}

func (r *definitionResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = definitionSchema()
}

func (r *definitionResource) put(ctx context.Context, s schema.Schema, config, state values, diags *diag.Diagnostics) bool {
	var send []string
	for _, name := range configFields {
		if known(config[name]) {
			send = append(send, name)
		}
	}
	body := configToAPI(config, send)
	serverHeaders := headersByName(config["mcp_server_headers_wo"])
	toolHeaders := headersByName(config["tool_headers_wo"])
	if bad := headerNamesUnknown(config, serverHeaders, toolHeaders); len(bad) > 0 {
		diags.AddError("Headers for an unknown MCP server or tool", "These header maps name no entry of mcp_servers or tools: "+strings.Join(bad, ", "))
		return false
	}
	slug := strOf(config["slug"])
	fresh := state == nil || !config["headers_wo_version"].Equal(state["headers_wo_version"])
	var saved map[string]any
	if !fresh {
		var def struct {
			Config map[string]any `json:"config"`
		}
		if err := r.client.Get(ctx, "/v2/definitions/"+client.Seg(slug), nil, &def); err != nil {
			apiError(diags, "Reading definition "+slug+"'s saved headers", err)
			return false
		}
		saved = def.Config
	}
	applyHeaders(body, fresh, serverHeaders, toolHeaders, saved)
	headers := map[string]string{}
	what := "Updating definition " + slug
	if state == nil {
		headers["If-None-Match"] = "*"
		what = "Creating definition " + slug
	}
	if _, err := r.client.Do(ctx, client.Request{Method: http.MethodPut, Path: "/v2/definitions/" + client.Seg(slug), Headers: headers, Body: body}, nil); err != nil {
		apiError(diags, what, err)
		return false
	}
	return true
}

// read is the definition's state from the API, or nil when it does not exist.
func (r *definitionResource) read(ctx context.Context, s schema.Schema, slug string, prior values, diags *diag.Diagnostics) values {
	var def struct {
		Slug      string         `json:"slug"`
		Config    map[string]any `json:"config"`
		CreatedAt float64        `json:"createdAt"`
		UpdatedAt float64        `json:"updatedAt"`
	}
	err := r.client.Get(ctx, "/v2/definitions/"+client.Seg(slug), nil, &def)
	if client.IsNotFound(err) {
		return nil
	}
	if err != nil {
		apiError(diags, "Reading definition "+slug, err)
		return nil
	}
	attrTypes := attrTypesOf(s)
	out := configFromAPI(def.Config, attrTypes, configFields, prior)
	out["slug"] = types.StringValue(def.Slug)
	out["id"] = types.StringValue(def.Slug)
	out["created_at"] = types.Int64Value(int64(def.CreatedAt))
	out["updated_at"] = types.Int64Value(int64(def.UpdatedAt))
	if prior != nil {
		out["headers_wo_version"] = prior["headers_wo_version"]
	}
	clearWriteOnly(s, out)
	return out
}

func (r *definitionResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	s := definitionSchema()
	config, d := readValues(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, d) || !r.put(ctx, s, config, nil, &resp.Diagnostics) {
		return
	}
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	st := r.read(ctx, s, strOf(config["slug"]), plan, &resp.Diagnostics)
	if st == nil {
		if !resp.Diagnostics.HasError() {
			resp.Diagnostics.AddError("Creating definition", "the definition was saved but reads back as not found")
		}
		return
	}
	storeState(ctx, s, st, &resp.State.Raw, &resp.Diagnostics)
}

func (r *definitionResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	s := definitionSchema()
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
	storeState(ctx, s, st, &resp.State.Raw, &resp.Diagnostics)
}

func (r *definitionResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	s := definitionSchema()
	config, d := readValues(ctx, s, req.Config.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || !r.put(ctx, s, config, state, &resp.Diagnostics) {
		return
	}
	plan, d := readValues(ctx, s, req.Plan.Raw)
	if addDiags(&resp.Diagnostics, d) {
		return
	}
	st := r.read(ctx, s, strOf(config["slug"]), plan, &resp.Diagnostics)
	if st == nil {
		if !resp.Diagnostics.HasError() {
			resp.Diagnostics.AddError("Updating definition", "the definition was saved but reads back as not found")
		}
		return
	}
	storeState(ctx, s, st, &resp.State.Raw, &resp.Diagnostics)
}

func (r *definitionResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	s := definitionSchema()
	state, d := readValues(ctx, s, req.State.Raw)
	if addDiags(&resp.Diagnostics, d) || state == nil {
		return
	}
	slug := strOf(state["slug"])
	r.deletePath(ctx, "/v2/definitions/"+client.Seg(slug), "Deleting definition "+slug, &resp.Diagnostics)
}

func (r *definitionResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	s := definitionSchema()
	st := r.read(ctx, s, req.ID, nil, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	if st == nil {
		resp.Diagnostics.AddError("Importing definition", "no definition has the slug "+req.ID)
		return
	}
	storeState(ctx, s, st, &resp.State.Raw, &resp.Diagnostics)
}
