import { PreviewDO, type PreviewCall, type PreviewResult } from "../../worker/src/preview-do.ts";

export class FixturePreviewDO extends PreviewDO {
  private offsetMs = 0;

  protected override now() {
    return Date.now() + this.offsetMs;
  }

  async advance(seconds: number) {
    if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error("Invalid fixture time");
    this.offsetMs += seconds * 1000;
    await this.alarm();
  }

  private fault?: string;

  async failNext(fault: string) {
    this.fault = fault;
  }

  protected override async respond(call: PreviewCall, signal: AbortSignal): Promise<PreviewResult> {
    const { model, input, inputTokens, outputLimit } = call;
    const encoder = new TextEncoder();
    if (model !== "azure/gpt-6-luna" || inputTokens !== encoder.encode(input).length)
      throw new Error("Invalid fixture request");
    const fault = this.fault;
    this.fault = undefined;
    if (fault === "unknown" || fault === "cancelled") return { status: fault };
    if (fault === "late") {
      // The caller's deadline expires before the synthetic provider confirms cancellation.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return { status: "cancelled" };
    }
    const history = JSON.parse(input);
    const first = history[1].content[0].text;
    if (first === "fail") throw new Error("Injected provider failure");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, history.at(-1).content[0].text === "slow" ? 5000 : 100);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
    const full =
      history.length === 2 && first === "Show me a sample order update."
        ? "Order #1042 shipped today. Expected Friday. Try asking which order we discussed."
        : "First request: " +
          first +
          " | Latest: " +
          history.at(-1).content[0].text +
          (input.includes("#1042") ? " | Order #1042" : "");
    let text = "";
    let outputTokens = 0;
    for (const character of full) {
      const n = encoder.encode(character).length;
      if (outputTokens + n > outputLimit) break;
      text += character;
      outputTokens += n;
    }
    if (fault === "overflow") text = "x".repeat(outputLimit + 1);
    return {
      status: "completed",
      model: fault === "fallback" ? "unapproved" : model,
      text,
      inputTokens,
      outputTokens: fault === "underreport" ? 0 : encoder.encode(text).length,
    };
  }

  async audit() {
    const sql = this.ctx.storage.sql;
    return {
      ledger: sql
        .exec(
          `SELECT coalesce(sum(reserved),0) reserved,coalesce(sum(measured),0) measured,
        coalesce(sum(admitted),0) admitted, coalesce(sum(verified),0) verified FROM daily`,
        )
        .one(),
      busy: sql.exec("SELECT count(*) n FROM previews WHERE busy=1").one().n,
      usage: sql
        .exec("SELECT count(*) AS pending, coalesce(sum(spent),0) AS spent, count(claim) AS active FROM previews")
        .one(),
      events: sql.exec("SELECT id, event, variant FROM milestones").toArray(),
      clean:
        sql
          .exec(
            "SELECT count(*) n FROM previews WHERE access IS NOT NULL OR launch IS NOT NULL OR claim IS NOT NULL OR history!='[]'",
          )
          .one().n === 0,
    };
  }
}
