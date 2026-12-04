resource "camelrun_definition" "helpdesk" {
  slug         = "helpdesk"
  instructions = "You are the help desk."
  builtins     = ["files"]
}

resource "camelrun_channel" "telegram" {
  kind       = "telegram"
  name       = "help-desk-bot"
  definition = camelrun_definition.helpdesk.slug
  access     = { mode = "allowlist", allow = ["123456789"] }

  # Write-only: checked with Telegram when sent. Bump the version to send a new token.
  credentials_wo         = { botToken = var.telegram_bot_token }
  credentials_wo_version = 1
}

resource "camelrun_channel" "http" {
  kind              = "http"
  name              = "app-chat"
  definition        = camelrun_definition.helpdesk.slug
  scope             = "user"
  secret_wo         = var.http_channel_secret
  secret_wo_version = 1
}

variable "telegram_bot_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "http_channel_secret" {
  type      = string
  sensitive = true
  ephemeral = true
}
