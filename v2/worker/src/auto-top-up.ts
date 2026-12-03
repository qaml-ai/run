import { billingPage, creditPrice, isAutoTopUpReadOrOff, PURPOSE, stripeFetch, stripeRequest, type StripeObject } from "./billing-stripe.ts";
import { nextMonthStartUtc } from "./funding-guard.ts";
import { isSuspended } from "./abuse-controls.ts";
import { recordCriticalSignal } from "./critical-signal.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";
import type { TenantProfile } from "./tenant-do.ts";

export const AUTO_TOP_UP_JOB = "tenant:auto-top-up";
export type AutoTopUpAction = "read" | "settings" | "card" | "complete" | "remove";
export type AutoTopUpAuth = Pick<AuthContext, "kind" | "keyId" | "scopes">;
const LOOKUP_DELAY = 10 * 60_000;
/**
 * Lock state for an account with no row yet: a dispute that arrived with the flag off or while it propagated, and
 * ops unlocks of it. Its revision only grows, so a replayed unlock can't clear a newer dispute, and the row starts
 * from it when one is created.
 */
const PENDING = "auto_top_up_pending_lock";
type Pending = { revision: number; locked: boolean };
type Row = {
  revision: number; enabled: number; locked: number; threshold_cents: number; amount_cents: number; off_reason: string | null;
  customer_id: string | null; payment_method_id: string | null; card_brand: string | null; card_last4: string | null;
  setup_session_id: string | null; attempt_id: string | null; attempt_state: "open" | "unknown" | null;
  attempt_amount_cents: number | null; attempt_customer_id: string | null; attempt_payment_method_id: string | null;
  attempt_created_at: number | null;
};

const invalid = (message: string) => new ApiError(400, "invalid_request", message);
const badStripe = () => new ApiError(502, "stripe_unavailable", "Stripe didn't save the card as expected. Try adding it again.");

// V2-L28. The tenant owns the card and the single outstanding charge. Only the alarm sends money.
export class AutoTopUp {
  private readonly env: Env;
  private readonly storage: DurableObjectStorage;
  private readonly profile: () => TenantProfile;
  private readonly monthSpend: () => number;
  private readonly schedule: (time?: number) => Promise<void>;
  private readonly credit: (input: { refId: string; amountUsd: number; note: string }) => void;
  private readonly canEnableCharges: (auth: AutoTopUpAuth) => boolean;

  constructor(env: Env, storage: DurableObjectStorage, profile: AutoTopUp["profile"], monthSpend: AutoTopUp["monthSpend"],
    schedule: AutoTopUp["schedule"], credit: AutoTopUp["credit"], canEnableCharges: AutoTopUp["canEnableCharges"]) {
    this.env = env;
    this.storage = storage;
    this.profile = profile;
    this.monthSpend = monthSpend;
    this.schedule = schedule;
    this.credit = credit;
    this.canEnableCharges = canEnableCharges;
  }

  private get sql() { return this.storage.sql; }

  private row(): Row | undefined {
    if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE name='auto_top_up'").toArray().length)
      return this.sql.exec<Row>("SELECT * FROM auto_top_up WHERE id = 1").toArray()[0];
  }

