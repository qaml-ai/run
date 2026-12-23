package provider

import (
	"fmt"
	"os"
	"regexp"
	"testing"

	"github.com/hashicorp/terraform-plugin-testing/helper/acctest"
	"github.com/hashicorp/terraform-plugin-testing/helper/resource"
	"github.com/hashicorp/terraform-plugin-testing/plancheck"
	"github.com/hashicorp/terraform-plugin-testing/terraform"
)

// Acceptance tests: TF_ACC=1 go test ./... against a local camelRun Worker (see TestMain), or the account of
// CAMELRUN_API_KEY at CAMELRUN_BASE_URL. Each resource is created, read, updated, imported and destroyed, and every
// apply is followed by a plan that must be empty (no drift); `noDrift` applies the last configuration a second time.

func accPreCheck(t *testing.T) {
	if os.Getenv("CAMELRUN_API_KEY") == "" {
		t.Fatal("CAMELRUN_API_KEY must be set for acceptance tests")
	}
}

// noDrift is a step that plans cfg again and requires an empty plan.
func noDrift(cfg string) resource.TestStep {
	return resource.TestStep{
		Config: cfg,
		ConfigPlanChecks: resource.ConfigPlanChecks{
			PreApply: []plancheck.PlanCheck{plancheck.ExpectEmptyPlan()},
		},
	}
}

func accTest(t *testing.T, steps ...resource.TestStep) {
	resource.Test(t, resource.TestCase{
		PreCheck:                 func() { accPreCheck(t) },
		ProtoV6ProviderFactories: testAccProviders,
		Steps:                    steps,
	})
}

func importStep(name string, ignore ...string) resource.TestStep {
	return resource.TestStep{ResourceName: name, ImportState: true, ImportStateVerify: true, ImportStateVerifyIgnore: ignore}
}

func TestAccAgent(t *testing.T) {
	key := acctest.RandomWithPrefix("tf-agent")
	create := fmt.Sprintf(`
resource "camelrun_agent" "a" {
  key          = %q
  model        = "mock/echo"
  instructions = "Be concise."
  builtins     = ["files", "web_fetch"]
  approval_required = ["web_fetch"]
  skills       = ["tf-*"]
  network = {
    allowed_hosts    = ["example.com", "*.docs.example.com"]
    package_managers = true
  }
  mcp_servers = [{
    name = "docs"
    url  = "https://mcp.example.com/mcp"
    allow_tools = ["search"]
  }]
  mcp_server_headers_wo = { docs = { Authorization = "Bearer tf-acc-not-a-secret" } }
  headers_wo_version    = 1
  tools = [{
    name        = "lookupOrder"
    description = "Look up an order"
    url         = "https://tools.example.com/lookup"
    parameters  = jsonencode({ type = "object", properties = { id = { type = "string" } }, required = ["id"] })
  }]
  queue           = { mode = "batch", window_ms = 500 }
  spend_limit_usd = 2.5
  dreaming        = { enabled = true, idle_seconds = 1800 }
  history_enabled = false
  language        = "es-ES"
  workspace       = { read_only_paths = ["ref"] }
  sandbox         = { instance_type = "standard-2" }
  web_tools       = jsonencode({ fetch = { allowedDomains = ["example.com"] } })
}
`, key)
	update := fmt.Sprintf(`
resource "camelrun_agent" "a" {
  key          = %q
  model        = "mock/echo"
  instructions = "Be very concise."
  builtins     = ["files"]
  mcp_servers = [{
    name = "docs"
    url  = "https://mcp.example.com/mcp"
  }]
  headers_wo_version = 1
  keep_repo_on_destroy = true
}
`, key)
	accTest(t,
		resource.TestStep{
			Config: create,
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestMatchResourceAttr("camelrun_agent.a", "id", regexp.MustCompile(`^agt_`)),
				resource.TestCheckResourceAttr("camelrun_agent.a", "model", "mock/echo"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "effective_model", "mock/echo"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "builtins.#", "2"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "network.allowed_hosts.#", "2"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "network.package_managers", "true"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "mcp_servers.0.name", "docs"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "queue.mode", "batch"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "spend_limit_usd", "2.5"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "history_enabled", "false"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "language", "es-ES"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "effective_instance_type", "standard-2"),
				resource.TestMatchResourceAttr("camelrun_agent.a", "agent_token", regexp.MustCompile(`^agt_tok_`)),
				resource.TestCheckNoResourceAttr("camelrun_agent.a", "mcp_server_headers_wo"),
			),
		},
		noDrift(create),
		// Not readable: the token (returned by upserts only) and the write-only version. An import can't tell a
		// sandbox that names the default size from none.
		importStep("camelrun_agent.a", "agent_token", "headers_wo_version", "keep_repo_on_destroy", "sandbox"),
		resource.TestStep{
			// Fields the configuration drops return to the API's defaults; the saved MCP header is kept.
			Config: update,
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_agent.a", "instructions", "Be very concise."),
				resource.TestCheckResourceAttr("camelrun_agent.a", "builtins.#", "1"),
				resource.TestCheckNoResourceAttr("camelrun_agent.a", "network"),
				resource.TestCheckNoResourceAttr("camelrun_agent.a", "workspace"),
				resource.TestCheckNoResourceAttr("camelrun_agent.a", "sandbox"),
				resource.TestCheckNoResourceAttr("camelrun_agent.a", "web_tools"),
				resource.TestCheckNoResourceAttr("camelrun_agent.a", "language"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "tools.#", "0"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "approval_required.#", "0"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "queue.mode", "each"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "spend_limit_usd", "10"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "dreaming.enabled", "false"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "history_enabled", "true"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "keep_repo_on_destroy", "true"),
				resource.TestMatchResourceAttr("camelrun_agent.a", "agent_token", regexp.MustCompile(`^agt_tok_`)),
			),
		},
		noDrift(update),
	)
}

