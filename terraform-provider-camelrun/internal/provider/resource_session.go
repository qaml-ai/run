package provider

import (
	"context"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/resource"
)

// Sessions are v2 agents. Share all lifecycle methods, including import.
type sessionResource struct{ agentResource }

var _ resource.ResourceWithMoveState = (*sessionResource)(nil)

func NewSessionResource() resource.Resource { return &sessionResource{} }

func (*sessionResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_session"
}

func (*sessionResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = agentSchema()
}

func (*sessionResource) MoveState(context.Context) []resource.StateMover {
	source := agentSchema()
	return []resource.StateMover{{
		SourceSchema: &source,
		StateMover: func(_ context.Context, req resource.MoveStateRequest, resp *resource.MoveStateResponse) {
			if !strings.HasSuffix(req.SourceProviderAddress, "/"+RegistryNamespace+"/camelrun") ||
				req.SourceTypeName != "camelrun_agent" || req.SourceSchemaVersion != 0 {
				return
			}
			// The framework still calls the mover when decoding the source fails.
			if req.SourceState == nil {
				resp.Diagnostics.AddError("Unable to move camelrun_agent state",
					"The source state could not be decoded with the camelrun_agent version 0 schema.")
				return
			}
			// Identical schemas. A fresh import would lose the token and local-only settings.
			resp.TargetState.Raw = req.SourceState.Raw
			resp.TargetPrivate = req.SourcePrivate
		},
	}}
}

type sessionDataSource struct{ agentDataSource }

func NewSessionDataSource() datasource.DataSource { return &sessionDataSource{} }

func (*sessionDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_session"
}

func (*sessionDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = agentDataSchema()
}
