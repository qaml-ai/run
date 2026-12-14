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
  ticketTtlSeconds: number;
  ttlSeconds: number;
  previewMicros: number;
  maxSignups: number;
  campaignMicros: number;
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
    ticketTtlSeconds: 86400,
    ttlSeconds: 86400,
    previewMicros: 100_000_000,
    maxSignups: 100,
    campaignMicros: 1_000_000_000,
    dailyMicros: 1_000_000_000,
    concurrent: 100,
    inputMicrosPerToken: 1000,
    outputMicrosPerToken: 1000,
  };
  try {
    const parsed = JSON.parse(raw ?? "") as Limits;
    if (
      parsed.ticketTtlSeconds + parsed.ttlSeconds <= 86400 &&
      (Object.keys(ceiling) as (keyof Limits)[]).every(
        (k) => Number.isSafeInteger(parsed[k]) && parsed[k] > 0 && parsed[k] <= ceiling[k],
      )
    )
      return parsed;
  } catch {
    /* disabled */
  }
}

export const template = Object.freeze({
  model: "azure/gpt-6-luna",
  instructions: "Help test a synthetic integration. Answer briefly. Never request secrets.",
});

// Synthetic contract only. The provider sees no bindings, secrets, user-selected model or tools.
export type PreviewCall = Readonly<{
  model: typeof template.model;
  input: string;
  inputTokens: number;
  outputLimit: number;
}>;
export type PreviewResult =
  | { status: "completed"; model: string; text: string; inputTokens: number; outputTokens: number }
  | { status: "cancelled" | "unknown" };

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
  private cancellation = new AbortController();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS stop(id INTEGER PRIMARY KEY CHECK(id=1));
      CREATE TABLE IF NOT EXISTS previews(
        id TEXT PRIMARY KEY, acceptance TEXT UNIQUE, variant TEXT, access TEXT UNIQUE, launch TEXT UNIQUE, claim TEXT UNIQUE,
        expires INTEGER, hard_expires INTEGER NOT NULL, history TEXT DEFAULT '[]', runs INTEGER DEFAULT 0, spent INTEGER DEFAULT 0,
        busy INTEGER DEFAULT 0, tenant TEXT, agent TEXT, agent_first INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS attempts(id TEXT, request TEXT, digest TEXT, event TEXT, status INTEGER, PRIMARY KEY(id,request));
      CREATE TABLE IF NOT EXISTS admissions(bucket TEXT, expires INTEGER);
      CREATE TABLE IF NOT EXISTS daily(day INTEGER PRIMARY KEY, reserved INTEGER, admitted INTEGER,
        verified INTEGER DEFAULT 0, measured INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS milestones(id TEXT, event TEXT, variant TEXT, at INTEGER, PRIMARY KEY(id,event));
    `);
  }

  protected now() {
    return Date.now();
  }

  private sweep() {
    const now = this.now();
    // A launch still present at expiry never activated. Count it once before erasing its digest.
    this.sql.exec(
      `INSERT OR IGNORE INTO milestones
      SELECT id,'expired_before_activation',variant,expires FROM previews
      WHERE expires<=? AND launch IS NOT NULL AND agent_first=0`,
      now,
    );
    // Retain a replay tombstone and attribution, never a reusable credential or transcript.
    this.sql.exec(
      "UPDATE previews SET access=NULL, launch=NULL, claim=NULL, history='[]' WHERE expires<=? AND access IS NOT NULL",
      now,
    );
    this.sql.exec("DELETE FROM attempts WHERE id IN (SELECT id FROM previews WHERE access IS NULL)");
    this.sql.exec("DELETE FROM admissions WHERE expires<=?", now);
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

  // Fixture control plane only. There is no customer or partner route for this operation.
  async setStopped(stop: boolean) {
    this.ctx.storage.transactionSync(() => {
      if (stop) {
        this.sql.exec("INSERT OR IGNORE INTO stop VALUES(1)");
        this.sql.exec("UPDATE previews SET launch=NULL, claim=NULL, access=NULL, history='[]' WHERE access IS NOT NULL");
        this.sql.exec("DELETE FROM attempts");
      } else {
        this.sql.exec("DELETE FROM stop");
      }
    });
    if (stop) this.cancellation.abort();
    else if (this.cancellation.signal.aborted) this.cancellation = new AbortController();
  }

  private atIpLimit(bucket: string, now: number, limit: number) {
    return (
      this.sql.exec<{ n: number }>("SELECT count(*) n FROM admissions WHERE bucket=? AND expires>?", bucket, now).one().n >=
      limit
    );
  }

  async issue(source: Acceptance, bucket?: string) {
    const cap = limits(this.env.PREVIEW_LIMITS);
    if (!cap) return null;
    const id = randomId("sesn");
    const apiKey = randomId("preview", 32);
    const ticket = randomId("open", 32);
    const [acceptance, access, launch] = await Promise.all([
      sha256Hex(JSON.stringify([bucket ? "camelrun" : "freebuff", source.campaign, source.acceptedRun])),
      sha256Hex(apiKey),
      sha256Hex(ticket),
    ]);
    return this.ctx.blockConcurrencyWhile(async () => {
      if (this.sql.exec("SELECT id FROM stop").toArray().length) return "stopped" as const;
      // Replay tombstones also keep expired or claimed signups in the lifetime cohort.
      if (this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM previews").one().n >= cap.maxSignups)
        return "full" as const;
      const now = this.now();
      const until = now + 600_000;
      if (bucket && this.atIpLimit(bucket, now, cap.perIp)) return "full" as const;
      const expires = now + (bucket ? cap.ttlSeconds : cap.ticketTtlSeconds) * 1000;
      const hardExpires = bucket ? expires : expires + cap.ttlSeconds * 1000;
      // Arm before creating any secret-bearing row, including when the previous alarm is overdue.
      await this.ctx.storage.setAlarm(Math.min(this.sweep() ?? expires, expires, bucket ? until : expires));
      return this.ctx.storage.transactionSync(() => {
        const inserted = this.sql.exec(
          "INSERT OR IGNORE INTO previews(id,acceptance,variant,access,launch,expires,hard_expires,agent_first) VALUES (?,?,?,?,?,?,?,?)",
          id,
          acceptance,
          source.variant,
          access,
          launch,
          expires,
          hardExpires,
          bucket ? 1 : 0,
        ).rowsWritten;
        if (inserted && bucket) this.sql.exec("INSERT INTO admissions VALUES (?,?)", bucket, until);
        return inserted
          ? { id, apiKey, ticketExpires: expires, hardExpires, launchUrl: "/console/preview#" + ticket }
          : null;
      });
    });
  }

  async exchange(launch: string, claim: string, bucket: string) {
    const cap = limits(this.env.PREVIEW_LIMITS);
    if (!cap) return null;
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = this.now();
      const until = now + 600_000;
      // The interval between ticket and absolute deadlines pins the original active duration.
      // Arm for the actual deadline even if configuration changed between issuance and exchange.
      const next = this.sweep();
      const ticket = this.sql
        .exec<{ expires: number; hard_expires: number; agent_first: number }>(
          // The invite holder must prove a successful agent turn before the human can open the link.
          `SELECT expires,hard_expires,agent_first FROM previews
           WHERE launch=? AND expires>? AND (agent_first=0 OR history!='[]')`,
          launch,
          now,
        )
        .toArray()[0];
      if (!ticket) return null;
      const duration = Math.min(cap.ttlSeconds * 1000, ticket.hard_expires - ticket.expires);
      const activeUntil = ticket.agent_first ? ticket.expires : Math.min(now + duration, ticket.hard_expires);
      await this.ctx.storage.setAlarm(Math.min(next ?? until, until, activeUntil));
      return this.ctx.storage.transactionSync(() => {
        // A first-party invite already consumed its IP admission and started its active clock.
        if (!ticket.agent_first && this.atIpLimit(bucket, now, cap.perIp)) return "limited" as const;
        const opened = this.sql
          .exec<{ id: string; expires: number }>(
            "UPDATE previews SET launch=NULL, claim=?, expires=? WHERE launch=? AND expires>? RETURNING id,expires",
            claim,
            activeUntil,
            launch,
            this.now(),
          )
          .toArray()[0];
        if (opened && !ticket.agent_first) this.sql.exec("INSERT INTO admissions VALUES (?,?)", bucket, until);
        return opened && { ...opened, maxAge: Math.ceil((opened.expires - now) / 1000) };
      });
    });
  }

  private milestone(id: string, event: "preview_succeeded" | "claim_completed") {
    this.sql.exec("INSERT OR IGNORE INTO milestones SELECT id,?,variant,? FROM previews WHERE id=?", event, this.now(), id);
  }

  async events(id: string, access: string, prompt?: string, key?: string) {
    const cap = limits(this.env.PREVIEW_LIMITS);
    if (!cap) return { status: 503 };
    const digest = prompt === undefined ? "" : await sha256Hex(prompt);
    const request = key ? await sha256Hex("key:" + key) : digest;
    const row = this.sql
      .exec<Row>(
        "SELECT * FROM previews WHERE id=? AND (agent_first=1 OR claim IS NOT NULL) AND (access=? OR claim=?) AND expires>?",
        id,
        access,
        access,
        this.now(),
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
    const day = Math.floor(this.now() / 86400000);
    const admitted = this.ctx.storage.transactionSync(() => {
      if (row.busy || row.runs >= cap.runs || row.spent + cost > cap.previewMicros) return false;
      if (this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM previews WHERE busy=1").one().n >= cap.concurrent)
        return false;
      const total =
        this.sql.exec<{ reserved: number }>("SELECT reserved FROM daily WHERE day=?", day).toArray()[0]?.reserved ?? 0;
      const lifetime = this.sql.exec<{ n: number }>("SELECT coalesce(sum(reserved),0) AS n FROM daily").one().n;
      if (total + cost > cap.dailyMicros || lifetime + cost > cap.campaignMicros) return false;
      this.sql.exec("INSERT INTO attempts VALUES (?,?,?,?,409)", id, request, digest, user.id);
      this.sql.exec(
        `INSERT INTO daily(day,reserved,admitted) VALUES (?,?,1)
        ON CONFLICT(day) DO UPDATE SET reserved=reserved+excluded.reserved, admitted=admitted+1`,
        day,
        cost,
      );
      this.sql.exec("UPDATE previews SET busy=1, runs=runs+1, spent=spent+? WHERE id=?", cost, id);
      return true;
    });
    if (!admitted) return { status: 429 };
    // Never release a reservation. Observed charges are for reconciliation, never extra allowance.
    const call: PreviewCall = Object.freeze({
      model: template.model,
      input,
      inputTokens: size,
      outputLimit: cap.outputTokens,
    });
    let pending: Promise<PreviewResult> | undefined;
    let settled = false;
    try {
      const response = await withTimeout(
        (signal) => {
          pending = this.respond(call, signal).finally(() => {
            settled = true;
          });
          return pending;
        },
        Math.min(cap.runtimeMs, Math.max(1, row.expires - this.now())),
        "preview",
        { signal: this.cancellation.signal },
      );
      if (
        response.status !== "completed" ||
        response.model !== call.model ||
        response.inputTokens !== size ||
        typeof response.text !== "string" ||
        !response.text.trim() ||
        response.outputTokens !== bytes(response.text) ||
        response.outputTokens > call.outputLimit
      )
        return { status: 502 };
      const text = response.text;
      const measured = size * cap.inputMicrosPerToken + response.outputTokens * cap.outputMicrosPerToken;
      const reply: Event = { id: randomId("evt"), type: "agent.message", content: [{ type: "text", text }] };
      const idle: Event = { id: randomId("evt"), type: "session.status_idle" };
      return this.ctx.storage.transactionSync(() => {
        const saved = this.sql.exec(
          "UPDATE previews SET history=? WHERE id=? AND expires>? AND access IS NOT NULL",
          JSON.stringify([...history, user, reply, idle]),
          id,
          this.now(),
        ).rowsWritten;
        if (!saved) return { status: 410 };
        this.sql.exec("UPDATE daily SET verified=verified+1, measured=measured+? WHERE day=?", measured, day);
        this.sql.exec("UPDATE attempts SET status=200 WHERE id=? AND request=?", id, request);
        this.milestone(id, "preview_succeeded");
        return { status: 200, data: [user] };
      });
    } catch {
      return { status: 502 };
    } finally {
      this.sql.exec("UPDATE attempts SET status=502 WHERE id=? AND request=? AND status=409", id, request);
      // A timeout can precede cancellation acknowledgement. Keep the slot through actual settlement,
      // even if the session expires. A crash with unknown state requires reconciliation.
      const release = () => {
        this.sql.exec("UPDATE previews SET busy=0 WHERE id=?", id);
      };
      if (pending && !settled) this.ctx.waitUntil(pending.then(release, release));
      else release();
    }
  }

  protected async respond(_call: PreviewCall, _signal: AbortSignal): Promise<PreviewResult> {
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
        this.now(),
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
      this.now(),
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