// An imported agent has no agent_token in state; the first update after the import gets one from the upsert.
func TestAccAgentImportThenUpdate(t *testing.T) {
	key := acctest.RandomWithPrefix("tf-imp")
	cfg := func(instructions string) string {
		return fmt.Sprintf(`
resource "camelrun_agent" "a" {
  key          = %q
  model        = "mock/echo"
  instructions = %q
}
`, key, instructions)
	}
	// Terraform forgets the agent (a removed block keeps it in camelRun), then imports it and changes it in one apply.
	forget := `
removed {
  from = camelrun_agent.a
  lifecycle { destroy = false }
}
`
	importIt := fmt.Sprintf(`
import {
  to = camelrun_agent.a
  id = %q
}
`, key)
	accTest(t,
		resource.TestStep{Config: cfg("One.")},
		resource.TestStep{Config: forget},
		resource.TestStep{
			Config: importIt + cfg("Two."),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_agent.a", "instructions", "Two."),
				resource.TestMatchResourceAttr("camelrun_agent.a", "agent_token", regexp.MustCompile(`^agt_tok_`)),
			),
		},
		noDrift(cfg("Two.")),
	)
}

func TestAccAgentKeyChangeReplaces(t *testing.T) {
	a, b := acctest.RandomWithPrefix("tf-rk"), acctest.RandomWithPrefix("tf-rk")
	cfg := func(key string) string {
		return fmt.Sprintf(`
resource "camelrun_agent" "a" {
  key   = %q
  model = "mock/echo"
}
`, key)
	}
	accTest(t,
		resource.TestStep{Config: cfg(a), Check: resource.TestCheckResourceAttr("camelrun_agent.a", "key", a)},
		resource.TestStep{
			Config: cfg(b),
			ConfigPlanChecks: resource.ConfigPlanChecks{
				PreApply: []plancheck.PlanCheck{plancheck.ExpectResourceAction("camelrun_agent.a", plancheck.ResourceActionDestroyBeforeCreate)},
			},
			Check: resource.TestCheckResourceAttr("camelrun_agent.a", "key", b),
		},
	)
}

func TestAccAgentExistingKeyIsRefused(t *testing.T) {
	key := acctest.RandomWithPrefix("tf-dup")
	cfg := fmt.Sprintf(`
resource "camelrun_agent" "a" {
  key   = %q
  model = "mock/echo"
}
resource "camelrun_agent" "b" {
  key   = camelrun_agent.a.key
  model = "mock/echo"
}
`, key)
	accTest(t, resource.TestStep{Config: cfg, ExpectError: regexp.MustCompile(`agent_exists`)})
}

