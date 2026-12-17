resource "camelrun_schedule" "daily_report" {
  agent     = camelrun_session.support.id
  prompt    = "Summarize yesterday's tickets and post the report."
  cron      = "0 9 * * 1-5"
  time_zone = "America/Chicago"
}
