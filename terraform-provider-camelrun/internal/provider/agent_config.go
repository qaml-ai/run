package provider

import (
	"maps"

	"github.com/hashicorp/terraform-plugin-framework-jsontypes/jsontypes"
	"github.com/hashicorp/terraform-plugin-framework-validators/float64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/listvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/objectvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"
)

// The configuration of an agent: `PUT /v2/agents/:key` and `PUT /v2/definitions/:slug` take the same fields
// (AgentUpsertInput in v2/worker/src/types.ts). camelrun_agent and camelrun_definition share this schema.

// configKind says which resource a configuration schema is for.
type configKind int

const (
	forAgent configKind = iota
	forDefinition
)

// configFields are the configuration attributes, in the order the API documents them.
var configFields = []string{
	"model", "thinking_level", "key_scope", "instructions", "language", "builtins", "builtin_tools", "tools",
	"mcp_servers", "tool_identity", "network", "web_tools", "approval_required", "skills", "queue", "spend_limit_usd",
	"idle_ttl_seconds", "compact_threshold_tokens", "compact_on_idle", "dreaming", "history_enabled", "browser", "search",
	"workspace", "sandbox", "delegate_roster",
}

// Enumerations the API checks; checking them at plan time gives the error before anything is sent.
var (
	instanceTypes   = []string{"standard-1", "standard-2", "standard-3", "standard-4"}
	searchProviders = []string{"cloudflare-ceramic", "cloudflare-exa", "cloudflare-linkup", "exa", "brave", "parallel"}
)

// leaf flags for nested attributes: always optional and computed, so a field the API fills in (a default) is no drift.
func leafString(desc string, v ...validator.String) schema.StringAttribute {
	return schema.StringAttribute{MarkdownDescription: desc, Optional: true, Computed: true, Validators: v}
}

func leafBool(desc string) schema.BoolAttribute {
	return schema.BoolAttribute{MarkdownDescription: desc, Optional: true, Computed: true}
}

func leafInt(desc string) schema.Int64Attribute {
	return schema.Int64Attribute{MarkdownDescription: desc, Optional: true, Computed: true}
}

func leafStrings(desc string, v ...validator.List) schema.ListAttribute {
	return schema.ListAttribute{MarkdownDescription: desc, ElementType: types.StringType, Optional: true, Computed: true, Validators: v}
}

func leafStringSet(desc string) schema.SetAttribute {
	return schema.SetAttribute{MarkdownDescription: desc, ElementType: types.StringType, Optional: true, Computed: true}
}

