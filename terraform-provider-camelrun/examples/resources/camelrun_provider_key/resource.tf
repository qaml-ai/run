# The account's own Anthropic key: runs on it are billed by Anthropic.
resource "camelrun_provider_key" "anthropic" {
  provider_name          = "anthropic"
  api_key_wo             = var.anthropic_api_key
  credentials_wo_version = 1
}

# A key scope: agents with key_scope = "team-a" use only its keys.
resource "camelrun_provider_key" "team_a_openrouter" {
  provider_name = "openrouter"
  key_scope     = "team-a"
  api_key_wo    = var.team_a_openrouter_key
}

variable "anthropic_api_key" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "team_a_openrouter_key" {
  type      = string
  sensitive = true
  ephemeral = true
}
