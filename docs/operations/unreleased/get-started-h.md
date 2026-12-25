### A new Get started: your own AI builds your first agent

Get started in the console now opens on two choices, "Build my first agent" and "Show me a demo", and asks one
question: where you use AI today.

- **Claude Code, Codex, Cursor, Claude, ChatGPT or something else:** connect camelRun's hosted MCP server
  (`https://run.camelai.com/mcp`) to that tool, then paste one prompt. Your AI suggests three agents from what it
  knows about your work, waits for your pick, asks before setting up any login or key, and builds and runs the agent
  in your camelRun account. The page shows the agent when it arrives and follows its first run live. ChatGPT users on
  plans that can't add custom connectors (Free, Go, Plus, Pro) are offered the path below instead.
- **Not much yet, or "Do it here":** paste a website (or, from "Do it here", say what you want in a sentence). A `site-reader` agent in your
  account reads the site and suggests three agents; a tap builds one and runs it.
- **Show me a demo:** paste any website and watch a guide agent read it, point out what a visitor could trip on and
  answer questions with links to the pages.

Setup counts as done when an agent you chose finishes its first run. The helper sessions Get started creates
(`site-reader`, `sentence-writer`, `<site>-guide`) appear in Sessions like any other and run on your credit;
when there is none, the page offers to add credit (or asks a member to ask an admin) before starting paid
work. Onboarding events are now recorded as flow `get_started_v2`.