// configAttributes is the configuration schema. On camelrun_agent every top-level field is optional and computed (a
// field left out takes the agent's definition's value, else the API's default; see agentResets); on
// camelrun_definition a field left out is simply not part of the definition.
func configAttributes(kind configKind) map[string]schema.Attribute {
	computed := kind == forAgent
	unset := "Left out, the definition's value applies, else the default"
	if kind == forDefinition {
		unset = "Left out, agents made from the definition take the default or set it themselves"
	}
	return map[string]schema.Attribute{
		"model": schema.StringAttribute{
			MarkdownDescription: "The model, `provider/model` as `GET /v2/models` lists it (see the `camelrun_models` data " +
				"source). `camelrun/default` (the default) follows the account's default model.",
			Optional: true, Computed: computed,
		},
		"thinking_level": schema.StringAttribute{
			MarkdownDescription: "Reasoning effort for models that think (pi's thinking level, such as `off`, `low`, `medium` or `high`).",
			Optional:            true, Computed: computed,
		},
		"key_scope": schema.StringAttribute{
			MarkdownDescription: "A model key scope (`/v2/key-scopes/:scope/providers`): the agent then uses only that scope's provider keys.",
			Optional:            true, Computed: computed,
		},
		"instructions": schema.StringAttribute{
			MarkdownDescription: "The system instructions. " + unset + " (empty).",
			Optional:            true, Computed: computed,
		},
		"language": schema.StringAttribute{
			MarkdownDescription: "A BCP 47 language tag the agent answers in (`en`, `es-ES`, `pt-BR`). The API stores it canonicalized.",
			Optional:            true, Computed: computed,
		},
		"builtins": schema.SetAttribute{
			MarkdownDescription: "Builtin tool suites: `files`, `images`, `browser`, `bash`, `codemode`, `delegate`, `workflows`, " +
				"`web_search`, `web_fetch`, `human`, `skills`, `tool_search`, `history`. " + unset + " (none).",
			ElementType: types.StringType, Optional: true, Computed: computed,
		},
		"builtin_tools": schema.SetAttribute{
			MarkdownDescription: "Narrows the tools the builtin suites add to these names (up to 256). Left out, every tool of the enabled suites.",
			ElementType:         types.StringType, Optional: true, Computed: computed,
		},
		"tools": schema.ListNestedAttribute{
			MarkdownDescription: "Custom tools: webhook tools (`url`), or client tools the caller runs (`client = true`). " +
				"Header values go in `tool_headers_wo`.",
			Optional: true, Computed: computed,
			NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
				"name":        schema.StringAttribute{MarkdownDescription: "The tool's name.", Required: true},
				"description": leafString("What the tool does, for the model."),
				"parameters": schema.StringAttribute{
					MarkdownDescription: "The arguments' JSON Schema, as JSON (use `jsonencode`).",
					CustomType:          jsontypes.NormalizedType{}, Optional: true, Computed: true,
				},
				"url":                 leafString("The webhook the tool's calls are POSTed to."),
				"requires_approval":   leafBool("Each call waits for an approval input."),
				"deferred":            leafBool("The model finds the tool with `tool_search` instead of seeing it up front."),
				"async":               leafBool("The webhook may answer `202` and POST its result to the callback URL later."),
				"callback_timeout_ms": leafInt("How long an async call waits for its callback (1000 to 86400000; default one hour)."),
				"client":              leafBool("The caller runs the tool (no `url`)."),
			}},
		},
		"mcp_servers": schema.ListNestedAttribute{
			MarkdownDescription: "MCP servers whose tools the agent gets. Header values go in `mcp_server_headers_wo`; keep " +
				"credentials out of `url` (the API masks credential-looking URL parts on read).",
			Optional: true, Computed: computed,
			NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
				"name":         schema.StringAttribute{MarkdownDescription: "The server's name; its tools are `<name>__<tool>`.", Required: true},
				"url":          schema.StringAttribute{MarkdownDescription: "The server's URL (Streamable HTTP or SSE).", Required: true},
				"runtime_auth": leafBool("Sign each call with camelRun's tool identity token (`auth: { type: \"runtime\" }`)."),
				"audience":     leafString("The `aud` of the signed tool identity token."),
				"allow_tools":  leafStrings("Only these remote tool names are registered."),
				"deny_tools":   leafStrings("Remote tool names never registered (after `allow_tools`)."),
				"deferred":     leafBool("`false` sends the server's tools up front instead of through `tool_search` (default true)."),
			}},
		},
		"tool_identity": schema.SingleNestedAttribute{
			MarkdownDescription: "The subject (and context) of the signed tool identity token sent to `runtime_auth` MCP servers.",
			Optional:            true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				"subject": schema.StringAttribute{MarkdownDescription: "The token's `sub`.", Required: true},
				"context": schema.StringAttribute{
					MarkdownDescription: "Extra claims, as a JSON object (use `jsonencode`).",
					CustomType:          jsontypes.NormalizedType{}, Optional: true, Computed: true,
				},
			},
		},
		"network": schema.SingleNestedAttribute{
			MarkdownDescription: "Limits the sandbox's egress, `web_fetch` and `web_search`: an allowlist (`allowed_hosts`, " +
				"`example.com` or `*.example.com`, lowercase) or a denylist (`blocked_hosts`). Left out, unrestricted.",
			Optional: true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				"allowed_hosts":    leafStringSet("Hosts the sandbox reaches over HTTP and HTTPS."),
				"package_managers": leafBool("Also reach the package-manager hosts (pip, npm, cargo, go)."),
				"blocked_hosts":    leafStringSet("A denylist: every host but these exact names (no `allowed_hosts`)."),
			},
		},
		"web_tools": schema.StringAttribute{
			MarkdownDescription: "Domain rules for `web_search` and `web_fetch`, as JSON (use `jsonencode`): " +
				"`{ search = { allowedDomains, blockedDomains, userLocation }, fetch = { allowedDomains, blockedDomains, maxContentTokens } }`.",
			CustomType: jsontypes.NormalizedType{}, Optional: true, Computed: computed,
		},
		"approval_required": schema.ListAttribute{
			MarkdownDescription: "Tools that wait for an approval input before they run: builtins, custom tools, or MCP " +
				"tools as `server__tool`; a trailing `*` matches a prefix, `!name` exempts one tool.",
			ElementType: types.StringType, Optional: true, Computed: computed,
		},
		"skills": schema.ListAttribute{
			MarkdownDescription: "Skills (`camelrun_skill`) the agent reads: exact slugs, prefix globs (`camel-bots/*`) or `*`.",
			ElementType:         types.StringType, Optional: true, Computed: computed,
		},
		"queue": schema.SingleNestedAttribute{
			MarkdownDescription: "How messages that arrive while the agent runs are taken (default: `each`, window 0).",
			Optional:            true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				"mode":      leafString("`each` (one run per message) or `batch`.", stringvalidator.OneOf("each", "batch")),
				"window_ms": leafInt("The batching window, in milliseconds."),
			},
		},
		"spend_limit_usd": schema.Float64Attribute{
			MarkdownDescription: "The agent's spend limit in USD (default 10).",
			Optional:            true, Computed: computed,
		},
		"idle_ttl_seconds": schema.Int64Attribute{
			MarkdownDescription: "Stored for v1 compatibility and has no effect: v2 never expires an idle agent (default 86400).",
			Optional:            true, Computed: computed,
		},
		"compact_threshold_tokens": schema.Int64Attribute{
			MarkdownDescription: "Context size, in tokens, at which the history is compacted.",
			Optional:            true, Computed: computed,
		},
		"compact_on_idle": schema.SingleNestedAttribute{
			MarkdownDescription: "Compacts the history while the prompt cache is still warm, after the agent goes idle.",
			Optional:            true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				"enabled":            leafBool("Turn it on."),
				"idle_seconds":       leafInt("Idle seconds before it runs (default 240)."),
				"min_tokens":         leafInt("Minimum context tokens for it to run."),
				"keep_recent_tokens": leafInt("Recent tokens kept verbatim."),
			},
		},
		"dreaming": schema.SingleNestedAttribute{
			MarkdownDescription: "Memory consolidation into `/workspace/MEMORY.md` while idle (default off, 3600 seconds).",
			Optional:            true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				"enabled":      leafBool("Turn it on."),
				"idle_seconds": leafInt("Idle seconds before a pass."),
			},
		},
		"history_enabled": schema.BoolAttribute{
			MarkdownDescription: "The history tools (`history_search`, `history_read`, `history_list`); `false` opts out (default true).",
			Optional:            true, Computed: computed,
		},
		"browser": schema.SingleNestedAttribute{
			MarkdownDescription: "Where the `browser_*` tools run: Cloudflare Browser Run (`cloudflare`), Browser Use (`browser-use`) or the account's own `cdp` browser.",
			Optional:            true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				"provider":             schema.StringAttribute{MarkdownDescription: "`cloudflare`, `browser-use` or `cdp`.", Required: true, Validators: []validator.String{stringvalidator.OneOf("cloudflare", "browser-use", "cdp")}},
				"engine":               leafString("`kitesurf` or `chromium` (Cloudflare only).", stringvalidator.OneOf("kitesurf", "chromium")),
				"proxy_country_code":   leafString("Browser Use proxy country (two lowercase letters)."),
				"profile_id":           leafString("Browser Use profile id (tenant key only)."),
				"solve_captchas":       leafBool("Enable Browser Use CAPTCHA solving."),
				"enable_recording":     leafBool("Enable Browser Use recording."),
				"timeout_minutes":      leafInt("Browser Use timeout in minutes (1-240)."),
				"evaluate":             leafBool("Allow `browser_evaluate`."),
				"credentials":          leafStrings("Names of `browser-credential-<name>` provider keys applied to sessions."),
				"max_sessions":         leafInt("Sessions open at once (1-10, default 3)."),
				"idle_timeout_seconds": leafInt("Idle seconds before a session closes (30-1200, default 300)."),
			},
		},
		"search": schema.SingleNestedAttribute{
			MarkdownDescription: "`web_search`'s provider and opt-in fallbacks.",
			Optional:            true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				"provider": leafString("`cloudflare-ceramic`, `cloudflare-exa`, `cloudflare-linkup`, `exa`, `brave` or `parallel`.", stringvalidator.OneOf(searchProviders...)),
				"fallback": leafStrings("Providers tried in order after it fails (up to 5).", listvalidator.ValueStringsAre(stringvalidator.OneOf(searchProviders...))),
			},
		},
		"workspace": schema.SingleNestedAttribute{
			MarkdownDescription: "A read-only workspace, enforced by the sandbox's mounts. Left out, writable.",
			Optional:            true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				"read_only":       leafBool("Nothing can change `/workspace`."),
				"read_only_paths": leafStrings("Workspace-relative subtrees that are read-only (up to 16, e.g. `ref`)."),
				"session_dir":     leafBool("Link `/mnt/session` (Claude Managed Agents' session directory)."),
				"memory_dir":      leafBool("Link `/mnt/memory` (Claude Managed Agents' memory stores)."),
			},
		},
		"sandbox": schema.SingleNestedAttribute{
			MarkdownDescription: "The sandbox VM's size and environment (packages, setup commands, variables, files), built " +
				"once and snapshotted. Replaced as a whole. Environments need the Cloudflare Containers backend.",
			Optional: true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				// Both selectors are optional only. A switch must clear the old choice, even if the plan
				// keeps computed defaults for other sandbox attributes.
				"instance_type": schema.StringAttribute{
					MarkdownDescription: "`standard-1`, `standard-2` (hosted default), `standard-3` or `standard-4`.",
					Optional:            true,
					Validators:          []validator.String{stringvalidator.OneOf(instanceTypes...)},
				},
				"custom_instance_type": schema.SingleNestedAttribute{
					MarkdownDescription: "Custom Cloudflare Container size. Conflicts with `instance_type`. Larger sizes cost more per second of command execution.",
					Optional:            true,
					Validators:          []validator.Object{objectvalidator.ConflictsWith(path.MatchRoot("sandbox").AtName("instance_type"))},
					Attributes: map[string]schema.Attribute{
						"vcpu": schema.Float64Attribute{
							MarkdownDescription: "CPU capacity in vCPU (0.0625 to 8).",
							Required:            true,
							Validators:          []validator.Float64{float64validator.Between(0.0625, 8)},
						},
						"memory_mib": schema.Int64Attribute{
							MarkdownDescription: "Memory in MiB (256 to 24576).",
							Required:            true,
							Validators:          []validator.Int64{int64validator.Between(256, 24576)},
						},
						"disk_mb": schema.Int64Attribute{
							MarkdownDescription: "Disk space in MB (2000 to 40000), including the image.",
							Required:            true,
							Validators:          []validator.Int64{int64validator.Between(2000, 40000)},
						},
					},
				},
				"packages": schema.SingleNestedAttribute{
					MarkdownDescription: "Packages per manager (`system` is Debian trixie, installed as root at build time only).",
					Optional:            true, Computed: true,
					Attributes: map[string]schema.Attribute{
						"system": leafStrings("Debian packages (`units` or `units=2.24-1`)."),
						"pip":    leafStrings("pip packages."),
						"npm":    leafStrings("npm packages."),
						"cargo":  leafStrings("cargo crates."),
						"go":     leafStrings("go packages."),
					},
				},
				"setup": schema.ListNestedAttribute{
					MarkdownDescription: "Setup commands, run in order with `bash -e` as the sandbox user.",
					Optional:            true, Computed: true,
					NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
						"command": schema.StringAttribute{MarkdownDescription: "The command.", Required: true},
						"cwd":     leafString("Its working directory."),
					}},
				},
				"env": schema.MapAttribute{
					MarkdownDescription: "Environment variables for the build and every command. Not secret: the API returns them on read.",
					ElementType:         types.StringType, Optional: true, Computed: true,
				},
				"files": schema.ListNestedAttribute{
					MarkdownDescription: "Files placed in the build's scratch workspace for the setup commands (not kept).",
					Optional:            true, Computed: true,
					NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
						"path": schema.StringAttribute{MarkdownDescription: "The file's path.", Required: true},
						"data": schema.StringAttribute{MarkdownDescription: "Its content, base64 (`base64encode`).", Required: true},
					}},
				},
			},
		},
		"delegate_roster": schema.SingleNestedAttribute{
			MarkdownDescription: "Restricts `delegate` to children made from these definitions.",
			Optional:            true, Computed: computed,
			Attributes: map[string]schema.Attribute{
				"definitions": leafStrings("Definition slugs a child may be made from."),
				"inline":      leafString("A definition for children the agent defines itself."),
			},
		},
		"mcp_server_headers_wo": schema.MapAttribute{
			MarkdownDescription: "Write-only. HTTP headers for each MCP server, by server name: " +
				"`{ docs = { Authorization = \"Bearer ...\" } }`. Never stored in state; the API keeps them sealed. " +
				"Change `headers_wo_version` to send new values.",
			ElementType: types.MapType{ElemType: types.StringType}, Optional: true, WriteOnly: true, Sensitive: true,
		},
		"tool_headers_wo": schema.MapAttribute{
			MarkdownDescription: "Write-only. HTTP headers for each webhook tool, by tool name. Change `headers_wo_version` to send new values.",
			ElementType:         types.MapType{ElemType: types.StringType}, Optional: true, WriteOnly: true, Sensitive: true,
		},
		"headers_wo_version": schema.Int64Attribute{
			MarkdownDescription: "Change it to send `mcp_server_headers_wo` and `tool_headers_wo` again. While it is " +
				"unchanged, the saved header values are kept.",
			Optional: true,
		},
	}
}

