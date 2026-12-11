package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource"

	"github.com/qaml-ai/terraform-provider-camelrun/internal/client"
)

// base is what every resource and data source holds: the configured API client.
type base struct {
	client *client.Client
}

func (b *base) configure(data any, diags *diag.Diagnostics) {
	if data == nil {
		return
	}
	c, ok := data.(*client.Client)
	if !ok {
		diags.AddError("Unexpected provider data", fmt.Sprintf("expected *client.Client, got %T", data))
		return
	}
	b.client = c
}

func (b *base) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	b.configure(req.ProviderData, &resp.Diagnostics)
}

type dataBase struct{ base }

func (b *dataBase) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	b.configure(req.ProviderData, &resp.Diagnostics)
}

func (b *base) deletePath(ctx context.Context, path, what string, diags *diag.Diagnostics) {
	if _, err := b.client.Do(ctx, client.Request{Method: http.MethodDelete, Path: path}, nil); err != nil && !client.IsNotFound(err) {
		apiError(diags, what, err)
	}
}

func (b *base) findInList(
	ctx context.Context, path string, query url.Values, listKey, what string,
	ignoreNotFound bool, match func(map[string]any) bool, diags *diag.Diagnostics,
) map[string]any {
	var raw map[string]json.RawMessage
	err := b.client.Get(ctx, path, query, &raw)
	if ignoreNotFound && client.IsNotFound(err) {
		return nil
	}
	if err != nil {
		apiError(diags, what, err)
		return nil
	}
	var items []map[string]any
	if data, ok := raw[listKey]; ok {
		if err := json.Unmarshal(data, &items); err != nil {
			diags.AddError(what, err.Error())
			return nil
		}
	}
	for _, item := range items {
		if match(item) {
			return item
		}
	}
	return nil
}

// apiError adds err as an error diagnostic: its summary names what failed, its detail carries the API's status, error
// code and message.
func apiError(diags *diag.Diagnostics, what string, err error) {
	var apiErr *client.APIError
	if errors.As(err, &apiErr) {
		summary := fmt.Sprintf("%s: %s", what, apiErr.Code)
		if apiErr.Code == "" {
			summary = fmt.Sprintf("%s: HTTP %d", what, apiErr.Status)
		}
		detail := err.Error()
		if hint := errorHint(apiErr); hint != "" {
			detail += "\n\n" + hint
		}
		diags.AddError(summary, detail)
		return
	}
	diags.AddError(what, err.Error())
}

// errorHint is advice for API errors a Terraform user can act on.
func errorHint(e *client.APIError) string {
	switch e.Code {
	case "agent_exists", "definition_exists":
		return "It already exists in camelRun. Import it (terraform import) to manage it here, or choose another key."
	case "redacted_value_unmatched":
		return "A saved header value can only be kept on the same host and name. Give the new headers in " +
			"mcp_server_headers_wo / tool_headers_wo and change headers_wo_version."
	case "agent_deleting":
		return "The agent is being deleted. Wait for its deletion to finish (GET /v2/agents/<id>/deletion) and apply again."
	case "unauthorized", "forbidden":
		return "Check the provider's api_key and its scopes."
	}
	return ""
}