func TestAccCustomInstance(t *testing.T) {
	key := acctest.RandomWithPrefix("tf-custom")
	cfg := func(size string) string {
		return fmt.Sprintf(`
resource "camelrun_session" "s" {
  key = %q
  model = "mock/echo"
  sandbox = { %s }
}
`, key, size)
	}
	named := cfg(`instance_type = "standard-4"`)
	custom := cfg(`custom_instance_type = { vcpu = 8, memory_mib = 24576, disk_mb = 40000 }`)
	const session = "camelrun_session.s"
	accTest(t,
		resource.TestStep{Config: named},
		resource.TestStep{
			Config: custom,
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr(session, "effective_instance_type", "custom:8:24576:40000"),
				resource.TestCheckNoResourceAttr(session, "sandbox.instance_type"),
				resource.TestCheckResourceAttr(session, "sandbox.custom_instance_type.memory_mib", "24576"),
			),
		},
		noDrift(custom),
		importStep(session, "agent_token"),
		resource.TestStep{
			Config: named,
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr(session, "effective_instance_type", "standard-4"),
				resource.TestCheckNoResourceAttr(session, "sandbox.custom_instance_type"),
			),
		},
		noDrift(named),
		resource.TestStep{Config: cfg(""), Check: resource.TestCheckResourceAttr(session, "effective_instance_type", "standard-2")},
	)
}

func TestAccDefinitionAndAgentFromIt(t *testing.T) {
	slug := acctest.RandomWithPrefix("tf-def")
	key := acctest.RandomWithPrefix("tf-from-def")
	cfg := func(instructions, skills string) string {
		return fmt.Sprintf(`
resource "camelrun_definition" "d" {
  slug         = %q
  model        = "mock/echo"
  instructions = %q
  builtins     = ["files", "bash"]
  approval_required = ["bash"]
  network      = { allowed_hosts = ["example.com"] }
  mcp_servers  = [{ name = "docs", url = "https://mcp.example.com/mcp?api_key=tf-acc-not-a-secret" }]
  mcp_server_headers_wo = { docs = { "X-Token" = "tf-acc-not-a-secret" } }
}

resource "camelrun_agent" "a" {
  key        = %q
  definition = camelrun_definition.d.slug
  skills     = %s
}
`, slug, instructions, key, skills)
	}
	accTest(t,
		resource.TestStep{
			Config: cfg("From the definition.", `["tf-*"]`),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_definition.d", "id", slug),
				resource.TestCheckResourceAttr("camelrun_definition.d", "builtins.#", "2"),
				resource.TestCheckResourceAttr("camelrun_definition.d", "mcp_servers.0.url", "https://mcp.example.com/mcp?api_key=tf-acc-not-a-secret"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "definition", slug),
				resource.TestCheckResourceAttr("camelrun_agent.a", "instructions", "From the definition."),
				resource.TestCheckResourceAttr("camelrun_agent.a", "model", "mock/echo"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "builtins.#", "2"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "network.allowed_hosts.0", "example.com"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "skills.0", "tf-*"),
			),
		},
		noDrift(cfg("From the definition.", `["tf-*"]`)),
		// The API masks the URL's credential on read; the configuration's URL is kept only when there is one.
		importStep("camelrun_definition.d", "mcp_servers.0.url"),
		resource.TestStep{
			// The definition changes, and the agent's own field: the agent is upserted with its definition again,
			// which applies the definition's new instructions.
			Config: cfg("Changed.", `["tf-*", "ops/*"]`),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_definition.d", "instructions", "Changed."),
				resource.TestCheckResourceAttr("camelrun_agent.a", "skills.#", "2"),
				resource.TestCheckResourceAttr("camelrun_agent.a", "instructions", "Changed."),
				resource.TestCheckResourceAttr("camelrun_agent.a", "builtins.#", "2"),
			),
		},
		noDrift(cfg("Changed.", `["tf-*", "ops/*"]`)),
	)
}

func TestAccSkill(t *testing.T) {
	slug := "tf-acc/" + acctest.RandString(8)
	cfg := func(body string) string {
		return fmt.Sprintf(`
resource "camelrun_skill" "s" {
  slug     = %q
  markdown = "---\nname: sql-storage\ndescription: SQL storage rules\ntags: [storage, sql]\n---\n\n# SQL\n%s\n"
  files    = { "references/notes.md" = "Use prepared statements." }
}
`, slug, body)
	}
	accTest(t,
		resource.TestStep{
			Config: cfg("Version one."),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_skill.s", "name", "sql-storage"),
				resource.TestCheckResourceAttr("camelrun_skill.s", "description", "SQL storage rules"),
				resource.TestCheckResourceAttr("camelrun_skill.s", "tags.#", "2"),
				resource.TestCheckResourceAttr("camelrun_skill.s", "version", "1"),
			),
		},
		noDrift(cfg("Version one.")),
		importStep("camelrun_skill.s"),
		resource.TestStep{
			Config: cfg("Version two."),
			Check:  resource.TestCheckResourceAttr("camelrun_skill.s", "version", "2"),
		},
		noDrift(cfg("Version two.")),
	)
}