// configToAPI is the API body for the configuration attributes names of vals (null and unknown ones left out). Write-only
// headers are not part of it: see applyHeaders.
func configToAPI(vals values, names []string) map[string]any {
	body := map[string]any{}
	for _, name := range names {
		v := vals[name]
		x, ok := toAPI(v)
		if !ok {
			continue
		}
		switch name {
		case "history_enabled":
			body["history"] = map[string]any{"enabled": x}
		case "mcp_servers":
			for _, s := range x.([]any) {
				m := s.(map[string]any)
				if rt, ok := m["runtimeAuth"].(bool); ok {
					if rt {
						m["auth"] = map[string]any{"type": "runtime"}
					}
					delete(m, "runtimeAuth")
				}
			}
			body["mcpServers"] = x
		case "sandbox":
			m := x.(map[string]any)
			if custom, ok := m["customInstanceType"]; ok {
				m["instanceType"] = custom
				delete(m, "customInstanceType")
			}
			if setup, ok := m["setup"].([]any); ok {
				for i, s := range setup {
					cmd := s.(map[string]any)
					if _, hasCwd := cmd["cwd"]; !hasCwd {
						setup[i] = cmd["command"]
					}
				}
			}
			body["sandbox"] = m
		default:
			body[camel(name)] = x
		}
	}
	return body
}

