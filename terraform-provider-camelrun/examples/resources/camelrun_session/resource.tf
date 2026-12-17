resource "camelrun_session" "support" {
  key          = "support"
  model        = "anthropic/claude-sonnet-5-5"
  instructions = "You answer customer support questions. Be concise."
  builtins     = ["files", "bash", "web_fetch", "skills"]
  skills       = ["support/*"]

  approval_required = ["bash"]

  network = {
    allowed_hosts    = ["docs.example.com", "*.example.com"]
    package_managers = true
  }

  mcp_servers = [{
    name = "docs"
    url  = "https://mcp.example.com/mcp"
  }]
  # Write-only: never stored in state. Bump headers_wo_version to send new values.
  mcp_server_headers_wo = {
    docs = { Authorization = "Bearer ${var.docs_mcp_token}" }
  }
  headers_wo_version = 1

  tools = [{
    name        = "lookupOrder"
    description = "Look up an order by id"
    url         = "https://api.example.com/tools/lookup-order"
    parameters = jsonencode({
      type       = "object"
      properties = { id = { type = "string" } }
      required   = ["id"]
    })
  }]

  sandbox = {
    instance_type = "standard-3"
    packages      = { pip = ["pandas"], system = ["units"] }
    env           = { TZ = "UTC" }
  }

  dreaming        = { enabled = true, idle_seconds = 3600 }
  spend_limit_usd = 25

  # Keep the repo camelRun provisioned for the agent when it is destroyed.
  keep_repo_on_destroy = true
}

variable "docs_mcp_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

output "support_agent_token" {
  value     = camelrun_session.support.agent_token
  sensitive = true
}