func TestAccRepo(t *testing.T) {
	cfg := func(name string) string {
		return fmt.Sprintf(`
resource "camelrun_repo" "r" {
  name = %q
}
`, name)
	}
	accTest(t,
		resource.TestStep{
			Config: cfg("tf-acc-repo"),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestMatchResourceAttr("camelrun_repo.r", "id", regexp.MustCompile(`^repo_`)),
				resource.TestCheckResourceAttr("camelrun_repo.r", "default_ref", "refs/heads/main"),
			),
		},
		noDrift(cfg("tf-acc-repo")),
		importStep("camelrun_repo.r"),
		resource.TestStep{
			Config: cfg("tf-acc-repo-renamed"),
			ConfigPlanChecks: resource.ConfigPlanChecks{
				PreApply: []plancheck.PlanCheck{plancheck.ExpectResourceAction("camelrun_repo.r", plancheck.ResourceActionDestroyBeforeCreate)},
			},
			Check: resource.TestCheckResourceAttr("camelrun_repo.r", "name", "tf-acc-repo-renamed"),
		},
	)
}

func TestAccWebhook(t *testing.T) {
	cfg := func(enabled bool, events string, version int) string {
		return fmt.Sprintf(`
resource "camelrun_webhook" "w" {
  url               = "https://example.com/camelrun-hook"
  events            = %s
  enabled           = %t
  secret_wo         = "whsec_dGYtYWNjLW5vdC1hLXNlY3JldA=="
  secret_wo_version = %d
}
`, events, enabled, version)
	}
	var firstID string
	accTest(t,
		resource.TestStep{
			Config: cfg(true, `["run.completed"]`, 1),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestMatchResourceAttr("camelrun_webhook.w", "id", regexp.MustCompile(`^wh_`)),
				resource.TestCheckResourceAttr("camelrun_webhook.w", "events.0", "run.completed"),
				resource.TestCheckNoResourceAttr("camelrun_webhook.w", "signing_secret"),
				resource.TestCheckNoResourceAttr("camelrun_webhook.w", "secret_wo"),
				func(s *terraform.State) error {
					firstID = s.RootModule().Resources["camelrun_webhook.w"].Primary.ID
					return nil
				},
			),
		},
		noDrift(cfg(true, `["run.completed"]`, 1)),
		importStep("camelrun_webhook.w", "secret_wo_version"),
		resource.TestStep{
			Config: cfg(false, `["run.completed", "run.failed"]`, 1),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_webhook.w", "enabled", "false"),
				resource.TestCheckResourceAttr("camelrun_webhook.w", "events.#", "2"),
				func(s *terraform.State) error {
					if id := s.RootModule().Resources["camelrun_webhook.w"].Primary.ID; id != firstID {
						return fmt.Errorf("an in-place update replaced the webhook: %s -> %s", firstID, id)
					}
					return nil
				},
			),
		},
		noDrift(cfg(false, `["run.completed", "run.failed"]`, 1)),
		resource.TestStep{
			// A new secret version replaces the webhook (the API can't change a secret).
			Config: cfg(false, `["run.completed", "run.failed"]`, 2),
			ConfigPlanChecks: resource.ConfigPlanChecks{
				PreApply: []plancheck.PlanCheck{plancheck.ExpectResourceAction("camelrun_webhook.w", plancheck.ResourceActionDestroyBeforeCreate)},
			},
		},
	)
}

// POST /v2/webhooks returns an existing webhook with the same URL and events (200); the provider refuses to adopt it.
func TestAccWebhookExistingIsRefused(t *testing.T) {
	cfg := `
resource "camelrun_webhook" "a" {
  url    = "https://hooks.example.com/tf-dup"
  events = ["run.completed"]
}
resource "camelrun_webhook" "b" {
  url     = camelrun_webhook.a.url
  events  = ["run.completed"]
  enabled = false
}
`
	accTest(t, resource.TestStep{Config: cfg, ExpectError: regexp.MustCompile(`already sends these events to this URL`)})
}

