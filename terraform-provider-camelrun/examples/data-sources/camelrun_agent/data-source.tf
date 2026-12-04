data "camelrun_agent" "support" {
  id_or_key = "support"
}

output "support_model" {
  value = jsondecode(data.camelrun_agent.support.config_json).model
}