// configFromAPI reads the configuration attributes names from an API agent or definition config. prior is the plan
// or state the values replace (nil after an import).
func configFromAPI(api map[string]any, attrTypes map[string]attr.Type, names []string, prior values) values {
	api = normalizeAPIConfig(api)
	out := values{}
	for _, name := range names {
		out[name] = fromAPI(api[camel(name)], attrTypes[name], prior[name])
	}
	return out
}

// normalizeAPIConfig puts the API's config in the provider's shape: `history.enabled` as historyEnabled, an MCP
// server's `auth` as runtimeAuth, setup commands given as strings as objects, and a sandbox without an environment
// (the API always reports the effective instance type) apart.
func normalizeAPIConfig(in map[string]any) map[string]any {
	api := maps.Clone(in)
	if api == nil {
		api = map[string]any{}
	}
	if h, ok := api["history"].(map[string]any); ok {
		if e, ok := h["enabled"].(bool); ok {
			api["historyEnabled"] = e
		} else {
			api["historyEnabled"] = true
		}
	}
	if servers, ok := api["mcpServers"].([]any); ok {
		out := make([]any, 0, len(servers))
		for _, s := range servers {
			m, ok := s.(map[string]any)
			if !ok {
				continue
			}
			c := maps.Clone(m)
			if auth, ok := c["auth"].(map[string]any); ok && auth["type"] == "runtime" {
				c["runtimeAuth"] = true
			}
			delete(c, "auth")
			delete(c, "headers")
			out = append(out, c)
		}
		api["mcpServers"] = out
	}
	if sb, ok := api["sandbox"].(map[string]any); ok {
		c := maps.Clone(sb)
		if custom, ok := c["instanceType"].(map[string]any); ok {
			c["customInstanceType"] = custom
			delete(c, "instanceType")
		}
		if setup, ok := c["setup"].([]any); ok {
			norm := make([]any, 0, len(setup))
			for _, s := range setup {
				if str, ok := s.(string); ok {
					norm = append(norm, map[string]any{"command": str})
				} else {
					norm = append(norm, s)
				}
			}
			c["setup"] = norm
		}
		api["sandbox"] = c
	}
	return api
}

