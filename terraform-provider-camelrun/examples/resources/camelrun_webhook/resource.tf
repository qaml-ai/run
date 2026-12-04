resource "camelrun_webhook" "events" {
  url     = "https://hooks.example.com/camelrun"
  events  = ["run.completed", "run.failed"]
  enabled = true

  # Write-only; bump the version to replace the webhook with a new secret.
  secret_wo         = var.webhook_secret
  secret_wo_version = 1
}

variable "webhook_secret" {
  type      = string
  sensitive = true
  ephemeral = true
}
