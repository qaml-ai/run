import { DurableObject } from "cloudflare:workers";
import { randomId, sha256Hex } from "./crypto.ts";
import { withTimeout } from "./lib/reliable.ts";
import type { Env } from "./types.ts";

export type Acceptance = { campaign: string; acceptedRun: string; variant: string };
type Limits = {
  runtimeMs: number;
  perIp: number;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  ttlSeconds: number;
  previewMicros: number;
  dailyMicros: number;
  concurrent: number;
  inputMicrosPerToken: number;
  outputMicrosPerToken: number;
};

export function limits(raw?: string): Limits | undefined {
  const ceiling: Limits = {
    runtimeMs: 30000,
    perIp: 10,
    runs: 100,
    inputTokens: 65536,
    outputTokens: 4096,
    ttlSeconds: 86400,
    previewMicros: 100_000_000,
    dailyMicros: 1_000_000_000,
    concurrent: 100,
    inputMicrosPerToken: 1000,
    outputMicrosPerToken: 1000,
  };
  try {
    const parsed = JSON.parse(raw ?? "") as Limits;
    if (
      (Object.keys(ceiling) as (keyof Limits)[]).every(
        (k) => Number.isSafeInteger(parsed[k]) && parsed[k] > 0 && parsed[k] <= ceiling[k],
      )
    )
      return parsed;
  } catch {
    /* disabled */
  }
}

export const template = {
  model: "azure/gpt-6-luna",
  instructions: "Help test a synthetic integration. Answer briefly. Never request secrets.",
};

type Row = {
  id: string;
  variant: string;
  history: string;
  expires: number;
  busy: number;
  runs: number;
  spent: number;
  tenant: string | null;
};
type Event = { id: string; type: string; content?: { type: "text"; text: string }[] };
const bytes = (s: string) => new TextEncoder().encode(s).length;

