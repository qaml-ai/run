resource "camelrun_definition" "triage" {
  slug         = "triage"
  model        = "camelrun/fast"
  instructions = "Sort incoming tickets."
  builtins     = ["files", "web_fetch"]
  network      = { allowed_hosts = ["status.example.com"] }
}

# Agents made from it take every field it sets, unless they set the field themselves.
resource "camelrun_session" "triage_eu" {
  key        = "triage-eu"
  definition = camelrun_definition.triage.slug
  language   = "de"
}
