data "camelrun_agents" "triage" {
  prefix = "triage-"
}

output "triage_agent_ids" {
  value = [for a in data.camelrun_agents.triage.agents : a.id]
}
