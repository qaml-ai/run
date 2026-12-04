data "camelrun_account" "me" {}

output "default_model" {
  value = data.camelrun_account.me.default_model
}