// sandboxHasEnvironment reports whether an API sandbox has more than its instance type.
func sandboxHasEnvironment(sb map[string]any) bool {
	for k := range sb {
		if k != "instanceType" {
			return true
		}
	}
	return false
}

// headersByName is a write-only map of header maps (`{ docs = { Authorization = "..." } }`) as Go maps.
func headersByName(v attr.Value) map[string]map[string]string {
	mv, ok := v.(basetypes.MapValue)
	if !ok || mv.IsNull() || mv.IsUnknown() {
		return nil
	}
	out := map[string]map[string]string{}
	for name, e := range mv.Elements() {
		out[name] = stringMapOf(e)
	}
	return out
}

// applyHeaders puts header values on the body's MCP servers and tools. With fresh true (a create, or a changed
// headers_wo_version) they come from the write-only configuration; otherwise each server and tool sends back the
// masked headers the API holds for it by the same name (`***`), which keeps the saved values.
func applyHeaders(body map[string]any, fresh bool, serverHeaders, toolHeaders map[string]map[string]string, saved map[string]any) {
	savedServers := savedHeaders(saved, "mcpServers")
	savedTools := savedHeaders(saved, "tools")
	put := func(list any, given map[string]map[string]string, keep map[string]map[string]any) {
		items, _ := list.([]any)
		for _, it := range items {
			m, ok := it.(map[string]any)
			if !ok {
				continue
			}
			name, _ := m["name"].(string)
			if fresh {
				if h := given[name]; len(h) > 0 {
					hm := map[string]any{}
					for k, v := range h {
						hm[k] = v
					}
					m["headers"] = hm
				}
			} else if h := keep[name]; len(h) > 0 {
				m["headers"] = h
			}
		}
	}
	put(body["mcpServers"], serverHeaders, savedServers)
	put(body["tools"], toolHeaders, savedTools)
}

