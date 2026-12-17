# The same stack as alchemy.run.ts, with the Terraform provider in terraform-provider-camelrun/.
terraform {
  required_providers {
    camelrun = { source = "qaml-ai/camelrun" }
  }
}

provider "camelrun" {} # CAMELRUN_API_KEY, and CAMELRUN_BASE_URL for a self-hosted camelRun

resource "camelrun_session" "support" {
  key          = "support"
  model        = "anthropic/claude-sonnet-5-5"
  instructions = "Answer support questions."
  builtins     = ["files", "web_fetch"]
}

resource "camelrun_schedule" "daily_report" {
  agent     = camelrun_session.support.id
  prompt    = "Summarize yesterday's tickets and post the report."
  cron      = "0 9 * * 1-5"
  time_zone = "America/Chicago"
}

resource "camelrun_token" "dashboard" {
  name   = "dashboard"
  scopes = ["agent:read", "billing:read"]
}

output "session_id" {
  value = camelrun_session.support.id
}

output "agent_token" {
  value     = camelrun_session.support.agent_token
  sensitive = true
}

output "dashboard_key" {
  value     = camelrun_token.dashboard.token
  sensitive = true
}
