data "camelrun_model" "sonnet" {
  id = "anthropic/claude-sonnet-5-5"
}

output "sonnet_available" {
  value = data.camelrun_model.sonnet.available
}
