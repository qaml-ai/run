resource "camelrun_skill" "sql_storage" {
  slug     = "camel-bots/sql-storage"
  markdown = file("${path.module}/skills/sql-storage/SKILL.md")
  files = {
    "references/sdk.d.ts" = file("${path.module}/skills/sql-storage/references/sdk.d.ts")
  }
}