func savedHeaders(saved map[string]any, field string) map[string]map[string]any {
	out := map[string]map[string]any{}
	items, _ := saved[field].([]any)
	for _, it := range items {
		m, ok := it.(map[string]any)
		if !ok {
			continue
		}
		name, _ := m["name"].(string)
		if h, ok := m["headers"].(map[string]any); ok && len(h) > 0 {
			out[name] = h
		}
	}
	return out
}

// headerNamesUnknown reports header maps given for a server or tool the configuration does not have: a typo that would
// otherwise send nothing.
func headerNamesUnknown(vals values, serverHeaders, toolHeaders map[string]map[string]string) []string {
	names := func(field string) map[string]bool {
		out := map[string]bool{}
		if lv, ok := vals[field].(basetypes.ListValue); ok && !lv.IsNull() && !lv.IsUnknown() {
			for _, e := range lv.Elements() {
				if ov, ok := e.(basetypes.ObjectValue); ok {
					out[strOf(ov.Attributes()["name"])] = true
				}
			}
		}
		return out
	}
	var bad []string
	servers, tools := names("mcp_servers"), names("tools")
	for _, n := range sortedKeys(serverHeaders) {
		if !servers[n] {
			bad = append(bad, "mcp_server_headers_wo."+n)
		}
	}
	for _, n := range sortedKeys(toolHeaders) {
		if !tools[n] {
			bad = append(bad, "tool_headers_wo."+n)
		}
	}
	return bad
}