func TestAccWebhookGeneratedSecret(t *testing.T) {
	cfg := `
resource "camelrun_webhook" "w" {
  url = "https://example.com/generated"
}
`
	accTest(t,
		resource.TestStep{
			Config: cfg,
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestMatchResourceAttr("camelrun_webhook.w", "signing_secret", regexp.MustCompile(`^whsec_`)),
				resource.TestCheckResourceAttr("camelrun_webhook.w", "enabled", "true"),
			),
		},
		noDrift(cfg),
	)
}

func TestAccChannelHTTP(t *testing.T) {
	slug := acctest.RandomWithPrefix("tf-ch-def")
	cfg := func(name string, perDay, version int) string {
		return fmt.Sprintf(`
resource "camelrun_definition" "d" {
  slug  = %q
  model = "mock/echo"
}

resource "camelrun_channel" "c" {
  kind              = "http"
  name              = %q
  definition        = camelrun_definition.d.slug
  scope             = "user"
  limits            = { per_sender_per_minute = 5, per_sender_per_day = %d, per_channel_per_day = 900, proactive_per_day = 50 }
  agent_config      = jsonencode({ instructions = "Answer support questions." })
  secret_wo         = "tf-acc-channel-not-a-secret-%d"
  secret_wo_version = %d
}
`, slug, name, perDay, version, version)
	}
	accTest(t,
		resource.TestStep{
			Config: cfg("support", 100, 1),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestMatchResourceAttr("camelrun_channel.c", "id", regexp.MustCompile(`^ch_`)),
				resource.TestCheckResourceAttr("camelrun_channel.c", "adapter", "http"),
				resource.TestCheckResourceAttr("camelrun_channel.c", "scope", "user"),
				resource.TestCheckResourceAttr("camelrun_channel.c", "limits.per_sender_per_day", "100"),
				resource.TestCheckResourceAttr("camelrun_channel.c", "has_secret", "true"),
				resource.TestMatchResourceAttr("camelrun_channel.c", "webhook_url", regexp.MustCompile(`/v2/channels/ch_.*/inbound$`)),
			),
		},
		noDrift(cfg("support", 100, 1)),
		importStep("camelrun_channel.c", "agent_config", "secret_wo_version", "pair_url", "pairing_code"),
		resource.TestStep{
			Config: cfg("support-renamed", 150, 2),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_channel.c", "name", "support-renamed"),
				resource.TestCheckResourceAttr("camelrun_channel.c", "limits.per_sender_per_day", "150"),
			),
		},
		noDrift(cfg("support-renamed", 150, 2)),
	)
}

func TestAccChannelTelegram(t *testing.T) {
	slug := acctest.RandomWithPrefix("tf-tg-def")
	cfg := func(name string) string {
		return fmt.Sprintf(`
resource "camelrun_definition" "d" {
  slug  = %q
  model = "mock/echo"
}

resource "camelrun_channel" "tg" {
  kind                   = "telegram"
  name                   = %q
  definition             = camelrun_definition.d.slug
  credentials_wo         = { botToken = "123456:tf-acc-not-a-real-bot-token-xx" }
  credentials_wo_version = 1
  access                 = { mode = "allowlist", allow = ["1001", "1002"] }
}
`, slug, name)
	}
	accTest(t,
		resource.TestStep{
			Config: cfg("tg-bot"),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_channel.tg", "adapter", "telegram"),
				resource.TestCheckResourceAttr("camelrun_channel.tg", "access.mode", "allowlist"),
				resource.TestCheckResourceAttr("camelrun_channel.tg", "access.allow.#", "2"),
				resource.TestCheckResourceAttrSet("camelrun_channel.tg", "credentials.botToken"),
				resource.TestCheckNoResourceAttr("camelrun_channel.tg", "credentials_wo"),
			),
		},
		noDrift(cfg("tg-bot")),
		importStep("camelrun_channel.tg", "credentials_wo_version", "pair_url", "pairing_code"),
		resource.TestStep{Config: cfg("tg-bot-2"), Check: resource.TestCheckResourceAttr("camelrun_channel.tg", "name", "tg-bot-2")},
		noDrift(cfg("tg-bot-2")),
	)
}

