data "camelrun_session" "support" {
  id_or_key = "support"
}

output "support_model" {
  value = jsondecode(data.camelrun_session.support.config_json).model
}
