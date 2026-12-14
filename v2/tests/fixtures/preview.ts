import { PreviewDO } from "../../worker/src/preview-do.ts";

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

  protected override async respond(input: string, max: number, signal: AbortSignal) {
    const history = JSON.parse(input);
    const first = history[1].content[0].text;
    if (first === "fail") throw new Error("Injected provider failure");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, first === "slow" ? 5000 : 100);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
    return (
      history.length === 2 && first === "Show me a sample order update."
        ? "Order #1042 shipped today. Expected Friday. Try asking which order we discussed."
        : "First request: " +
          first +
          " | Latest: " +
          history.at(-1).content[0].text +
          (input.includes("#1042") ? " | Order #1042" : "")
    ).slice(0, max);
  }

  async audit() {
    const sql = this.ctx.storage.sql;
    return {
      usage: sql.exec("SELECT count(*) AS pending, coalesce(sum(spent),0) AS spent, count(claim) AS active FROM previews").one(),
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
