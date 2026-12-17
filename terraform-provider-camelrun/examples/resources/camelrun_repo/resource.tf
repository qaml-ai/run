resource "camelrun_repo" "shared" {
  name = "shared-workspace"
}

# Two agents on one workspace. A repo given in repo_id is never deleted with an agent.
resource "camelrun_session" "writer" {
  key     = "writer"
  repo_id = camelrun_repo.shared.id
}

resource "camelrun_session" "reviewer" {
  key     = "reviewer"
  repo_id = camelrun_repo.shared.id
}