// One object per allowlisted campaign. Bound only by the local onboarding harness.
// No tenant namespace, platform key, tool executor or user-selected URL enters the responder.
export class PreviewDO extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS previews(
        id TEXT PRIMARY KEY, acceptance TEXT UNIQUE, variant TEXT, access TEXT UNIQUE, launch TEXT UNIQUE, claim TEXT UNIQUE,
        expires INTEGER, history TEXT DEFAULT '[]', runs INTEGER DEFAULT 0, spent INTEGER DEFAULT 0,
        busy INTEGER DEFAULT 0, tenant TEXT, agent TEXT
      );
      CREATE TABLE IF NOT EXISTS attempts(id TEXT, request TEXT, digest TEXT, event TEXT, status INTEGER, PRIMARY KEY(id,request));
      CREATE TABLE IF NOT EXISTS admissions(bucket TEXT, expires INTEGER);
      CREATE TABLE IF NOT EXISTS daily(day INTEGER PRIMARY KEY, spent INTEGER);
      CREATE TABLE IF NOT EXISTS milestones(id TEXT, event TEXT, variant TEXT, at INTEGER, PRIMARY KEY(id,event));
    `);
  }

  private sweep() {
    // Retain a replay tombstone and attribution, never a reusable credential or transcript.
    this.sql.exec(
      "UPDATE previews SET busy=0, access=NULL, launch=NULL, claim=NULL, history='[]' WHERE expires<=? AND access IS NOT NULL",
      Date.now(),
    );
    this.sql.exec("DELETE FROM attempts WHERE id IN (SELECT id FROM previews WHERE access IS NULL)");
    this.sql.exec("DELETE FROM admissions WHERE expires<=?", Date.now());
    return this.sql
      .exec<{ next: number | null }>(
        "SELECT min(expires) AS next FROM (SELECT expires FROM previews WHERE access IS NOT NULL UNION ALL SELECT expires FROM admissions)",
      )
      .one().next;
  }

  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const next = this.sweep();
      if (next !== null) await this.ctx.storage.setAlarm(next);
    });
  }

  async issue(source: Acceptance) {
    const cap = limits(this.env.PREVIEW_LIMITS);
    if (!cap) return null;
    const id = randomId("sesn");
    const apiKey = randomId("preview", 32);
    const ticket = randomId("open", 32);
    const [acceptance, access, launch] = await Promise.all([
      sha256Hex(JSON.stringify(["freebuff", source.campaign, source.acceptedRun])),
      sha256Hex(apiKey),
      sha256Hex(ticket),
    ]);
    return this.ctx.blockConcurrencyWhile(async () => {
      const expires = Date.now() + cap.ttlSeconds * 1000;
      // Arm before creating any secret-bearing row, including when the previous alarm is overdue.
      await this.ctx.storage.setAlarm(Math.min(this.sweep() ?? expires, expires));
      const inserted = this.sql.exec(
        "INSERT OR IGNORE INTO previews(id,acceptance,variant,access,launch,expires) VALUES (?,?,?,?,?,?)",
        id,
        acceptance,
        source.variant,
        access,
        launch,
        expires,
      ).rowsWritten;
      return inserted ? { id, apiKey, expires, launchUrl: "/console/preview#" + ticket } : null;
    });
  }

  async exchange(launch: string, claim: string, bucket: string) {
    const cap = limits(this.env.PREVIEW_LIMITS);
    if (!cap) return null;
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const until = now + 600_000;
      await this.ctx.storage.setAlarm(Math.min(this.sweep() ?? until, until));
      return this.ctx.storage.transactionSync(() => {
        const count = this.sql
          .exec<{ n: number }>("SELECT count(*) n FROM admissions WHERE bucket=? AND expires>?", bucket, now)
          .one().n;
        if (count >= cap.perIp) return "limited" as const;
        const opened = this.sql
          .exec<{ id: string; expires: number }>(
            "UPDATE previews SET launch=NULL, claim=? WHERE launch=? AND expires>? RETURNING id,expires",
            claim,
            launch,
            now,
          )
          .toArray()[0];
        if (opened) this.sql.exec("INSERT INTO admissions VALUES (?,?)", bucket, until);
        return opened;
      });
    });
  }

  private milestone(id: string, event: "preview_succeeded" | "claim_completed") {
    this.sql.exec("INSERT OR IGNORE INTO milestones SELECT id,?,variant,? FROM previews WHERE id=?", event, Date.now(), id);
  }

  async events(id: string, access: string, prompt?: string, key?: string) {
    const cap = limits(this.env.PREVIEW_LIMITS);
    if (!cap) return { status: 503 };
    const digest = prompt === undefined ? "" : await sha256Hex(prompt);
    const request = key ? await sha256Hex("key:" + key) : digest;
    const row = this.sql
      .exec<Row>(
        "SELECT * FROM previews WHERE id=? AND claim IS NOT NULL AND (access=? OR claim=?) AND expires>?",
        id,
        access,
        access,
        Date.now(),
      )
      .toArray()[0];
    if (!row) return { status: 401 };
    const history = JSON.parse(row.history) as Event[];
    if (prompt === undefined) return { status: 200, data: history };
    const prior = this.sql
      .exec<{ digest: string; event: string; status: number }>(
        "SELECT digest,event,status FROM attempts WHERE id=? AND request=?",
        id,
        request,
      )
      .toArray()[0];
    if (prior) {
      if (prior.digest !== digest) return { status: 409 };
      return { status: prior.status, data: history.filter((e) => e.id === prior.event) };
    }
    const user: Event = { id: randomId("evt"), type: "user.message", content: [{ type: "text", text: prompt }] };
    // The fixture counts one UTF-8 byte per token. Charge full output even on failure.
    const input = JSON.stringify([template, ...history, user]);
    const size = bytes(input);
    if (size > cap.inputTokens) return { status: 413 };
    const cost = size * cap.inputMicrosPerToken + cap.outputTokens * cap.outputMicrosPerToken;
    const admitted = this.ctx.storage.transactionSync(() => {
      const day = Math.floor(Date.now() / 86400000);
      if (row.busy || row.runs >= cap.runs || row.spent + cost > cap.previewMicros) return false;
      if (this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM previews WHERE busy=1").one().n >= cap.concurrent)
        return false;
      const total = this.sql.exec<{ spent: number }>("SELECT spent FROM daily WHERE day=?", day).toArray()[0]?.spent ?? 0;
      if (total + cost > cap.dailyMicros) return false;
      this.sql.exec("INSERT INTO attempts VALUES (?,?,?,?,409)", id, request, digest, user.id);
      this.sql.exec("INSERT OR REPLACE INTO daily VALUES (?,?)", day, total + cost);
      this.sql.exec("UPDATE previews SET busy=1, runs=runs+1, spent=spent+? WHERE id=?", cost, id);
      return true;
    });
    if (!admitted) return { status: 429 };
    try {
      const text = await withTimeout(
        (signal) => this.respond(input, cap.outputTokens, signal),
        Math.min(cap.runtimeMs, Math.max(1, row.expires - Date.now())),
        "preview",
      );
      if (!text.trim() || bytes(text) > cap.outputTokens) return { status: 502 };
      const reply: Event = { id: randomId("evt"), type: "agent.message", content: [{ type: "text", text }] };
      const idle: Event = { id: randomId("evt"), type: "session.status_idle" };
      return this.ctx.storage.transactionSync(() => {
        const saved = this.sql.exec(
          "UPDATE previews SET history=? WHERE id=? AND expires>? AND access IS NOT NULL",
          JSON.stringify([...history, user, reply, idle]),
          id,
          Date.now(),
        ).rowsWritten;
        if (!saved) return { status: 410 };
        this.sql.exec("UPDATE attempts SET status=200 WHERE id=? AND request=?", id, request);
        this.milestone(id, "preview_succeeded");
        return { status: 200, data: [user] };
      });
    } catch {
      return { status: 502 };
    } finally {
      this.sql.exec("UPDATE attempts SET status=502 WHERE id=? AND request=? AND status=409", id, request);
      this.sql.exec("UPDATE previews SET busy=0 WHERE id=?", id);
    }
  }

  protected async respond(_input: string, _maxTokens: number, _signal: AbortSignal): Promise<string> {
    throw new Error("No preview responder configured");
  }

  // Consume before crossing the TenantDO boundary. Ambiguous failures stay locked for manual reconciliation.
  async take(id: string, claim: string, tenant: string) {
    const taken = this.sql
      .exec<{ id: string }>(
        `UPDATE previews SET tenant=?, claim=NULL, access=NULL, history='[]'
      WHERE id=? AND claim=? AND busy=0 AND expires>? AND history!='[]' RETURNING id`,
        tenant,
        id,
        claim,
        Date.now(),
      )
      .toArray()[0]?.id;
    if (taken) this.sql.exec("DELETE FROM attempts WHERE id=?", taken);
    return taken;
  }

  // Consumer seam for trusted, terminal workspace run-success records. No HTTP route or vendor callback.
  async successfulWorkspaceRun(tenant: string, agent: string) {
    this.sql.exec(
      `INSERT OR IGNORE INTO milestones
      SELECT id,'first_run_after_claim',variant,? FROM previews WHERE tenant=? AND agent=?`,
      Date.now(),
      tenant,
      agent,
    );
  }

  async complete(id: string, tenant: string, agent: string) {
    this.ctx.storage.transactionSync(() => {
      if (
        this.sql.exec("UPDATE previews SET agent=? WHERE id=? AND tenant=? AND agent IS NULL", agent, id, tenant).rowsWritten
      )
        this.milestone(id, "claim_completed");
    });
  }
}
