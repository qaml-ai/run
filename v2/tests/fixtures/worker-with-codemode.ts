import { WorkerEntrypoint } from "cloudflare:workers";
export * from "../../worker/src/index.ts";
export { default } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";

export class FakeClairic extends WorkerEntrypoint {
  async run(model: string, input: { model: string; state: string; fields: { invoice: { type: string } } }) {
    if (model !== "@cf/cloudflare/clairic" || input.model !== "clairic" || input.fields.invoice.type !== "text") {
      throw new Error("Unexpected extraction");
    }
    return {
      model: input.model, answers: { invoice: { type: "text", value: input.state.slice(8) } }, truncated: false,
      usage: { input_tokens: 655, output_tokens: 0, passes: 3 },
    };
  }
}
