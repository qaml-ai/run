// The Terraform example in terraform-provider-camelrun/README.md, plus a schedule on the session and an API key, as an
// Alchemy stack. main.tf next to this file is the same thing in HCL.
//
//   CAMELRUN_API_KEY=cr_live_... npx alchemy plan examples/alchemy.run.ts
//   CAMELRUN_API_KEY=cr_live_... npx alchemy deploy examples/alchemy.run.ts
//   CAMELRUN_API_KEY=cr_live_... npx alchemy destroy examples/alchemy.run.ts
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
// In a project of your own: import * as CamelRun from "@camelai/alchemy-camelrun";
import * as CamelRun from "../src/index.ts";

export default Alchemy.Stack(
  "CamelRunExample",
  {
    providers: CamelRun.providers(), // CAMELRUN_API_KEY, and CAMELRUN_BASE_URL for a self-hosted camelRun
    // .alchemy/ on disk. Secrets (agentToken, token) are stored in plain text unless you add a StateEncryption layer,
    // e.g. localState().pipe(Layer.provide(passphraseEncryption())); see the README.
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const support = yield* CamelRun.Session("support", {
      key: "support",
      model: "anthropic/claude-sonnet-5-5",
      instructions: "Answer support questions.",
      builtins: ["files", "web_fetch"],
    });

    yield* CamelRun.Schedule("daily-report", {
      agent: support.id,
      prompt: "Summarize yesterday's tickets and post the report.",
      cron: "0 9 * * 1-5",
      timeZone: "America/Chicago",
    });

    const dashboard = yield* CamelRun.Token("dashboard", {
      name: "dashboard",
      scopes: ["agent:read", "billing:read"],
    });

    return {
      sessionId: support.id,
      agentToken: support.agentToken, // Redacted: masked in the CLI output
      dashboardKey: dashboard.token,
    };
  }),
);
