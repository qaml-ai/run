data "camelrun_models" "anthropic" {
  provider_name = "anthropic"
}

output "anthropic_models" {
  value = [for m in data.camelrun_models.anthropic.models : m.id]
}