func TestAccSchedule(t *testing.T) {
	key := acctest.RandomWithPrefix("tf-sched")
	cfg := func(prompt string, enabled bool) string {
		return fmt.Sprintf(`
resource "camelrun_agent" "a" {
  key   = %q
  model = "mock/echo"
}

resource "camelrun_schedule" "s" {
  agent     = camelrun_agent.a.id
  prompt    = %q
  cron      = "0 9 * * 1-5"
  time_zone = "America/Chicago"
  enabled   = %t
}
`, key, prompt, enabled)
	}
	accTest(t,
		resource.TestStep{
			Config: cfg("Send the daily report.", true),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestMatchResourceAttr("camelrun_schedule.s", "schedule_id", regexp.MustCompile(`^sch_`)),
				resource.TestCheckResourceAttr("camelrun_schedule.s", "cron", "0 9 * * 1-5"),
				resource.TestCheckResourceAttrSet("camelrun_schedule.s", "next_due_at"),
			),
		},
		noDrift(cfg("Send the daily report.", true)),
		importStep("camelrun_schedule.s"),
		resource.TestStep{
			Config: cfg("Send the weekly report.", false),
			ConfigPlanChecks: resource.ConfigPlanChecks{
				PreApply: []plancheck.PlanCheck{plancheck.ExpectResourceAction("camelrun_schedule.s", plancheck.ResourceActionUpdate)},
			},
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_schedule.s", "prompt", "Send the weekly report."),
				resource.TestCheckResourceAttr("camelrun_schedule.s", "enabled", "false"),
			),
		},
		noDrift(cfg("Send the weekly report.", false)),
	)
}

func TestAccToken(t *testing.T) {
	cfg := func(name string) string {
		return fmt.Sprintf(`
resource "camelrun_token" "t" {
  name   = %q
  scopes = ["agent:read", "repo:read"]
}
`, name)
	}
	accTest(t,
		resource.TestStep{
			Config: cfg("tf-acc-reader"),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestMatchResourceAttr("camelrun_token.t", "token", regexp.MustCompile(`^cr_live_`)),
				resource.TestCheckResourceAttr("camelrun_token.t", "scopes.#", "2"),
			),
		},
		noDrift(cfg("tf-acc-reader")),
		importStep("camelrun_token.t", "token"),
		resource.TestStep{
			Config: cfg("tf-acc-reader-2"),
			ConfigPlanChecks: resource.ConfigPlanChecks{
				PreApply: []plancheck.PlanCheck{plancheck.ExpectResourceAction("camelrun_token.t", plancheck.ResourceActionDestroyBeforeCreate)},
			},
			Check: resource.TestMatchResourceAttr("camelrun_token.t", "token", regexp.MustCompile(`^cr_live_`)),
		},
	)
}

func TestAccProviderKey(t *testing.T) {
	cfg := func(baseURL string, version int) string {
		return fmt.Sprintf(`
resource "camelrun_provider_key" "p" {
  provider_name          = "openrouter"
  api_key_wo             = "sk-or-tf-acc-not-a-secret-%d"
  credentials_wo_version = %d
  base_url               = %q
}

resource "camelrun_provider_key" "scoped" {
  provider_name = "anthropic"
  key_scope     = "tf-acc-team"
  api_key_wo    = "sk-ant-tf-acc-not-a-secret"
  model_aliases = { "claude-x" = "claude-x-2026" }
}
`, version, version, baseURL)
	}
	accTest(t,
		resource.TestStep{
			Config: cfg("https://openrouter.ai/api/v1", 1),
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttr("camelrun_provider_key.p", "id", "openrouter"),
				resource.TestCheckResourceAttr("camelrun_provider_key.scoped", "id", "tf-acc-team/anthropic"),
				resource.TestCheckResourceAttr("camelrun_provider_key.scoped", "model_aliases.claude-x", "claude-x-2026"),
				resource.TestCheckNoResourceAttr("camelrun_provider_key.p", "api_key_wo"),
			),
		},
		noDrift(cfg("https://openrouter.ai/api/v1", 1)),
		importStep("camelrun_provider_key.p", "credentials_wo_version"),
		importStep("camelrun_provider_key.scoped"),
		resource.TestStep{
			Config: cfg("https://gateway.example.com/openrouter/v1", 2),
			Check:  resource.TestCheckResourceAttr("camelrun_provider_key.p", "base_url", "https://gateway.example.com/openrouter/v1"),
		},
		noDrift(cfg("https://gateway.example.com/openrouter/v1", 2)),
	)
}

