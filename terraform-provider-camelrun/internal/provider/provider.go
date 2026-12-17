// Package provider is the camelRun Terraform provider: resources and data sources over camelRun's /v2 API.
package provider

import (
	"context"
	"net/url"
	"os"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

// RegistryNamespace is the Terraform Registry namespace the provider is published under. The founder has not chosen
// it yet (see README.md, "Publishing"): it must be the GitHub organization that owns the
// `terraform-provider-camelrun` repository the Registry reads.
const RegistryNamespace = "qaml-ai"

// RegistryAddress is the provider's source address: `source = "qaml-ai/camelrun"` in required_providers.
const RegistryAddress = "registry.terraform.io/" + RegistryNamespace + "/camelrun"

const (
	envAPIKey  = "CAMELRUN_API_KEY"
	envBaseURL = "CAMELRUN_BASE_URL"
)

var _ provider.Provider = (*camelrunProvider)(nil)

type camelrunProvider struct {
	version string
}

// New returns the provider factory for providerserver.
func New(version string) func() provider.Provider {
	return func() provider.Provider { return &camelrunProvider{version: version} }
}

type providerModel struct {
	APIKey  types.String `tfsdk:"api_key"`
	BaseURL types.String `tfsdk:"base_url"`
}

func (p *camelrunProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = "camelrun"
	resp.Version = p.version
}

func (p *camelrunProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{
		MarkdownDescription: "Manage [camelRun](https://run.camelai.com) sessions, definitions, skills, repos, webhooks, " +
			"channels, schedules, API keys and provider keys as code, over camelRun's native `/v2` API.",
		Attributes: map[string]schema.Attribute{
			"api_key": schema.StringAttribute{
				MarkdownDescription: "A camelRun API key (`cr_live_...`). Defaults to the `CAMELRUN_API_KEY` environment " +
					"variable. Managing API keys (`camelrun_token`) needs a key with `tokens:write`; most resources need a " +
					"full-access key.",
				Optional:  true,
				Sensitive: true,
			},
			"base_url": schema.StringAttribute{
				MarkdownDescription: "The API origin. Defaults to the `CAMELRUN_BASE_URL` environment variable, else " +
					"`" + client.DefaultBaseURL + "`. Set it for a self-hosted camelRun.",
				Optional: true,
			},
		},
	}
}

func (p *camelrunProvider) Configure(ctx context.Context, req provider.ConfigureRequest, resp *provider.ConfigureResponse) {
	var cfg providerModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if cfg.APIKey.IsUnknown() || cfg.BaseURL.IsUnknown() {
		// Known at apply time: the provider is configured again then.
		return
	}
	apiKey := strings.TrimSpace(cfg.APIKey.ValueString())
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv(envAPIKey))
	}
	baseURL := strings.TrimSpace(cfg.BaseURL.ValueString())
	if baseURL == "" {
		baseURL = strings.TrimSpace(os.Getenv(envBaseURL))
	}
	if baseURL == "" {
		baseURL = client.DefaultBaseURL
	}
	if apiKey == "" {
		resp.Diagnostics.AddAttributeError(path.Root("api_key"), "Missing camelRun API key",
			"Set api_key in the provider block or the "+envAPIKey+" environment variable.")
		return
	}
	u, err := url.Parse(baseURL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		resp.Diagnostics.AddAttributeError(path.Root("base_url"), "Invalid camelRun base URL",
			"base_url must be an http(s) origin such as "+client.DefaultBaseURL+", got "+baseURL)
		return
	}
	c := client.New(baseURL, apiKey, "terraform-provider-camelrun/"+p.version)
	resp.ResourceData = c
	resp.DataSourceData = c
}

func (p *camelrunProvider) Resources(_ context.Context) []func() resource.Resource {
	return []func() resource.Resource{
		NewAgentResource,
		NewSessionResource,
		NewDefinitionResource,
		NewSkillResource,
		NewRepoResource,
		NewWebhookResource,
		NewChannelResource,
		NewScheduleResource,
		NewTokenResource,
		NewProviderKeyResource,
	}
}

func (p *camelrunProvider) DataSources(_ context.Context) []func() datasource.DataSource {
	return []func() datasource.DataSource{
		NewAccountDataSource,
		NewAgentDataSource,
		NewSessionDataSource,
		NewAgentsDataSource,
		NewModelDataSource,
		NewModelsDataSource,
	}
}