  private write(settings: string, ...values: SqlStorageValue[]) {
    const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(auto_top_up)").toArray();
    if (!columns.length) {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS auto_top_up (
        id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 0,
        threshold_cents INTEGER NOT NULL DEFAULT 500, amount_cents INTEGER NOT NULL DEFAULT 2000,
        customer_id TEXT, payment_method_id TEXT, card_brand TEXT, card_last4 TEXT, setup_session_id TEXT,
        off_reason TEXT, locked INTEGER NOT NULL DEFAULT 0, attempt_id TEXT, attempt_state TEXT,
        attempt_amount_cents INTEGER, attempt_customer_id TEXT, attempt_payment_method_id TEXT, attempt_created_at INTEGER
      )`);
    } else if (!columns.some(column => column.name === "revision")) {
      this.sql.exec("ALTER TABLE auto_top_up ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    }
    const pending = this.pending();
    if (this.sql.exec("INSERT OR IGNORE INTO auto_top_up (id) VALUES (1)").rowsWritten && pending) {
      this.sql.exec("UPDATE auto_top_up SET revision=?, locked=?, off_reason=? WHERE id=1",
        pending.revision, Number(pending.locked), pending.locked ? "disputed" : null);
      this.storage.kv.delete(PENDING);
    }
    return this.sql.exec(`UPDATE auto_top_up SET revision=revision+1, ${settings}`, ...values);
  }

  summary(cap = this.profile().monthlyCapUsd, spend = this.monthSpend()) {
    const r = this.row();
    return { revision: this.revisionOf(r), enabled: !!r?.enabled, thresholdUsd: (r?.threshold_cents ?? 500) / 100, amountUsd: (r?.amount_cents ?? 2000) / 100,
      card: r?.payment_method_id ? { brand: r.card_brand, last4: r.card_last4 } : null, offReason: r?.off_reason ?? null,
      locked: this.isLocked(r), pending: r?.attempt_state === "open" ? "charging" : r?.attempt_state === "unknown" ? "unconfirmed" : null,
      capReached: !!r?.enabled && cap > 0 && spend >= cap };
  }

  tracksCharges() { return this.env.STRIPE_AUTO_TOP_UP === "on" || !!this.row(); }

  private pending() { return this.storage.kv.get<Pending>(PENDING); }
  private revisionOf(r: Row | undefined) { return r ? r.revision ?? 0 : this.pending()?.revision ?? 0; }
  private isLocked(r: Row | undefined) { return r ? !!r.locked : !!this.pending()?.locked; }

  /** `onlyIfOn` keeps an earlier, more useful reason on an account that is already off. */
  turnOff(reason: string, onlyIfOn = false) {
    const r = this.row();
    if (r && (!onlyIfOn || r.enabled)) this.write("enabled=0, off_reason=?", reason);
  }

  dispute() {
    // Recorded whatever the flag says, so a dispute that lands while the flag propagates still locks the account.
    // Without a row it waits in storage and locks the row when one is created, leaving the account as on main.
    if (this.row()) this.write("enabled=0, off_reason='disputed', locked=1");
    else this.storage.kv.put(PENDING, { revision: this.revisionOf(undefined) + 1, locked: true } satisfies Pending);
    if (this.tracksCharges()) this.alert("auto_top_up_disputed");
    return true;
  }

  /** Ops unlock names the revision it read, so a replayed unlock can't clear a lock from a newer dispute. */
  unlock(revision: number, attemptId?: string) {
    const r = this.row();
    if (revision !== this.revisionOf(r)) throw new ApiError(409, "auto_top_up_changed", "Auto top-up changed since you read it. Read it again and retry.");
    const locked = r ? r.locked : Number(this.isLocked(r));
    if (!r && locked) this.storage.kv.put(PENDING, { revision: revision + 1, locked: false } satisfies Pending);
    const clearedAttempt = r?.attempt_state === "unknown" && r.attempt_id === attemptId ? r.attempt_id : null;
    if (clearedAttempt) this.clearAttempt(clearedAttempt);
    if (r?.locked) this.write("locked=0");
    return { locked, clearedAttempt };
  }

  assertCreditCustomer(customer: string | null, refId: string) {
    const r = this.row();
    if (customer && (customer === r?.customer_id || customer === r?.attempt_customer_id)) return;
    this.alert("stripe_credit_conflict", { refId });
    throw new ApiError(502, "stripe_credit_conflict", "The Stripe customer does not match this account");
  }

  private alert(event: "auto_top_up_unconfirmed" | "auto_top_up_disputed" | "stripe_credit_conflict", fields: { attempt?: string; refId?: string } = {}) {
    const tenantId = this.profile().id;
    console.error(JSON.stringify({ event, tenantId, ...fields }));
    recordCriticalSignal(this.env.ANALYTICS, event, { tenantId, detail: fields.attempt ?? fields.refId ?? tenantId });
  }

  async change(auth: AutoTopUpAuth, action: AutoTopUpAction, body: unknown, requestUrl: string) {
    const readOrOff = isAutoTopUpReadOrOff(action, body);
    if (this.env.STRIPE_AUTO_TOP_UP !== "on" && (!readOrOff || !this.row())) return null;
    if (action === "read") return this.summary();
    if (!readOrOff && !this.canEnableCharges(auth)) {
      throw new ApiError(403, "auto_top_up_forbidden", "This sign-in can't turn on auto top-up, change it or add a card. Any API key can read it or turn it off.");
    }
    const fields = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
    if (!fields) throw invalid("Expected a JSON object");
    const r = this.row();
    // A turn-off on an account with no row (never enrolled, or the flag going off) has nothing to turn off: no row.
    if (readOrOff && !r) return this.summary();
    if (action === "card") return this.setup(r, requestUrl);
    if (action === "complete") await this.complete(r, fields.sessionId);
    if (action === "remove" && r) this.write("payment_method_id=NULL, card_brand=NULL, card_last4=NULL, setup_session_id=NULL, enabled=0, off_reason='card_removed'");
    if (action === "settings") {
      const { enabled, thresholdUsd, amountUsd, revision } = fields;
      if ((enabled === undefined && thresholdUsd === undefined && amountUsd === undefined) || Object.keys(fields).some(k => !["enabled", "thresholdUsd", "amountUsd", "revision"].includes(k)) ||
          (enabled !== undefined && typeof enabled !== "boolean")) throw invalid("Expected enabled, thresholdUsd or amountUsd");
      const turningOn = enabled === true && !r?.enabled;
      // Any request that says enabled:true, or names a revision, must match the current one: a replayed turn-on
      // that also carries settings can't overwrite newer settings while it's already on.
      if ((enabled === true || revision !== undefined) && revision !== this.revisionOf(r)) throw new ApiError(409, "auto_top_up_changed", "Auto top-up changed since this page loaded. Reload it and try again.");
      const threshold = thresholdUsd === undefined ? (r?.threshold_cents ?? 500) / 100 : thresholdUsd;
      const amount = amountUsd === undefined ? (r?.amount_cents ?? 2000) / 100 : amountUsd;
      const cents = creditPrice(amount).creditMicros / 10_000;
      if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 1 || threshold > 1000 ||
          Math.abs(threshold * 100 - Math.round(threshold * 100)) > 1e-8 || cents < Math.round(threshold * 100))
        throw invalid("The threshold must be $1 to $1,000 in whole cents, and no more than the amount.");
      if (enabled === true) {
        if (r?.attempt_id) {
          await this.schedule();
          throw new ApiError(409, "charge_unconfirmed", "We're still checking the last charge with Stripe. Try again in a few minutes.");
        }
        if (this.isLocked(r)) throw new ApiError(409, "auto_top_up_locked", "Auto top-up is locked after a disputed charge. Email support@camelai.com to unlock it.");
        if (!r?.payment_method_id) throw new ApiError(409, "card_required", "Add a card before turning on auto top-up.");
        if (!this.profile().monthlyCapUsd) throw new ApiError(409, "monthly_cap_required", "Auto top-up needs a monthly cap. Email support@camelai.com to set one.");
      }
      this.write("threshold_cents=?, amount_cents=?, enabled=?, off_reason=?", Math.round(threshold * 100), cents,
        Number(enabled ?? r?.enabled ?? 0), enabled === false ? "turned_off" : enabled === true ? null : r?.off_reason ?? null);
      if (turningOn) await this.maybeTopUp();
    }
    return this.summary();
  }

  private async setup(r: Row | undefined, requestUrl: string) {
    const tenant = this.profile().id;
    const page = billingPage(this.env, requestUrl);
    let customer = r?.customer_id;
    if (!customer) {
      const result = await stripeRequest(this.env, "customers", new URLSearchParams({ "metadata[tenant]": tenant }),
        `camelrun:auto-top-up:customer:${tenant}`);
      if (result.livemode !== (this.env.STRIPE_MODE === "live") || !/^cus_[a-zA-Z0-9]+$/.test(result.id)) throw badStripe();
      customer = result.id as string;
      this.write("customer_id=?", customer);
    }
    // A slow Stripe answer must not replace a newer card page (or undo a removal) that landed meanwhile.
    const revision = this.row()!.revision;
    page.searchParams.set("card", "cancelled");
    const cancel = page.toString();
    page.searchParams.set("card", "saved");
    page.searchParams.set("session_id", "{CHECKOUT_SESSION_ID}");
    const session = await stripeRequest(this.env, "checkout/sessions", new URLSearchParams({
      mode: "setup", currency: "usd", customer, "payment_method_types[0]": "card",
      "metadata[tenant]": tenant, "metadata[purpose]": "auto-top-up-card", cancel_url: cancel,
      success_url: page.toString().replace("session_id=%7BCHECKOUT_SESSION_ID%7D", "session_id={CHECKOUT_SESSION_ID}"),
    }));
    const url = URL.canParse(session.url) ? new URL(session.url) : null;
    if (session.livemode !== (this.env.STRIPE_MODE === "live") || session.mode !== "setup" || typeof session.id !== "string" || !session.id ||
        url?.origin !== "https://checkout.stripe.com" || url.username || url.password) throw badStripe();
    if (!this.write("setup_session_id=? WHERE revision=?", session.id, revision).rowsWritten) {
      throw new ApiError(409, "card_setup_mismatch", "Auto top-up changed while the card page was opening. Add the card again.");
    }
    return { url: url.href };
  }

  private async complete(r: Row | undefined, id: unknown) {
    const stale = () => new ApiError(409, "card_setup_mismatch", "This card page is out of date. Add the card again.");
    if (typeof id !== "string" || id !== r?.setup_session_id) throw stale();
    const s = await stripeRequest(this.env, `checkout/sessions/${encodeURIComponent(id)}?expand[]=setup_intent.payment_method`);
    const pm = s.setup_intent?.payment_method;
    if (s.id !== id || s.mode !== "setup" || s.status !== "complete" || s.livemode !== (this.env.STRIPE_MODE === "live") ||
        s.customer !== r.customer_id || s.setup_intent?.status !== "succeeded" || pm?.type !== "card" || typeof pm.id !== "string" || !pm.id ||
        typeof pm.card?.brand !== "string" || typeof pm.card.last4 !== "string" || !/^\d{4}$/.test(pm.card.last4)) throw badStripe();
    if (!this.write(`payment_method_id=?, card_brand=?, card_last4=?, setup_session_id=NULL,
      off_reason=CASE WHEN off_reason IN ('declined','authentication_required','expired_card','charge_failed','card_removed')
                      THEN NULL ELSE off_reason END WHERE setup_session_id=?`, pm.id, pm.card.brand, pm.card.last4, id).rowsWritten) throw stale();
  }

  private chargeTime(r: Row, now: number) {
    if (!r.enabled || r.locked || !r.payment_method_id) return null;
    if (isSuspended(this.sql)) {
      this.turnOff("suspended", true);
      return null;
    }
    const p = this.profile();
    if (p.monthlyCapUsd === 0) this.turnOff("cap_removed");
    if (p.monthlyCapUsd <= 0 || Math.round(p.balanceUsd * 1e6) >= r.threshold_cents * 10_000) return null;
    return this.monthSpend() < p.monthlyCapUsd ? now : Date.parse(nextMonthStartUtc(now));
  }

  async maybeTopUp() {
    if (this.env.STRIPE_AUTO_TOP_UP !== "on") return;
    const r = this.row();
    if (!r) return;
    if (r.attempt_id) return this.schedule();
    const time = this.chargeTime(r, Date.now());
    if (time !== null) await this.schedule(time);
  }

  private markUnknown(order: string, reason = "unconfirmed") {
    this.turnOff(reason);
    this.sql.exec("UPDATE auto_top_up SET attempt_state='unknown'");
    this.alert("auto_top_up_unconfirmed", { attempt: order });
  }

  private clearAttempt(order: string) {
    this.sql.exec(`UPDATE auto_top_up SET attempt_id=NULL, attempt_state=NULL, attempt_amount_cents=NULL,
      attempt_customer_id=NULL, attempt_payment_method_id=NULL, attempt_created_at=NULL WHERE attempt_id=?`, order);
  }

  async run(): Promise<number | null> {
    let r = this.row();
    if (!r) return null;
    const lookup = !!r.attempt_id;
    if (lookup) {
      if (r.attempt_state === "open") this.markUnknown(r.attempt_id!);
    } else {
      if (this.env.STRIPE_AUTO_TOP_UP !== "on") return null;
      const now = Date.now(), time = this.chargeTime(r, now);
      if (time !== now) return time;
      r = this.sql.exec<Row>(`UPDATE auto_top_up SET attempt_id=?, attempt_state='open', attempt_amount_cents=amount_cents,
        attempt_customer_id=customer_id, attempt_payment_method_id=payment_method_id, attempt_created_at=? RETURNING *`,
        crypto.randomUUID(), now).one();
    }
    const order = r.attempt_id!, customer = r.attempt_customer_id!, method = r.attempt_payment_method_id!;
    const created = r.attempt_created_at!, amount = r.attempt_amount_cents! / 100;
    const price = creditPrice(amount);
    let intent: StripeObject | undefined, error: StripeObject | undefined;
    let definite = false;
    if (lookup) {
      if (Date.now() < created + LOOKUP_DELAY) return created + LOOKUP_DELAY;
      const query = new URLSearchParams({ customer, "created[gte]": String(Math.floor(created / 1000) - 300), limit: "100" });
      for (;;) {
        const result = await stripeFetch(this.env, `payment_intents?${query}`);
        if (this.row()?.attempt_id !== order) return null; // Ops cleared it while Stripe answered.
        if (result?.status !== 200 || !Array.isArray(result.body.data)) return Date.now() + LOOKUP_DELAY;
        intent = result.body.data.find((pi: StripeObject) => pi.metadata?.order === order);
        if (intent) break;
        const cursor = result.body.data.at(-1)?.id;
        if (!result.body.has_more || !cursor || cursor === query.get("starting_after")) return Date.now() + LOOKUP_DELAY;
        query.set("starting_after", cursor);
      }
      definite = true;
    } else {
      const result = await stripeFetch(this.env, "payment_intents", new URLSearchParams({
        amount: String(price.totalCents), currency: "usd", customer, payment_method: method, confirm: "true", off_session: "true",
        "payment_method_types[0]": "card", "metadata[purpose]": PURPOSE, "metadata[credit]": String(price.creditMicros),
        "metadata[order]": order, "metadata[tenant]": this.profile().id, "metadata[auto_top_up]": "1",
      }), `camelrun:auto-top-up:${order}`);
      error = result?.body.error;
      intent = result?.status === 200 ? result.body : error?.payment_intent;
      definite = !!result && (result.status === 200 || (result.status >= 400 && result.status < 500 && result.status !== 409 && intent?.status !== "succeeded"));
    }
    const succeeded = intent?.status === "succeeded";
    const matches = succeeded && /^pi_[a-zA-Z0-9]+$/.test(intent!.id) && intent!.amount === price.totalCents &&
      intent!.amount_received === price.totalCents && intent!.livemode === (this.env.STRIPE_MODE === "live") &&
      intent!.currency === "usd" && intent!.customer === customer && intent!.payment_method === method && intent!.metadata?.order === order;
    if (!definite || intent?.status === "processing" || (succeeded && !matches)) {
      if (!lookup) this.markUnknown(order);
      return Date.now() + LOOKUP_DELAY;
    }
    if (matches) {
      this.storage.transactionSync(() => {
        this.credit({ refId: `stripe:${intent!.id}`, amountUsd: amount, note: "Auto top-up" });
        this.clearAttempt(order);
      });
      return null;
    }
    const failure = error ?? intent?.last_payment_error;
    const code = failure?.code === "card_declined" ? failure.decline_code : failure?.code;
    const reason = code === "authentication_required" || intent?.status === "requires_action" ? "authentication_required"
      : code === "expired_card" ? "expired_card" : failure?.type === "card_error" ? "declined" : "charge_failed";
    if (intent && intent.status !== "canceled") {
      const pi = typeof intent === "string" ? intent : intent.id;
      // A lookup can retry a cancellation even if Stripe cached the first cancellation's 500.
      const cancel = /^pi_[a-zA-Z0-9]+$/.test(pi) ? await stripeFetch(this.env, `payment_intents/${pi}/cancel`,
        new URLSearchParams(), lookup ? undefined : `camelrun:auto-top-up:cancel:${pi}`) : null;
      if (cancel?.status !== 200 || cancel.body.status !== "canceled") {
        if (!lookup) this.markUnknown(order, reason);
        return Date.now() + LOOKUP_DELAY;
      }
    }
    if (!lookup) this.turnOff(reason);
    this.clearAttempt(order);
    return null;
  }
}
