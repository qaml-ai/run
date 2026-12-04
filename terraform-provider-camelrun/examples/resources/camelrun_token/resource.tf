# A read-only key for a dashboard. The secret is returned once, when the key is made.
resource "camelrun_token" "dashboard" {
  name   = "dashboard"
  scopes = ["agent:read", "billing:read"]
}

output "dashboard_key" {
  value     = camelrun_token.dashboard.token
  sensitive = true
}