func TestAccDataSources(t *testing.T) {
	key := acctest.RandomWithPrefix("tf-ds")
	cfg := fmt.Sprintf(`
resource "camelrun_agent" "a" {
  key   = %q
  model = "mock/echo"
  builtins = ["files"]
}

data "camelrun_account" "me" {}

data "camelrun_models" "all" {
  include_unavailable = true
}

data "camelrun_model" "first" {
  id = data.camelrun_models.all.models[0].id
}

data "camelrun_agent" "a" {
  id_or_key = camelrun_agent.a.key
}

data "camelrun_agents" "mine" {
  prefix     = %q
  depends_on = [camelrun_agent.a]
}
`, key, key)
	accTest(t,
		resource.TestStep{
			Config: cfg,
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttrSet("data.camelrun_account.me", "tenant_id"),
				resource.TestCheckResourceAttrSet("data.camelrun_account.me", "name"),
				resource.TestCheckResourceAttrSet("data.camelrun_account.me", "default_model"),
				resource.TestMatchResourceAttr("data.camelrun_models.all", "models.#", regexp.MustCompile(`^[1-9]`)),
				resource.TestCheckResourceAttrPair("data.camelrun_model.first", "id", "data.camelrun_models.all", "models.0.id"),
				resource.TestCheckResourceAttrPair("data.camelrun_agent.a", "id", "camelrun_agent.a", "id"),
				resource.TestCheckResourceAttr("data.camelrun_agent.a", "builtins.0", "files"),
				resource.TestCheckResourceAttr("data.camelrun_agents.mine", "agents.#", "1"),
				resource.TestCheckResourceAttrPair("data.camelrun_agents.mine", "agents.0.id", "camelrun_agent.a", "id"),
				resource.TestCheckResourceAttr("data.camelrun_agents.mine", "agents.0.effective_model", "mock/echo"),
			),
		},
	)
}

func TestAccSessionMove(t *testing.T) {
	key := acctest.RandomWithPrefix("tf-move")
	cfg := func(kind string) string {
		return fmt.Sprintf(`
terraform {
  required_providers {
    camelrun = { source = "qaml-ai/camelrun" }
  }
}
resource "camelrun_%[1]s" "a" {
  key   = %q
  model = "mock/echo"
  keep_repo_on_destroy = true
  network = { allowed_hosts = ["example.com"] }
}
resource "camelrun_schedule" "s" {
  agent = camelrun_%[1]s.a.id
  prompt = "Daily report"
  cron = "0 9 * * *"
}
resource "camelrun_schedule" "by_key" {
  agent = camelrun_%[1]s.a.key
  prompt = "Evening report"
  cron = "0 18 * * *"
}
`, kind, key)
	}
	moved := cfg("session") + `
moved {
  from = camelrun_agent.a
  to   = camelrun_session.a
}
data "camelrun_session" "lookup" {
  id_or_key = camelrun_session.a.key
}
`
	byKey := importStep("camelrun_session.a", "agent_token", "keep_repo_on_destroy")
	byKey.ImportStateId = key
	t.Setenv(resource.EnvTfAccProviderNamespace, RegistryNamespace)
	accTest(t,
		resource.TestStep{Config: cfg("agent")},
		resource.TestStep{
			Config: moved,
			ConfigPlanChecks: resource.ConfigPlanChecks{
				PreApply: []plancheck.PlanCheck{
					plancheck.ExpectResourceAction("camelrun_session.a", plancheck.ResourceActionNoop),
					plancheck.ExpectResourceAction("camelrun_schedule.s", plancheck.ResourceActionNoop),
					plancheck.ExpectResourceAction("camelrun_schedule.by_key", plancheck.ResourceActionNoop),
				},
			},
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttrSet("camelrun_session.a", "agent_token"),
				resource.TestCheckResourceAttr("camelrun_session.a", "keep_repo_on_destroy", "true"),
				resource.TestCheckResourceAttrPair("data.camelrun_session.lookup", "id", "camelrun_session.a", "id"),
				resource.TestCheckResourceAttrPair("camelrun_schedule.s", "agent", "camelrun_session.a", "id"),
				resource.TestCheckResourceAttrPair("camelrun_schedule.by_key", "agent", "camelrun_session.a", "key"),
			),
		},
		noDrift(moved),
		byKey,
		importStep("camelrun_session.a", "agent_token", "keep_repo_on_destroy"),
		importStep("camelrun_schedule.s"),
		importStep("camelrun_schedule.by_key"),
	)
}
