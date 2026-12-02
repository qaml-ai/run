import type { BillingChangeEffect, BillingControls, BillingOffReason, BillingPatch, BillingPause } from "../../sdk/src/types.ts";
import { actorLabel, billingError, billingErrors, invalidBillingInput, type BillingActor } from "./billing-controls.ts";
import { capChangeEffect, fmtUsd, nextMonthStartUtc, type FundingHeadroom } from "./funding-guard.ts";
import { configured, creditPrice, disputeId, failedCardFingerprint, stripeId, stripeRequest, type StripeObject } from "./stripe-client.ts";
import { detachCard, fetchCardSession, verifiedCard } from "./stripe-card-session.ts";
import { sendOpsAlert } from "./canary.ts";
import { ApiError, type Env } from "./types.ts";
import type { TenantProfile } from "./tenant-do.ts";

const HOUR = 3_600_000;
const CREATE_WINDOW = 22 * HOUR;
const REVIEW_AGE = 23 * HOUR;
const CREATE_QUIET_PERIOD = HOUR / 2;
const POLL_INTERVAL = 5 * 60_000;
const RETRY_DELAYS = [30_000, 120_000, 600_000, 1_800_000, HOUR];
// Main's reversal rows have no Stripe mode. Include each until its dispute is identified.
const unresolvedDisputesSql = `WITH lost AS (
    SELECT substr(ref_id,length('stripe:dispute:')+1) AS id,payment_intent FROM stripe_credit_reversals
    WHERE ref_id GLOB 'stripe:dispute:*'
  ) SELECT u.id,COALESCE(p.payment_intent,r.payment_intent) AS intent,p.charge
  FROM stripe_unidentified_disputes u LEFT JOIN stripe_dispute_purchases p USING(id)
  LEFT JOIN stripe_credit_reversals r ON r.ref_id='stripe:dispute:' || u.id WHERE u.live=?
  UNION ALL SELECT l.id,l.payment_intent,NULL FROM lost l
  WHERE NOT EXISTS (SELECT 1 FROM stripe_unidentified_disputes u WHERE u.id=l.id)
    AND NOT EXISTS (SELECT 1 FROM stripe_disputed_cards c WHERE c.dispute_id=l.id)`;
const OPEN = "status IN ('pending','processing')";
type Settings = { console_resume_at: number | null; enabled: number; threshold_cents: number | null; amount_cents: number | null; paused_reason: BillingPause | null;
  paused_at: number | null; resume_on_receipt: number; off_reason: BillingOffReason | null; off_at: number | null; updated_at: number | null };
type Card = { customer_id: string; payment_method_id: string; email: string | null; brand: string; last4: string; exp_month: number; exp_year: number; fingerprint: string | null; order_id: string | null; order_created_at: number | null };
type Attempt = { id: string; live: number; status: string; credit_micros: number; total_cents: number; tries: number;
  payment_intent: string | null; fingerprint: string | null; customer_id: string; payment_method_id: string; email: string | null;
  card_failed_at: number | null; card_failure_reason: BillingPause | null; fingerprint_check_at: number | null;
  last_create_at: number | null; first_cap_usd: number | null; first_threshold_cents: number | null; poll_review: number; network_failures: number;
  // confirm_number is the next POST's key suffix (zero means poll). confirm_count survives polls.
  confirm_number: number; confirm_count: number; lookup_only: number; next_try_at: number; lease_until: number; created_at: number; updated_at: number };
function earliestOperatorRelease(a: Attempt) {
  return Math.max(a.created_at + REVIEW_AGE, (a.last_create_at ?? a.updated_at) + CREATE_QUIET_PERIOD);
}
type SetupSettings = { live: boolean; thresholdUsd?: number; amountUsd?: number; confirm?: boolean };
type Setup = { order_id: string; live: number; customer_id: string; threshold_cents: number | null; amount_cents: number | null;
  actor: string; session_id: string | null; status: string; created_at: number };
export type SavedCardInput = { live: boolean; order: string; sessionId: string; customerId: string; paymentMethodId: string;
  brand: string; last4: string; expMonth: number; expYear: number; email: string | null; fingerprint?: string | null; methodAttached?: boolean } & ({ source: "setup" } | { source: "checkout"; paymentIntentId: string });
type Hold = { order_id: string; live: number; expires_at: number; next_check_at: number; checks: number;
  session_id: string | null; payment_intent: string | null };
export type StripeReversal = { paymentIntent: string; refId: string; creditMicros: number; totalCents: number; amountCents: number };
type DisputeInput = { id: string; live: boolean; intent: string; charge: string | null; fingerprint?: string };
type AuditChange = { action: string; field: string; oldValue: unknown; newValue: unknown };
type Resolution = { actor: string; reason: string };
type Account = {
  profile(): TenantProfile; internal(profile?: TenantProfile): boolean; suspended(): boolean; spend(): number; headroom(): FundingHeadroom;
  audit(rows: AuditChange[], actor: string, reason: string | null): void;
  alarm(at: number): Promise<void>; waitUntil(task: Promise<void>): void; claimAlert(): boolean;
  credit(id: string, intent: string, amountUsd: number, resolution?: Resolution): Promise<{ balanceUsd: number }>;
};
function sentToStripe(a: Attempt) {
  return a.tries > 0 || a.last_create_at !== null || a.payment_intent !== null;
}

function validatePair(amount: number | null, threshold: number | null) {
  if (amount !== null && threshold !== null && amount < threshold) {
    invalidBillingInput("`autoTopUp.amountUsd` must be at least `autoTopUp.thresholdUsd`, so one top-up lifts credit back over the threshold.");
  }
}
const dollars = (cents: number | null) => cents === null ? null : cents / 100;
const amounts = (a: Attempt) => ({ amountUsd: a.credit_micros / 1e6, chargeUsd: a.total_cents / 100 });
const topUpRoom = (cap: number, spend: number, balance: number) =>
  cap > spend ? Math.max(0, Math.round((cap - spend - balance) * 1e6) / 1e6) : 0;
const belowThreshold = (balance: number, thresholdCents: number | null) =>
  thresholdCents !== null && Math.round(balance * 1e6) < thresholdCents * 10000;
const amountAboveCap = (amountUsd: number | null, capUsd: number) =>
  amountUsd !== null && capUsd > 0 && amountUsd > capUsd;
const emptySettings: Settings = { console_resume_at: null, enabled: 0, threshold_cents: null, amount_cents: null, paused_reason: null, paused_at: null, resume_on_receipt: 0, off_reason: null, off_at: null, updated_at: null };
const requiresCardAction = (reason: BillingPause | null) => reason === "authentication_required" || reason === "card_expired" || reason === "card_missing";
const cardPauses = new Set<BillingPause>(["card_declined", "insufficient_funds", "authentication_required", "card_expired", "card_missing"]);

function declineReason(code: string | null, decline: string | null): BillingPause {
  if (code === "authentication_required" || decline === "authentication_required") return "authentication_required";
  if (code === "expired_card" || decline === "expired_card") return "card_expired";
  if (decline === "insufficient_funds") return "insufficient_funds";
  return code === "resource_missing" ? "card_missing" : "card_declined";
}

function remainingTopUps(cap: number, spend: number, balance: number, purchased: number, amount: number) {
  const room = topUpRoom(cap, spend, balance);
  return Math.max(0, Math.min(Math.ceil(room / amount), Math.floor((cap - purchased) / amount)));
}

type Projection = { balance: number; monthCredit: number; incoming: number; held: boolean };

function immediateCharge(projection: Projection, threshold: number, amount: number, remaining: number, purchaseUsd: number) {
  const { balance } = projection;
  const topUps = Math.min(Math.ceil((threshold * 1e6 - Math.round(balance * 1e6)) / (amount * 1e6)), remaining);
  const price = creditPrice(amount).totalCents;
  const chargeUsd = topUps * price / 100;
  const creditUsd = topUps * Math.round(amount * 100) / 100;
  const breakdown = topUps > 1 ? `: ${topUps} top-ups of ${fmtUsd(price / 100)}` : "";
  const quotedTotal = `${fmtUsd(chargeUsd)} to your card`;
  const added = `adding ${fmtUsd(creditUsd)} of credit.`;
  let message: string;
  const credit = balance < 0 ? `−${fmtUsd(-balance)}` : fmtUsd(balance);
  if (projection.held && !purchaseUsd) {
    message = `Auto top-up waits for the pending payment. If it doesn't complete, your credit stays ${credit}, under ${fmtUsd(threshold)}, so this then charges ${quotedTotal}${breakdown}, ${added}`;
  } else if (purchaseUsd || projection.incoming) {
    const when = purchaseUsd ? `With this payment's ${fmtUsd(purchaseUsd)} of credit` : "When the top-up already in progress lands";
    const subject = purchaseUsd ? "auto top-up" : "this";
    message = `${when}, your credit will be ${fmtUsd(balance)}, under ${fmtUsd(threshold)}, so ${subject} then charges ${quotedTotal}${breakdown}, ${added}`;
  } else {
    message = `Your credit is ${credit}, under ${fmtUsd(threshold)}, so this charges ${quotedTotal} now${breakdown}, ${added}`;
  }
  return { chargesNow: { topUps, chargeUsd, creditUsd }, chargesNowUsd: chargeUsd, message };
}

function chargeQuote(projection: Projection, cap: number, spend: number, amount: number, threshold: number, purchaseUsd = 0) {
  if (!belowThreshold(projection.balance, threshold * 100)) return;
  const remaining = remainingTopUps(cap, spend, projection.balance, projection.monthCredit, amount);
  if (remaining) return immediateCharge(projection, threshold, amount, remaining, purchaseUsd);
}

function confirmation(effect: BillingChangeEffect) {
  return { ok: false as const, code: "confirmation_required", status: 409 as const,
    message: `${effect.message} Send confirm: true to apply it.`, effect };
}

export class TenantBilling {
  private ready = false;
  private readonly setupChecks = new Map<string, Promise<void>>();
  private readonly sql: SqlStorage;
  private readonly storage: DurableObjectStorage;
  private readonly env: Env;
  private readonly account: Account;

  constructor(storage: DurableObjectStorage, env: Env, account: Account) {
    this.storage = storage;
    this.sql = storage.sql;
    this.env = env;
    this.account = account;
  }

  private exists() {
    if (this.ready) return true;
    const schema = this.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name IN ('auto_top_up','stripe_pending_debit_intent','stripe_setup_rejections','stripe_missing_resources','stripe_cap_removed')").toArray();
    if (schema.length === 5) this.onWake();
    else if (schema.length) this.ensure();
    return this.ready;
  }

  private ensure() {
    if (this.ready) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS stripe_customers (live INTEGER PRIMARY KEY, customer_id TEXT, create_key TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS stripe_card_setups (order_id TEXT PRIMARY KEY, live INTEGER NOT NULL, customer_id TEXT NOT NULL,
        threshold_cents INTEGER, amount_cents INTEGER, actor TEXT NOT NULL, created_at INTEGER NOT NULL, session_id TEXT UNIQUE, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stripe_cards (live INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, payment_method_id TEXT NOT NULL,
        brand TEXT NOT NULL, last4 TEXT NOT NULL, exp_month INTEGER NOT NULL, exp_year INTEGER NOT NULL, email TEXT, saved_at INTEGER NOT NULL, source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS auto_top_up (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0, threshold_cents INTEGER,
        amount_cents INTEGER, paused_reason TEXT, paused_at INTEGER, off_reason TEXT, off_at INTEGER, updated_at INTEGER, resume_after_pi TEXT);
      CREATE TABLE IF NOT EXISTS auto_top_up_attempts (id TEXT PRIMARY KEY, live INTEGER NOT NULL, credit_micros INTEGER NOT NULL, total_cents INTEGER NOT NULL,
        status TEXT NOT NULL, payment_intent TEXT UNIQUE, failure_code TEXT, decline_code TEXT, tries INTEGER NOT NULL DEFAULT 0,
        next_try_at INTEGER NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        customer_id TEXT NOT NULL, payment_method_id TEXT NOT NULL, email TEXT, confirm_number INTEGER NOT NULL DEFAULT 0, network_failures INTEGER NOT NULL DEFAULT 0,
        lookup_only INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS stripe_missing_resources (attempt_id TEXT PRIMARY KEY, param TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS auto_top_up_open ON auto_top_up_attempts(live) WHERE status IN ('pending','processing');
      CREATE TABLE IF NOT EXISTS stripe_pending_purchases (payment_intent TEXT PRIMARY KEY, live INTEGER NOT NULL, session_id TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS stripe_pending_reversals (payment_intent TEXT PRIMARY KEY, kind TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS stripe_unidentified_disputes (id TEXT PRIMARY KEY, live INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS stripe_disputes (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS stripe_disputed_cards (live INTEGER NOT NULL, fingerprint TEXT NOT NULL, dispute_id TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY(live, fingerprint, dispute_id));
      CREATE TABLE IF NOT EXISTS stripe_disputed_sessions (session_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS stripe_latest_card_order (live INTEGER PRIMARY KEY, order_id TEXT);
      CREATE TABLE IF NOT EXISTS stripe_order_customers (order_id TEXT PRIMARY KEY, create_key TEXT, replacement TEXT, expires_at INTEGER);
      CREATE TABLE IF NOT EXISTS stripe_checkout_holds (order_id TEXT PRIMARY KEY, live INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, next_check_at INTEGER NOT NULL, checks INTEGER NOT NULL DEFAULT 0,
        session_id TEXT, payment_intent TEXT);
      CREATE TABLE IF NOT EXISTS stripe_dispute_purchases (id TEXT PRIMARY KEY, payment_intent TEXT NOT NULL, charge TEXT);
      CREATE TABLE IF NOT EXISTS stripe_pending_debits (ref_id TEXT PRIMARY KEY, payment_intent TEXT NOT NULL,
        credit_micros INTEGER NOT NULL, total_cents INTEGER NOT NULL, amount_cents INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS stripe_pending_refunds (ref_id TEXT PRIMARY KEY, payment_intent TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stripe_card_action_required (live INTEGER PRIMARY KEY, payment_method_id TEXT NOT NULL, fingerprint TEXT, reason TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stripe_auto_top_up_refund_stops (ref_id TEXT PRIMARY KEY);
    `);
    const orders = this.sql.exec<{ name: string }>("PRAGMA table_info(stripe_order_customers)").toArray();
    if (!orders.some(c => c.name === "credit_micros")) this.sql.exec("ALTER TABLE stripe_order_customers ADD COLUMN credit_micros INTEGER");
    if (!orders.some(c => c.name === "setup_check_at")) this.sql.exec("ALTER TABLE stripe_order_customers ADD COLUMN setup_check_at INTEGER");
    this.sql.exec("CREATE INDEX IF NOT EXISTS stripe_setup_due ON stripe_order_customers(setup_check_at) WHERE setup_check_at IS NOT NULL");
    const settings = this.sql.exec<{ name: string }>("PRAGMA table_info(auto_top_up)").toArray();
    if (!settings.some(c => c.name === "resume_on_receipt")) this.sql.exec("ALTER TABLE auto_top_up ADD COLUMN resume_on_receipt INTEGER NOT NULL DEFAULT 0");
    if (!settings.some(c => c.name === "resume_after_pi")) {
      this.sql.exec("ALTER TABLE auto_top_up ADD COLUMN resume_after_pi TEXT");
    }
    const attempts = this.sql.exec<{ name: string }>("PRAGMA table_info(auto_top_up_attempts)").toArray();
    if (!attempts.some(c => c.name === "lookup_only")) {
      this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN lookup_only INTEGER NOT NULL DEFAULT 0");
    }
    if (!attempts.some(c => c.name === "last_create_at")) {
      this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN last_create_at INTEGER");
      this.sql.exec("UPDATE auto_top_up_attempts SET last_create_at=updated_at WHERE tries>0 AND payment_intent IS NULL");
    }
    if (!attempts.some(c => c.name === "held_retry_at")) this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN held_retry_at INTEGER");
    if (!attempts.some(c => c.name === "first_cap_usd")) {
      this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN first_cap_usd REAL");
      this.sql.exec(`UPDATE auto_top_up_attempts SET first_cap_usd=(SELECT monthly_cap_usd FROM tenant_profile WHERE id=1)
        WHERE ${OPEN} AND (tries>0 OR last_create_at IS NOT NULL OR payment_intent IS NOT NULL)`);
    }
    if (!attempts.some(c => c.name === "poll_review")) this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN poll_review INTEGER NOT NULL DEFAULT 0");
    if (!attempts.some(c => c.name === "stripe_request_id")) this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN stripe_request_id TEXT");
    if (!attempts.some(c => c.name === "first_threshold_cents")) this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN first_threshold_cents INTEGER");
    if (!attempts.some(c => c.name === "confirm_count")) {
      this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN confirm_count INTEGER NOT NULL DEFAULT 0");
      this.sql.exec("UPDATE auto_top_up_attempts SET confirm_count=confirm_number WHERE confirm_number>0");
    }
    if (!attempts.some(c => c.name === "closed_at")) this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN closed_at INTEGER");
    const cards = this.sql.exec<{ name: string }>("PRAGMA table_info(stripe_cards)").toArray();
    if (!cards.some(c => c.name === "order_id")) {
      this.sql.exec("ALTER TABLE stripe_cards ADD COLUMN order_id TEXT");
      this.sql.exec(`UPDATE stripe_cards SET order_id=(SELECT s.order_id FROM stripe_card_setups s
        WHERE s.live=stripe_cards.live AND s.customer_id=stripe_cards.customer_id AND s.status='saved'
        ORDER BY s.created_at DESC,s.rowid DESC LIMIT 1)`);
    }
    if (!cards.some(c => c.name === "fingerprint")) this.sql.exec("ALTER TABLE stripe_cards ADD COLUMN fingerprint TEXT");
    if (!attempts.some(c => c.name === "fingerprint")) {
      this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN fingerprint TEXT");
      this.sql.exec(`UPDATE auto_top_up_attempts AS a SET fingerprint=(SELECT c.fingerprint FROM stripe_cards c
        WHERE c.live=a.live AND c.payment_method_id=a.payment_method_id AND c.saved_at<=a.created_at)
        WHERE ${OPEN} OR status='needs_review'`);
    }
    if (!cards.some(c => c.name === "order_created_at")) {
      this.sql.exec("ALTER TABLE stripe_cards ADD COLUMN order_created_at INTEGER");
      this.sql.exec(`UPDATE stripe_cards SET order_created_at=(SELECT MAX(created_at) FROM stripe_card_setups
        WHERE live=stripe_cards.live AND status='saved' AND created_at<=stripe_cards.saved_at)`);
    }
    this.sql.exec("CREATE INDEX IF NOT EXISTS auto_top_up_review ON auto_top_up_attempts(live) WHERE status='needs_review'");
    this.sql.exec("CREATE INDEX IF NOT EXISTS auto_top_up_latest_success ON auto_top_up_attempts(live, updated_at) WHERE status='succeeded'");
    this.sql.exec("CREATE INDEX IF NOT EXISTS auto_top_up_month ON auto_top_up_attempts(live, created_at)");
    this.sql.exec(`INSERT OR IGNORE INTO stripe_latest_card_order SELECT live,order_id FROM stripe_card_setups s
      WHERE rowid=(SELECT MAX(rowid) FROM stripe_card_setups WHERE live=s.live)`);
    // Preserve card protection even if an older saved card has no surviving setup order.
    this.sql.exec("INSERT OR IGNORE INTO stripe_latest_card_order(live,order_id) SELECT live,order_id FROM stripe_cards");
    this.sql.exec("CREATE INDEX IF NOT EXISTS stripe_checkout_holds_ready ON stripe_checkout_holds(live,next_check_at)");
    if (!attempts.some(c => c.name === "fingerprint_check_at")) this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN fingerprint_check_at INTEGER");
    this.sql.exec(`CREATE INDEX IF NOT EXISTS auto_top_up_fingerprint_due ON auto_top_up_attempts(live,fingerprint_check_at)
      WHERE fingerprint_check_at IS NOT NULL`);
    // Older builds kept the card pause only in settings and the failed attempt. A later successful save closes that failure.
    this.sql.exec(`INSERT OR IGNORE INTO stripe_card_action_required
      SELECT c.live,c.payment_method_id,c.fingerprint,CASE
        WHEN a.failure_code='expired_card' OR a.decline_code='expired_card' THEN 'card_expired'
        WHEN a.failure_code='resource_missing' THEN 'card_missing' ELSE 'authentication_required' END
      FROM stripe_cards c JOIN auto_top_up_attempts a ON a.rowid=(SELECT rowid FROM auto_top_up_attempts
        WHERE live=c.live AND payment_method_id=c.payment_method_id ORDER BY updated_at DESC,rowid DESC LIMIT 1)
      WHERE a.status='failed' AND a.fingerprint_check_at IS NULL AND a.closed_at IS NULL AND a.updated_at>=c.saved_at AND (a.failure_code IN ('authentication_required','expired_card','resource_missing')
        OR a.decline_code IN ('authentication_required','expired_card'))`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS stripe_pending_refunds_by_intent ON stripe_pending_refunds(payment_intent)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS auto_top_up_failed_card ON auto_top_up_attempts(live,payment_method_id,updated_at DESC) WHERE status='failed'");
    this.sql.exec("CREATE TABLE IF NOT EXISTS stripe_unsaveable_sessions (session_id TEXT PRIMARY KEY)");
    if (!attempts.some(c => c.name === "failed_fingerprint")) this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN failed_fingerprint TEXT");
    if (!attempts.some(c => c.name === "card_failed_at")) this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN card_failed_at INTEGER");
    if (!attempts.some(c => c.name === "card_failure_reason")) this.sql.exec("ALTER TABLE auto_top_up_attempts ADD COLUMN card_failure_reason TEXT");
    this.sql.exec("CREATE INDEX IF NOT EXISTS auto_top_up_card_failure ON auto_top_up_attempts(live,fingerprint,card_failed_at DESC) WHERE card_failed_at IS NOT NULL");
    // Create last so a reopened object recognizes the migrated schema with one catalog read.
    this.sql.exec("CREATE INDEX IF NOT EXISTS stripe_pending_debit_intent ON stripe_pending_debits(payment_intent)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stripe_setup_rejections (order_id TEXT PRIMARY KEY, code TEXT NOT NULL,
      status INTEGER NOT NULL, message TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stripe_console_resume (id INTEGER PRIMARY KEY CHECK(id=1), removed_at INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS stripe_cap_removed AFTER UPDATE OF monthly_cap_usd ON tenant_profile
      WHEN OLD.monthly_cap_usd<>0 AND NEW.monthly_cap_usd=0 AND EXISTS (SELECT 1 FROM auto_top_up WHERE enabled=1)
      BEGIN INSERT OR IGNORE INTO stripe_console_resume VALUES(1,COALESCE(NEW.limits_updated_at,unixepoch()*1000)); END`);
    this.onWake();
  }

  private onWake() {
    const wakeAt = this.storage.transactionSync(() => {
      // An earlier test build can have created a newer setup while this code was rolled back.
      this.sql.exec(`INSERT INTO stripe_latest_card_order(live,order_id)
        SELECT s.live,s.order_id FROM stripe_card_setups s LEFT JOIN stripe_order_customers c USING(order_id)
        WHERE c.order_id IS NULL AND s.rowid=(SELECT MAX(rowid) FROM stripe_card_setups WHERE live=s.live)
        ON CONFLICT(live) DO UPDATE SET order_id=excluded.order_id WHERE order_id<>excluded.order_id`);
      // Migrate earlier card-saving purchases together. Main refuses zero for every valid purchase amount.
      this.sql.exec(`INSERT INTO stripe_order_customers(order_id,credit_micros)
        SELECT o.order_id,o.credit_micros FROM stripe_checkout_orders o JOIN stripe_card_setups s USING(order_id)
        WHERE o.credit_micros>0 ON CONFLICT(order_id) DO UPDATE SET credit_micros=excluded.credit_micros`);
      this.sql.exec(`UPDATE stripe_checkout_orders SET credit_micros=0 WHERE credit_micros>0 AND order_id IN
        (SELECT order_id FROM stripe_order_customers WHERE credit_micros IS NOT NULL)`);
      // Preserve the settings of sent attempts claimed by an older version during rollback.
      this.sql.exec(`UPDATE auto_top_up_attempts SET first_threshold_cents=(SELECT threshold_cents FROM auto_top_up WHERE id=1)
        WHERE live=? AND ${OPEN} AND first_threshold_cents IS NULL AND (tries>0 OR last_create_at IS NOT NULL OR payment_intent IS NOT NULL)`, this.live);
      // A previous version may have left one paid Checkout waiting for its receipt.
      this.sql.exec(`INSERT OR IGNORE INTO stripe_pending_purchases(payment_intent,live,created_at)
        SELECT resume_after_pi,?,COALESCE(updated_at,?) FROM auto_top_up WHERE resume_after_pi IS NOT NULL`, this.live, Date.now());
      this.sql.exec("UPDATE auto_top_up SET resume_after_pi=NULL,resume_on_receipt=1 WHERE resume_after_pi IS NOT NULL");
      // Earlier builds wrote the PI-only hold when they recorded the card outcome.
      this.sql.exec(`INSERT OR IGNORE INTO stripe_checkout_holds(order_id,live,expires_at,next_check_at,session_id,payment_intent)
        SELECT COALESCE(s.order_id,p.payment_intent),p.live,p.created_at+?,p.created_at+?,p.session_id,p.payment_intent
        FROM stripe_pending_purchases p LEFT JOIN stripe_card_setups s ON s.session_id=p.session_id`, HOUR, HOUR);
      this.sql.exec("UPDATE auto_top_up_attempts SET poll_review=1 WHERE status='needs_review' AND poll_review=0");
      // Pick up card failures written during rollback. New claims save the failure time before recovery can close them.
      this.sql.exec(`UPDATE auto_top_up_attempts SET card_failed_at=updated_at
        WHERE card_failed_at IS NULL AND status='failed' AND (failure_code IS NOT NULL OR decline_code IS NOT NULL)`);
      // An older object could have paused the saved card without identifying the declined one.
      const legacyDecline = this.sql.exec<{ card_failure_reason: BillingPause }>(`UPDATE auto_top_up_attempts SET fingerprint_check_at=? WHERE id=(
        SELECT a.id FROM auto_top_up s JOIN auto_top_up_attempts a ON a.card_failed_at=s.paused_at
        WHERE s.id=1 AND s.paused_at IS NOT NULL AND a.live=? AND a.status='failed' AND a.closed_at IS NULL AND a.card_failure_reason=s.paused_reason
          AND a.failure_code IS NOT 'resource_missing' AND a.failed_fingerprint IS NULL AND a.fingerprint_check_at IS NULL
        ORDER BY a.rowid DESC LIMIT 1) RETURNING card_failure_reason`, Date.now(), this.live).toArray()[0];
      if (legacyDecline && requiresCardAction(legacyDecline.card_failure_reason)) {
        // The pending lookup holds charging until the card-specific requirement can be assigned.
        this.sql.exec("DELETE FROM stripe_card_action_required WHERE live=? AND reason=?", this.live, legacyDecline.card_failure_reason);
      }
      // V2-L29. Recover cap removal from before the trigger existed, including during a review.
      this.sql.exec(`INSERT OR IGNORE INTO stripe_console_resume SELECT 1,COALESCE(s.paused_at,p.limits_updated_at,?)
        FROM auto_top_up s JOIN tenant_profile p USING(id) WHERE s.enabled=1 AND (p.monthly_cap_usd=0 OR s.paused_reason='no_cap')`, Date.now());
      this.releaseReceipts();
      this.ready = true;
      if (this.env.STRIPE_AUTO_TOP_UP === "on") this.stopForRollbackReversal();
      return this.nextAlarm(this.trigger());
    });
    if (wakeAt !== undefined) this.account.waitUntil(this.account.alarm(wakeAt));
  }

  private pendingUntil() {
    return this.sql.exec<{ next_check_at: number }>("SELECT next_check_at FROM stripe_checkout_holds WHERE live=? ORDER BY next_check_at LIMIT 1",
      this.live).toArray()[0]?.next_check_at;
  }

  private nextAlarm(triggerAt?: number) {
    const resetAt = Date.parse(nextMonthStartUtc(Date.now()));
    const hold = this.pendingUntil();
    const due = this.sql.exec<{ due: number | null }>(`SELECT MIN(MAX(lease_until,next_try_at)) AS due FROM auto_top_up_attempts
      WHERE live=? AND (${OPEN} OR (status='needs_review' AND poll_review=1))`, this.live).one().due;
    const setup = this.env.STRIPE_AUTO_TOP_UP === "on" ? this.sql.exec<{ setup_check_at: number }>(`SELECT c.setup_check_at
      FROM stripe_order_customers c JOIN stripe_card_setups s USING(order_id) WHERE c.setup_check_at IS NOT NULL
      AND s.live=? AND s.status IN ('pending','superseded') ORDER BY c.setup_check_at LIMIT 1`, this.live).toArray()[0] : undefined;
    const times = [triggerAt, hold, due, setup?.setup_check_at, this.pendingDecline()?.fingerprint_check_at];
    const s = this.settings();
    if (s.enabled && !s.paused_reason && this.env.STRIPE_AUTO_TOP_UP === "on" && triggerAt !== resetAt) {
      const p = this.account.profile();
      if (p.monthlyCapUsd && s.amount_cents &&
          !remainingTopUps(p.monthlyCapUsd, this.account.spend(), p.balanceUsd, this.monthAutoCredit().total, s.amount_cents / 100)) {
        times.push(resetAt);
      }
    }
    const earliest = Math.min(...times.filter((n): n is number => n != null));
    return Number.isFinite(earliest) ? earliest : undefined;
  }

  private resumeAfterPurchases() {
    if (this.pendingUntil() !== undefined) return;
    this.sql.exec(`UPDATE auto_top_up_attempts SET next_try_at=held_retry_at,held_retry_at=NULL
      WHERE live=? AND held_retry_at IS NOT NULL AND ${OPEN}`, this.live);
    const s = this.settings();
    if (s.resume_on_receipt && !this.pendingDecline() && !this.cardActionRequired() && s.paused_reason && cardPauses.has(s.paused_reason) && this.card()) {
      this.sql.exec("UPDATE auto_top_up SET paused_reason=NULL,paused_at=NULL,resume_on_receipt=0,updated_at=? WHERE id=1", Date.now());
      this.account.audit([{ action: "auto_top_up_resume", field: "paused_reason", oldValue: s.paused_reason, newValue: null }], "stripe", null);
    }
  }

  private releaseReceipts() {
    const released = this.sql.exec(`DELETE FROM stripe_checkout_holds AS h WHERE live=? AND EXISTS
      (SELECT 1 FROM credit_ledger WHERE ref_id='stripe:' || h.payment_intent AND kind='topup')
      AND (EXISTS (SELECT 1 FROM stripe_card_setups WHERE order_id=h.order_id AND status IN ('saved','superseded','ignored'))
        OR (h.order_id=h.payment_intent AND EXISTS (SELECT 1 FROM stripe_pending_purchases WHERE payment_intent=h.payment_intent)))`,
      this.live).rowsWritten;
    this.sql.exec(`DELETE FROM stripe_pending_purchases WHERE live=? AND EXISTS
      (SELECT 1 FROM credit_ledger WHERE ref_id='stripe:' || stripe_pending_purchases.payment_intent AND kind='topup')`, this.live);
    if (released) this.resumeAfterPurchases();
    return released;
  }

  private async reconcileHolds() {
    const released = this.storage.transactionSync(() => this.releaseReceipts());
    const due = this.sql.exec<Hold>("SELECT * FROM stripe_checkout_holds WHERE live=? AND next_check_at<=?", this.live, Date.now()).toArray();
    for (const h of due) {
      let expired = !h.session_id && !h.payment_intent && h.expires_at <= Date.now();
      let pi = h.payment_intent;
      if (h.session_id) {
        try {
          const recoverCard = this.env.STRIPE_AUTO_TOP_UP === "on" && !this.recorded(this.sessionOrder(h.session_id), h.session_id);
          const session = recoverCard ? await fetchCardSession(this.env, h.session_id, "payment")
            : await stripeRequest(this.env, `checkout/sessions/${h.session_id}`);
          if (session.id === h.session_id && session.metadata?.order === h.order_id && session.livemode === !!h.live) {
            expired = session.status === "expired" && session.payment_status !== "paid";
            if (session.payment_status === "paid") pi = stripeId(session.payment_intent, "pi");
            if (recoverCard && session.payment_status === "paid") {
              const tenant = this.account.profile().id;
              const input = verifiedCard(this.env, tenant, h.session_id, session);
              if (input.source === "checkout") {
                const result = await this.save(input);
                if (input.methodAttached !== false) await detachCard(this.env, result.detachPaymentMethodId, tenant, input.order);
              }
            }
          }
        } catch { /* Keep the hold until Stripe or the ledger confirms its outcome. */ }
      }
      this.storage.transactionSync(() => {
        const updated = this.sql.exec(`UPDATE stripe_checkout_holds SET payment_intent=COALESCE(?,payment_intent),
          checks=checks+1,next_check_at=? WHERE order_id=? AND session_id IS ? AND checks=?`,
          pi, Date.now() + (h.checks ? HOUR : POLL_INTERVAL), h.order_id, h.session_id, h.checks);
        if (!updated.rowsWritten) return;
        if (expired) {
          this.sql.exec("DELETE FROM stripe_checkout_holds WHERE order_id=?", h.order_id);
          this.resumeAfterPurchases();
        } else if (!this.releaseReceipts() && pi) {
          if (this.sql.exec("SELECT 1 FROM credit_ledger WHERE ref_id=? AND kind='topup'", `stripe:${pi}`).toArray().length) return;
          console.info({ event: "auto_top_up_hold_waiting_for_credit", tenantId: this.account.profile().id, order: h.order_id });
        }
      });
    }
    return released > 0 || due.length > 0;
  }

  private get live() { return Number(this.env.STRIPE_MODE === "live"); }
  private available(profile?: TenantProfile) {
    if (this.env.STRIPE_AUTO_TOP_UP !== "on" || this.account.internal(profile)) return false;
    try { configured(this.env); return true; } catch { return false; }
  }
  private settings() {
    return this.sql.exec<Settings>(`SELECT s.*,r.removed_at AS console_resume_at FROM auto_top_up s
      LEFT JOIN stripe_console_resume r USING(id) WHERE s.id=1`).toArray()[0] ?? emptySettings;
  }
  private card(): Card | undefined { return this.sql.exec<Card>("SELECT * FROM stripe_cards WHERE live=?", this.live).toArray()[0]; }
  private cardActionRequired() {
    return this.sql.exec<{ payment_method_id: string; fingerprint: string | null; reason: BillingPause }>(
      "SELECT * FROM stripe_card_action_required WHERE live=?", this.live).toArray()[0];
  }
  private pendingDecline() {
    return this.sql.exec<Attempt>(`SELECT * FROM auto_top_up_attempts WHERE live=? AND fingerprint_check_at IS NOT NULL
      ORDER BY fingerprint_check_at LIMIT 1`, this.live).toArray()[0];
  }
  private open(): Attempt | undefined { return this.sql.exec<Attempt>(`SELECT * FROM auto_top_up_attempts WHERE live=? AND ${OPEN}`, this.live).toArray()[0]; }

  private outstanding() {
    return this.open() ?? this.sql.exec<Attempt>("SELECT * FROM auto_top_up_attempts WHERE live=? AND status='needs_review' LIMIT 1", this.live).toArray()[0];
  }

  private monthAutoCredit(excludeAttempt = "") {
    const now = new Date();
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    // Each create or reconfirm is sent only when the month's automatic credit, with this attempt and every outstanding one,
    // fits the cap in force at that moment. So a month's automatic credit exceeds the current cap only by credit that had
    // already landed, or a charge Stripe had already accepted, when the cap was lowered.
    const totals = this.sql.exec<{ micros: number; outstanding: number }>(`SELECT COALESCE(SUM(micros),0) AS micros,
      COALESCE(SUM(micros) FILTER (WHERE reserved),0) AS outstanding FROM (
        SELECT ROUND(l.amount_usd*1000000) AS micros, 0 AS reserved FROM credit_ledger l
        JOIN auto_top_up_attempts a ON a.payment_intent=substr(l.ref_id,8) AND l.ref_id='stripe:' || a.payment_intent
        WHERE l.kind='topup' AND l.created_at>=? AND l.created_at<? AND a.live=?
        UNION ALL
        SELECT credit_micros, 1 FROM auto_top_up_attempts a WHERE a.live=? AND a.id<>?
          AND (${OPEN} OR status='needs_review') AND NOT EXISTS
          (SELECT 1 FROM credit_ledger WHERE kind='topup' AND ref_id='stripe:' || a.payment_intent)
      )`, start, end, this.live, this.live, excludeAttempt).one();
    return { total: totals.micros / 1e6, outstanding: totals.outstanding / 1e6 };
  }

  private chargeProjection(balanceUsd: number, month: { total: number; outstanding: number }, attempt: Attempt | undefined,
    replacesUnsent: boolean, purchaseMicros = 0): Projection {
    const unsent = attempt && !sentToStripe(attempt) ? attempt.credit_micros : 0;
    const incoming = (Math.round(month.outstanding * 1e6) - unsent) / 1e6;
    // V2-L29. An open checkout may expire. Only sent attempts and the purchase being quoted add projected credit.
    return { balance: (Math.round((balanceUsd + incoming) * 1e6) + purchaseMicros) / 1e6,
      held: this.pendingUntil() !== undefined, incoming, monthCredit: month.total - (replacesUnsent ? unsent / 1e6 : 0) };
  }

  controls(): BillingControls {
    const profile = this.account.profile();
    this.ensure();
    const s = this.settings(), card = this.card(), open = this.outstanding();
    const last = this.sql.exec<Attempt>("SELECT * FROM auto_top_up_attempts WHERE live=? AND status IN ('succeeded','failed') ORDER BY updated_at DESC, rowid DESC LIMIT 1", this.live).toArray()[0];
    const audit = this.sql.exec<{ at: number; actor: string; action: string }>("SELECT at, actor, action FROM ops_audit WHERE field='monthly_cap_usd' ORDER BY id DESC LIMIT 1").toArray()[0];
    const apiKey = audit?.action === "self_serve" && audit.actor.startsWith("api_key:");
    const spend = this.account.spend();
    const amount = dollars(s.amount_cents), price = amount && creditPrice(amount).totalCents;
    const { total: monthCreditUsd, outstanding } = this.monthAutoCredit();
    const topUps = s.enabled && amount ? remainingTopUps(profile.monthlyCapUsd, spend, profile.balanceUsd + outstanding, monthCreditUsd, amount) : 0;
    const capReached = s.enabled && profile.monthlyCapUsd > 0 && spend >= profile.monthlyCapUsd;
    const pause = s.paused_reason ?? (s.enabled && s.console_resume_at !== null ? "no_cap" : null);
    const status = pause ? "paused" : capReached ? "capped" : open ? "charging" : s.enabled ? topUps > 0 ? "on" : "capped" : "off";
    return {
      monthlyCapControl: { selfServe: !this.account.internal(), minUsd: 1, maxUsd: 10000,
        lastChange: audit ? { at: audit.at, by: apiKey ? "api_key" : audit.action === "self_serve" && audit.actor === "console" ? "console" : "support",
          ...(apiKey && { keyPrefix: audit.actor.slice(8) }) } : null },
      autoTopUp: { available: this.available(), enabled: !!s.enabled, status,
        thresholdUsd: dollars(s.threshold_cents), amountUsd: amount, chargeUsd: dollars(price),
        ...(pause && { pausedReason: pause, pausedAt: s.paused_at ?? s.console_resume_at! }),
        ...(!s.enabled && s.off_reason && { offReason: s.off_reason, offAt: s.off_at! }),
        ...(open && { charging: { ...amounts(open), since: open.created_at, sentToStripe: sentToStripe(open) } }),
        ...(last && { lastCharge: { ...amounts(last), at: last.updated_at, status: last.status as "succeeded" | "failed" } }),
        monthCreditUsd, remainingThisMonth: { topUps, chargeUsd: topUps * (price ?? 0) / 100 },
        card: card ? { brand: card.brand, last4: card.last4, expMonth: card.exp_month, expYear: card.exp_year } : null },
    };
  }

  prepareCustomer(live: boolean, missingCustomerId?: string) {
    const tenant = this.account.profile().id;
    this.ensure();
    return this.storage.transactionSync(() => {
      const now = Date.now();
      const row = this.sql.exec<{ create_key: string; created_at: number; customer_id: string | null }>(
        "SELECT * FROM stripe_customers WHERE live=?", Number(live)).toArray()[0];
      if (row?.customer_id && row.customer_id !== missingCustomerId) {
        // A missing payment method and a deleted customer have the same Stripe code. Resolve it before the next Checkout.
        const last = this.sql.exec<{ failure_code: string | null }>(
          "SELECT failure_code FROM auto_top_up_attempts WHERE customer_id=? ORDER BY rowid DESC LIMIT 1", row.customer_id).toArray()[0];
        return { customerId: row.customer_id, checkMissing: last?.failure_code === "resource_missing" };
      }
      if (row && !row.customer_id && now - row.created_at < 23 * HOUR) return { createKey: row.create_key };
      const key = `camelrun:customer:${tenant}:${live}:${crypto.randomUUID()}`;
      this.sql.exec("INSERT OR REPLACE INTO stripe_customers(live,create_key,created_at) VALUES(?,?,?)", Number(live), key, now);
      return { createKey: key };
    });
  }

  recordCustomer(input: { live: boolean; createKey: string; customerId: string }) {
    this.ensure();
    return this.storage.transactionSync(() => {
      this.sql.exec("UPDATE stripe_customers SET customer_id=? WHERE live=? AND create_key=? AND customer_id IS NULL",
        input.customerId, Number(input.live), input.createKey);
      const id = this.sql.exec<{ customer_id: string | null }>("SELECT customer_id FROM stripe_customers WHERE live=?", Number(input.live)).one().customer_id;
      if (!id) throw new ApiError(502, "stripe_unavailable", "Stripe request failed; retry later");
      return id;
    });
  }

  private setupPair(input: SetupSettings) {
    const s = this.settings();
    const requested = input.amountUsd !== undefined || input.thresholdUsd !== undefined;
    const resume = s.enabled && s.paused_reason && cardPauses.has(s.paused_reason);
    const amount = input.amountUsd ?? (requested || resume ? dollars(s.amount_cents) : null);
    const threshold = input.thresholdUsd ?? (requested || resume ? dollars(s.threshold_cents) : null);
    return { amount, threshold, requested };
  }

  private validateSetupSettings(amount: number | null, threshold: number | null, cap: number, requested: boolean) {
    if (requested) {
      if (!amount || !threshold) invalidBillingInput("Auto top-up needs `thresholdUsd` and `amountUsd`.");
      validatePair(amount, threshold);
      if (!cap) throw billingError("monthly_cap_required");
    }
    if (amountAboveCap(amount, cap)) throw billingError("amount_above_monthly_cap");
  }

  private setupConfirmation(input: SetupSettings) {
    this.ensure();
    if (!this.available()) throw billingError("auto_top_up_unavailable");
    const { amount, threshold, requested } = this.setupPair(input);
    const p = this.account.profile();
    this.validateSetupSettings(amount, threshold, p.monthlyCapUsd, requested);
    if (amount && threshold && this.settings().console_resume_at === null) {
      const open = this.open();
      const projection = this.chargeProjection(p.balanceUsd, this.monthAutoCredit(), open, true);
      if (!input.confirm && !this.unidentifiedDispute() && !this.awaitingRefundReceipt() &&
          !this.account.suspended() && (requested || (!open && !this.unresolved()))) {
        const quote = chargeQuote(projection, p.monthlyCapUsd, this.account.spend(), amount, threshold);
        if (quote) return confirmation(quote);
      }
    }
  }

  prepareSetupCustomer(input: SetupSettings) {
    return this.setupConfirmation(input) ?? { ok: true as const, reservation: this.prepareCustomer(input.live) };
  }

  prepareSetup(input: SetupSettings & { customerId: string; actor: BillingActor }) {
    // Settlement can change the balance while Stripe creates the customer.
    const preview = this.setupConfirmation(input);
    if (preview) return preview;
    return this.storage.transactionSync(() => {
      const order = this.newSetup(input, input.customerId);
      return { ok: true as const, order };
    });
  }

  private assertDisputesResolved() {
    if (this.unidentifiedDispute()) throw new ApiError(503, "stripe_unavailable", "Stripe request failed; retry later");
  }

  private latest(live: number) {
    return this.sql.exec<{ order_id: string | null }>("SELECT order_id FROM stripe_latest_card_order WHERE live=?", live).toArray()[0]?.order_id;
  }

  private markLatest(order: string, live: number) {
    this.sql.exec("INSERT OR REPLACE INTO stripe_latest_card_order VALUES(?,?)", live, order);
  }

  private newSetup(input: SetupSettings & { actor: BillingActor }, customerId: string, createdAt = Date.now()) {
    this.assertDisputesResolved();
    const order = crypto.randomUUID(), live = Number(input.live);
    const { amount, threshold, requested } = this.setupPair(input);
    this.sql.exec(`INSERT INTO stripe_card_setups(order_id,live,customer_id,threshold_cents,amount_cents,actor,created_at,status)
      VALUES(?,?,?,?,?,?,?,'pending')`, order, live, customerId, requested ? threshold! * 100 : null,
      requested ? amount! * 100 : null, actorLabel(input.actor), createdAt);
    this.markLatest(order, live);
    return order;
  }

  reserveSetup(input: SetupSettings & { actor: BillingActor }, reconcile = false) {
    this.ensure();
    return this.storage.transactionSync(() => {
      const preview = this.setupConfirmation(input);
      if (preview) return preview;
      const reservation = this.prepareCustomer(input.live);
      const createdAt = Date.now();
      const order = this.newSetup(input, reservation.customerId ?? "", createdAt);
      this.sql.exec("INSERT INTO stripe_order_customers(order_id,create_key) VALUES(?,?)", order, reservation.createKey ?? null);
      if (reconcile) this.scheduleSetupCheck(order, createdAt);
      return { ok: true as const, order: this.orderInfo(order) };
    });
  }

  private scheduleSetupCheck(order: string, createdAt: number) {
    this.sql.exec("UPDATE stripe_order_customers SET expires_at=?,setup_check_at=? WHERE order_id=?", createdAt + HOUR, createdAt + HOUR, order);
  }

  recordSetupSession(order: string, session: string) {
    this.ensure();
    this.storage.transactionSync(() => {
      this.orderInfo(order); // An expired order cannot hand out a new URL.
      if (!this.sql.exec(`UPDATE stripe_card_setups SET session_id=? WHERE order_id=? AND (session_id IS NULL OR session_id=?)
        AND (session_id=? OR EXISTS (SELECT 1 FROM stripe_order_customers WHERE order_id=? AND setup_check_at IS NOT NULL))`,
        session, order, session, session, order).rowsWritten) throw billingError("card_session_not_found");
    });
  }

  private clearSetupCheck(order: string) {
    this.sql.exec("UPDATE stripe_order_customers SET setup_check_at=NULL WHERE order_id=? AND setup_check_at IS NOT NULL", order);
  }

  private reconcileSetup(order: Setup) {
    const running = this.setupChecks.get(order.order_id);
    if (running) return running;
    const check = this.checkSetupSession(order).finally(() => this.setupChecks.delete(order.order_id));
    this.setupChecks.set(order.order_id, check);
    return check;
  }

  private async checkSetupSession(order: Setup) {
    const tenant = this.account.profile().id;
    if (order.session_id) {
      const session = await fetchCardSession(this.env, order.session_id, "setup");
      if (session.mode !== "setup" || session.id !== order.session_id || session.livemode !== !!order.live ||
          session.metadata?.tenant !== tenant || session.metadata?.order !== order.order_id || session.client_reference_id !== order.order_id ||
          session.customer !== order.customer_id) throw billingError("card_session_not_found");
      if (session.status === "complete") {
        const input = verifiedCard(this.env, tenant, order.session_id, session);
        const saved = await this.save(input);
        if (input.methodAttached !== false) await detachCard(this.env, saved.detachPaymentMethodId, tenant, input.order);
        return;
      }
      if (session.status !== "expired") return;
    }
    this.storage.transactionSync(() => {
      const expired = this.sql.exec(`UPDATE stripe_card_setups SET status=? WHERE order_id=? AND session_id IS ?
        AND status IN ('pending','superseded')`, order.order_id === this.latest(order.live) ? "expired" : "superseded",
        order.order_id, order.session_id);
      if (expired.rowsWritten) this.clearSetupCheck(order.order_id);
    });
  }

  private async reconcileSetups() {
    if (this.env.STRIPE_AUTO_TOP_UP !== "on") return;
    const due = this.sql.exec<Setup>(`SELECT s.* FROM stripe_order_customers c JOIN stripe_card_setups s USING(order_id)
      WHERE c.setup_check_at<=? AND s.live=? AND s.status IN ('pending','superseded')`, Date.now(), this.live).toArray();
    for (const order of due) {
      try { await this.reconcileSetup(order); }
      catch { /* Retry an unavailable session or an incomplete card outcome. */ }
      this.sql.exec("UPDATE stripe_order_customers SET setup_check_at=? WHERE order_id=? AND setup_check_at<=?",
        Date.now() + POLL_INTERVAL, order.order_id, Date.now());
    }
    return due.length > 0;
  }

  private reserveHold(order: string, live: number, now: number) {
    // Checkout retries need the original expiry even after the purchase releases its hold.
    this.sql.exec("UPDATE stripe_order_customers SET expires_at=? WHERE order_id=?", now + HOUR, order);
    this.sql.exec("INSERT INTO stripe_checkout_holds(order_id,live,expires_at,next_check_at) VALUES(?,?,?,?)", order, live, now + HOUR, now + HOUR);
  }

  paymentConfirmation(creditMicros: number) {
    const s = this.settings(), p = this.account.profile();
    if (!s.enabled || s.console_resume_at !== null || !s.amount_cents || !s.threshold_cents ||
        (s.paused_reason && !cardPauses.has(s.paused_reason)) || !this.available(p) || this.account.suspended() ||
        this.unresolved() || this.awaitingRefundReceipt() || this.unidentifiedDispute()) return;

    const projection = this.chargeProjection(p.balanceUsd, this.monthAutoCredit(), this.open(), true, creditMicros);
    const amount = s.amount_cents / 100, threshold = s.threshold_cents / 100;
    const effect = chargeQuote(projection, p.monthlyCapUsd, this.account.spend(), amount, threshold, creditMicros / 1e6);
    if (effect) return confirmation(effect);
  }

  checkoutStorage(saveCard: boolean) {
    if (saveCard) this.ensure();
    else this.exists();
  }

  // Read the persisted order mode even when the feature is off or the object has never initialized billing.
  assertCheckoutMode(order: string, saveCard: boolean) {
    const hasSetups = this.ready || this.sql.exec("SELECT 1 FROM sqlite_master WHERE name='stripe_card_setups'").toArray().length > 0;
    const saved = hasSetups && this.sql.exec("SELECT 1 FROM stripe_card_setups WHERE order_id=?", order).toArray().length > 0;
    if (saveCard !== saved) throw new ApiError(409, "checkout_conflict", "requestId was already used with different card settings.");
  }

  // Reserve a new card-saving payment in the purchase order transaction.
  bindCheckout(order: string, live: boolean, creditMicros: number) {
    this.assertDisputesResolved();
    const now = Date.now(), reservation = this.prepareCustomer(live);
    this.sql.exec(`INSERT INTO stripe_card_setups(order_id,live,customer_id,actor,created_at,status)
      VALUES(?,?,?,'console',?,'checkout')`, order, Number(live), reservation.customerId ?? "", now);
    this.sql.exec("INSERT INTO stripe_order_customers(order_id,create_key,credit_micros) VALUES(?,?,?)", order, reservation.createKey ?? null, creditMicros);
    this.reserveHold(order, Number(live), now);
    this.markLatest(order, Number(live));
  }

  checkoutCredit(order: string) {
    return this.sql.exec<{ credit_micros: number | null }>("SELECT credit_micros FROM stripe_order_customers WHERE order_id=?", order).one().credit_micros;
  }

  orderInfo(order: string, allowExpired = false) {
    const row = this.sql.exec<Setup & { create_key: string | null; expires_at: number | null; replacement: string | null }>(
      `SELECT s.*,c.create_key,c.replacement,c.expires_at FROM stripe_card_setups s
       LEFT JOIN stripe_order_customers c USING(order_id) WHERE s.order_id=?`, order).one();
    if (!allowExpired && row.expires_at !== null && row.expires_at <= Date.now()) throw new ApiError(409, "checkout_expired", "Refresh your balance and start a new purchase");
    return { orderId: order, customerId: row.customer_id || undefined, createKey: row.create_key ?? undefined,
      expiresAt: row.expires_at ?? undefined, replacement: row.replacement };
  }

  bindOrderCustomer(order: string, createKey: string, customerId: string) {
    this.ensure();
    return this.storage.transactionSync(() => {
      const info = this.orderInfo(order);
      if (info.createKey !== createKey) throw billingError("card_session_not_found");
      this.sql.exec("UPDATE stripe_card_setups SET customer_id=? WHERE order_id=? AND customer_id=''", customerId, order);
      this.sql.exec("UPDATE stripe_customers SET customer_id=? WHERE create_key=? AND customer_id IS NULL", customerId, createKey);
      return this.orderInfo(order).customerId!;
    });
  }

  replaceOrder(order: string, customer: string, reason: "missing_customer" | "stale_expiry") {
    this.ensure();
    return this.storage.transactionSync(() => {
      const info = this.orderInfo(order, true);
      if (info.replacement) return this.orderInfo(info.replacement);
      this.assertDisputesResolved();
      const old = this.sql.exec<Setup>("SELECT * FROM stripe_card_setups WHERE order_id=?", order).one();
      if (old.customer_id !== customer || old.session_id || (reason === "stale_expiry" && !info.expiresAt)) throw billingError("card_session_incomplete");
      const reservation = reason === "missing_customer" ? this.prepareCustomer(!!old.live, customer) : { customerId: customer, createKey: info.createKey };
      const next = crypto.randomUUID(), now = Date.now();
      this.sql.exec("INSERT INTO stripe_card_setups VALUES(?,?,?,?,?,?,?,NULL,?)", next, old.live, reservation.customerId ?? "",
        old.threshold_cents, old.amount_cents, old.actor, old.created_at, old.status);
      this.sql.exec(`INSERT INTO stripe_order_customers(order_id,create_key,credit_micros)
        VALUES(?,?,(SELECT credit_micros FROM stripe_order_customers WHERE order_id=?))`, next, reservation.createKey ?? null, order);
      this.sql.exec(`INSERT INTO stripe_order_customers(order_id,replacement) VALUES(?,?)
        ON CONFLICT(order_id) DO UPDATE SET replacement=excluded.replacement`, order, next);
      this.sql.exec("UPDATE stripe_card_setups SET status='superseded' WHERE order_id=?", order);
      this.sql.exec("UPDATE stripe_latest_card_order SET order_id=? WHERE live=? AND order_id=?", next, old.live, order);
      if (this.sql.exec("UPDATE stripe_checkout_orders SET order_id=?,created_at=? WHERE order_id=?", next, now, order).rowsWritten) {
        this.sql.exec("DELETE FROM stripe_checkout_holds WHERE order_id=?", order);
        this.reserveHold(next, old.live, now);
      } else if (info.expiresAt) this.scheduleSetupCheck(next, now);
      return this.orderInfo(next);
    });
  }

  checkoutSessionRecorded(order: string) {
    return this.sql.exec("SELECT 1 FROM stripe_card_setups WHERE order_id=? AND session_id IS NOT NULL", order).toArray().length > 0;
  }

  recordCheckoutSession(order: string, session: string) {
    this.ensure();
    this.storage.transactionSync(() => {
      const hold = this.sql.exec<Hold>("SELECT * FROM stripe_checkout_holds WHERE order_id=?", order).toArray()[0];
      if (!hold && !this.orderInfo(order).expiresAt && !this.checkoutSessionRecorded(order)) {
        // The original unmodified Checkout request may already have executed under the previous test build.
        // Once we know its session, only Stripe expiry or a ledger receipt releases it.
        this.sql.exec(`INSERT INTO stripe_checkout_holds(order_id,live,session_id,expires_at,next_check_at)
          SELECT order_id,live,?,created_at+?,? FROM stripe_card_setups WHERE order_id=?`, session, HOUR, Date.now(), order);
        this.sql.exec("UPDATE stripe_card_setups SET session_id=? WHERE order_id=?", session, order);
        return;
      }
      if (!hold && this.sql.exec("SELECT 1 FROM stripe_card_setups WHERE order_id=? AND session_id=?", order, session).toArray().length) return;
      if (hold && hold.expires_at > Date.now() && (!hold.session_id || hold.session_id === session)) {
        this.sql.exec("UPDATE stripe_checkout_holds SET session_id=?,next_check_at=expires_at+? WHERE order_id=?", session, POLL_INTERVAL, order);
      } else {
        throw new ApiError(409, "checkout_expired", "Refresh your balance and start a new purchase");
      }
      this.sql.exec("UPDATE stripe_card_setups SET session_id=? WHERE order_id=?", session, order);
    });
    const next = this.pendingUntil();
    if (next !== undefined) return this.account.alarm(next);
  }

  private refusedSession(session: string) {
    return !!this.sql.exec("SELECT 1 FROM stripe_disputed_sessions WHERE session_id=?", session).toArray().length;
  }

  private unsaveableSession(session: string) {
    return !!this.sql.exec("SELECT 1 FROM stripe_unsaveable_sessions WHERE session_id=?", session).toArray().length;
  }

  private settingsRejection(order: string) {
    return this.sql.exec<{ code: string; status: number; message: string }>(
      "SELECT code,status,message FROM stripe_setup_rejections WHERE order_id=?", order).toArray()[0];
  }

  private sessionOrder(session: string) {
    return this.sql.exec<Setup & { setup_check_at: number | null }>(`SELECT s.*,c.setup_check_at
      FROM stripe_card_setups s LEFT JOIN stripe_order_customers c USING(order_id) WHERE s.live=? AND s.session_id=?`,
      this.live, session).toArray()[0];
  }

  private markSupersededIfReplaced(order: Setup) {
    if (order.status === "superseded") return true;
    if (order.order_id === this.latest(order.live)) return false;
    this.clearSetupCheck(order.order_id);
    this.sql.exec("UPDATE stripe_card_setups SET status='superseded' WHERE order_id=?", order.order_id);
    return true;
  }

  async completedOrder(session: string, sync = false) {
    this.ensure();
    // V2-L31. Check a superseded setup once for its attached method, including after an older build marked it superseded.
    const order = this.sessionOrder(session);
    if (order && (order.status === "pending" || (order.status === "superseded" && order.setup_check_at !== null)) &&
        order.order_id !== this.latest(order.live)) {
      try { await this.reconcileSetup(order); }
      catch {
        // The saved-card decision is final. The existing setup deadline retries the Stripe read.
        console.warn({ event: "auto_top_up_superseded_setup_lookup_failed" });
      }
      if (sync) throw billingError("card_setup_superseded");
      return true;
    }
    return this.recorded(order, session, sync);
  }

  private recorded(order: Setup | undefined, session: string, rejectDisputed = false) {
    if (!order || !["pending", "superseded", "saved", "ignored"].includes(order.status)) return false;
    if (this.markSupersededIfReplaced(order)) {
      if (rejectDisputed) throw billingError("card_setup_superseded");
      return true;
    }
    if (order.status === "pending") return false;
    if (rejectDisputed) {
      const rejection = this.settingsRejection(order.order_id);
      if (rejection) throw new ApiError(rejection.status, rejection.code, rejection.message);
    }
    if (rejectDisputed && order.status === "ignored" && this.unsaveableSession(session)) throw billingError("card_not_saveable");
    if (rejectDisputed && this.refusedSession(session)) throw billingError("card_disputed");
    return true;
  }

  private orderRecovery(order: Setup, input: SavedCardInput, settings: Settings) {
    // Unknown failures keep a pre-existing order from clearing the pause. A later order can recover it.
    if (this.pendingDecline()) return { mayEnable: false };
    const fingerprint = input.fingerprint ?? null;
    const failure = this.sql.exec<{ card_failed_at: number; card_failure_reason: BillingPause | null; failure_code: string | null; decline_code: string | null }>(
      `SELECT card_failed_at,card_failure_reason,failure_code,decline_code FROM auto_top_up_attempts a
      LEFT JOIN stripe_missing_resources r ON r.attempt_id=a.id WHERE live=? AND card_failed_at>=?
      AND CASE r.param WHEN 'payment_method' THEN payment_method_id=? WHEN 'customer' THEN customer_id=?
        ELSE failed_fingerprint IS NULL OR failed_fingerprint=? OR (? IS NULL AND payment_method_id=?) END
      ORDER BY card_failed_at DESC LIMIT 1`,
      order.live, order.created_at, input.paymentMethodId, input.customerId, fingerprint, fingerprint, input.paymentMethodId).toArray()[0];
    if (failure) return { mayEnable: false, staleFailure: failure };
    if (settings.paused_reason && (settings.paused_at === null || order.created_at <= settings.paused_at)) return { mayEnable: false };
    const guard = this.cardActionRequired();
    if (!guard) return { mayEnable: true };
    const differentCard = guard.fingerprint ? !!fingerprint && fingerprint !== guard.fingerprint : guard.payment_method_id !== input.paymentMethodId;
    const recovered = guard.reason === "card_missing" ||
      (guard.reason === "card_expired" && Date.UTC(input.expYear, input.expMonth, 1) > Date.now()) ||
      (guard.reason === "authentication_required" && (differentCard || input.source === "checkout"));
    return { mayEnable: recovered, recovered };
  }

  async save(input: SavedCardInput) {
    this.ensure();
    const result = this.storage.transactionSync(() => {
      const order = this.sql.exec<Setup & { setup_check_at: number | null }>(`SELECT s.*,c.setup_check_at
        FROM stripe_card_setups s LEFT JOIN stripe_order_customers c USING(order_id) WHERE s.order_id=?`, input.order).toArray()[0];
      if (!order || order.live !== Number(input.live) || order.customer_id !== input.customerId ||
          (order.session_id && order.session_id !== input.sessionId)) throw billingError("card_session_not_found");
      // A later order may have arrived during the Stripe lookup. Finish the old order and detach its method once.
      const needsCleanup = order.status === "superseded" && input.source === "setup" && order.setup_check_at !== null;
      if (order.status !== "pending" && !needsCleanup && order.session_id && this.recorded(order, input.sessionId)) {
        return { settingsError: this.settingsRejection(input.order), cardNotSaveable: this.unsaveableSession(input.sessionId), cardDisputed: this.refusedSession(input.sessionId), superseded: input.order !== this.latest(Number(input.live)) };
      }
      if (input.source === "setup") this.clearSetupCheck(input.order);
      const finishPayment = () => {
        if (input.source !== "checkout") return;
        this.sql.exec("UPDATE stripe_checkout_holds SET payment_intent=? WHERE order_id=?", input.paymentIntentId, input.order);
        return this.releaseReceipts();
      };
      const old = this.card();
      if (this.latest(order.live) !== input.order) {
        this.sql.exec("UPDATE stripe_card_setups SET status='superseded',session_id=? WHERE order_id=?", input.sessionId, input.order);
        const alarm = finishPayment() ? this.trigger() : undefined;
        return { superseded: true, alarm, detachPaymentMethodId: old?.payment_method_id === input.paymentMethodId ? undefined : input.paymentMethodId };
      }
      const cardNotSaveable = input.fingerprint === null;
      if (!cardNotSaveable && this.unidentifiedDispute()) throw billingError("card_session_incomplete");
      const cardDisputed = !!input.fingerprint && !!this.sql.exec("SELECT 1 FROM stripe_disputed_cards WHERE live=? AND fingerprint=? LIMIT 1",
        order.live, input.fingerprint).toArray().length;
      if (input.source === "checkout" && !this.sql.exec("SELECT 1 FROM credit_ledger WHERE ref_id=? AND kind='topup'", `stripe:${input.paymentIntentId}`).toArray().length) {
        // The previous build attached its hold only at completion. Keep that representation readable on rollback.
        this.sql.exec("INSERT OR IGNORE INTO stripe_pending_purchases VALUES(?,?,?,?)", input.paymentIntentId, order.live, input.sessionId, Date.now());
        this.sql.exec(`INSERT INTO stripe_checkout_holds(order_id,live,session_id,payment_intent,expires_at,next_check_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET session_id=excluded.session_id,payment_intent=excluded.payment_intent`,
          input.order, order.live, input.sessionId, input.paymentIntentId, order.created_at + HOUR, Date.now() + HOUR);
      }
      const s = this.settings();
      if (cardNotSaveable || cardDisputed || order.status === "cancelled" || order.status === "disputed") {
        this.sql.exec("UPDATE stripe_card_setups SET status='ignored',session_id=? WHERE order_id=?", input.sessionId, input.order);
        if (cardNotSaveable) this.sql.exec("INSERT INTO stripe_unsaveable_sessions VALUES(?)", input.sessionId);
        if (cardDisputed) this.sql.exec("INSERT INTO stripe_disputed_sessions VALUES(?)", input.sessionId);
        const alarm = finishPayment() ? this.trigger() : this.pendingUntil();
        if (!cardNotSaveable && !cardDisputed && order.status === "disputed") return { alarm };
        return { cardNotSaveable, cardDisputed, alarm, detachPaymentMethodId: old?.payment_method_id === input.paymentMethodId ? undefined : input.paymentMethodId };
      }
      if (order.status !== (input.source === "setup" ? "pending" : "checkout")) throw billingError("card_session_not_found");
      if (this.env.STRIPE_AUTO_TOP_UP !== "on") throw billingError("auto_top_up_unavailable");
      // An older Worker omits the fingerprint. A known dispute makes that card unverifiable.
      if (!input.fingerprint && this.sql.exec("SELECT 1 FROM stripe_disputed_cards WHERE live=? LIMIT 1", order.live).toArray().length) {
        throw billingError("card_session_incomplete");
      }
      const { mayEnable, recovered, staleFailure } = this.orderRecovery(order, input, s);
      const resume = mayEnable && !!s.paused_reason && cardPauses.has(s.paused_reason) && (!!s.enabled || !!order.amount_cents);
      const cap = this.account.profile().monthlyCapUsd;
      let settingsError: { code: string; status: number; message: string } | undefined;
      if (input.source === "setup" && (order.amount_cents !== null || resume)) {
        try {
          if (!this.available()) throw billingError("auto_top_up_unavailable");
          this.validateSetupSettings(dollars(order.amount_cents ?? s.amount_cents), dollars(order.threshold_cents ?? s.threshold_cents),
            cap, order.amount_cents !== null);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          settingsError = { code: error.code, status: error.status, message: error.message };
          this.sql.exec("INSERT INTO stripe_setup_rejections VALUES(?,?,?,?)", order.order_id, error.code, error.status, error.message);
        }
      } else if (!this.available()) throw billingError("auto_top_up_unavailable");
      const savedAt = Date.now();
      this.sql.exec(`INSERT OR REPLACE INTO stripe_cards(live,customer_id,payment_method_id,brand,last4,exp_month,exp_year,email,saved_at,source,fingerprint,order_created_at,order_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, Number(input.live), input.customerId,
        input.paymentMethodId, input.brand, input.last4, input.expMonth, input.expYear, input.email, savedAt, input.source, input.fingerprint ?? null, order.created_at, order.order_id);
      this.sql.exec("UPDATE stripe_card_setups SET status='saved',session_id=? WHERE order_id=?", input.sessionId, input.order);
      if (old?.payment_method_id !== input.paymentMethodId || old.last4 !== input.last4) {
        this.auditCard(old?.last4 ?? null, input.last4, order.actor);
      }
      const detachPaymentMethodId = old && old.payment_method_id !== input.paymentMethodId ? old.payment_method_id : undefined;
      if (recovered && !settingsError) this.sql.exec("DELETE FROM stripe_card_action_required WHERE live=?", order.live);
      // A different card may have been active when this one failed. Installing it must not implicitly resume charging.
      if (staleFailure && s.enabled && (!s.paused_reason || (cardPauses.has(s.paused_reason) && staleFailure.card_failed_at >= (s.paused_at ?? 0)))) {
        const reason = staleFailure.card_failure_reason ?? declineReason(staleFailure.failure_code, staleFailure.decline_code);
        this.sql.exec("UPDATE auto_top_up SET paused_reason=?,paused_at=?,resume_on_receipt=0,updated_at=? WHERE id=1",
          reason, staleFailure.card_failed_at, Date.now());
        if (requiresCardAction(reason)) this.sql.exec("INSERT OR REPLACE INTO stripe_card_action_required VALUES(?,?,?,?)",
          order.live, input.paymentMethodId, input.fingerprint ?? null, reason);
      }
      if (settingsError) return { settingsError, detachPaymentMethodId };
      finishPayment();
      const pendingUntil = this.pendingUntil();
      if (mayEnable && order.amount_cents && !this.unresolved() && cap > 0 && (!s.paused_reason || resume)) {
        this.writeSettings(s, { enabled: true, threshold: order.threshold_cents, amount: order.amount_cents,
          keepPause: resume && pendingUntil !== undefined }, order.actor, "self_serve", null, "preserve");
      } else if (resume && pendingUntil === undefined) {
        this.writeSettings(s, { enabled: true, threshold: s.threshold_cents, amount: s.amount_cents }, order.actor, "self_serve", null, "preserve");
      }
      if (resume && pendingUntil !== undefined) this.sql.exec("UPDATE auto_top_up SET resume_on_receipt=1 WHERE id=1");
      return { cancel: resume || recovered ? this.closeFailedAttempt() : undefined, alarm: pendingUntil ?? this.trigger(), detachPaymentMethodId };
    });
    if (result.alarm !== undefined) await this.account.alarm(result.alarm);
    await this.cancelIntent(result.cancel);
    return { controls: this.controls(), settingsError: result.settingsError, detachPaymentMethodId: result.detachPaymentMethodId, cardDisputed: result.cardDisputed, cardNotSaveable: result.cardNotSaveable, superseded: result.superseded };
  }

  purchaseCredited(intent: string, order?: string) {
    if (!this.exists()) return;
    if (order) this.sql.exec("UPDATE stripe_checkout_holds SET payment_intent=? WHERE order_id=? AND payment_intent IS NULL", intent, order);
    if (this.releaseReceipts()) return this.trigger();
    if (order && this.sql.exec("SELECT 1 FROM stripe_card_setups WHERE order_id=? AND status='saved'", order).toArray().length) {
      return this.trigger();
    }
  }

  private closeFailedAttempt() {
    const failed = this.sql.exec<Attempt>("SELECT * FROM auto_top_up_attempts WHERE live=? AND status='failed' ORDER BY updated_at DESC,rowid DESC LIMIT 1", this.live).toArray()[0];
    if (!failed) return;
    if (!this.sql.exec("UPDATE auto_top_up_attempts SET closed_at=? WHERE id=? AND closed_at IS NULL", Date.now(), failed.id).rowsWritten) return;
    return failed.payment_intent;
  }

  private async cancelIntent(id: string | null | undefined) {
    if (id) await stripeRequest(this.env, `payment_intents/${id}/cancel`, new URLSearchParams(), `camelrun:cancel:${id}`, false,
      requestId => this.storage.transactionSync(() => this.sql.exec(
        "UPDATE auto_top_up_attempts SET stripe_request_id=? WHERE payment_intent=? AND stripe_request_id IS NULL", requestId, id)))
      .catch(() => console.warn({ event: "auto_top_up_cancel_failed", paymentIntent: id }));
  }

  private async cancelAndVerify(a: Attempt, id: string) {
    const pi = await this.attemptRequest(a, `payment_intents/${id}/cancel`, new URLSearchParams(), `camelrun:cancel:${id}`);
    if (pi.id !== id || pi.status !== "canceled") throw new ApiError(502, "stripe_unavailable", "Stripe request failed; retry later");
  }

  private writeSettings(old: Settings, next: { enabled: boolean; threshold: number | null; amount: number | null;
    off?: BillingOffReason | null; keepPause?: boolean; resumeOnReceipt?: boolean }, actor: string, action = "self_serve", reason: string | null = null, pending: "preserve" | "disable" | "on_change" = "on_change") {
    const { enabled, threshold, amount, off = null, keepPause = false } = next;
    const now = Date.now();
    this.sql.exec(`INSERT OR REPLACE INTO auto_top_up(id,enabled,threshold_cents,amount_cents,paused_reason,paused_at,off_reason,off_at,updated_at,resume_on_receipt)
      VALUES(1,?,?,?,?,?,?,?,?,?)`, Number(enabled), threshold, amount, keepPause ? old.paused_reason : null,
      keepPause ? old.paused_at : null, off, off && (off === old.off_reason ? old.off_at : now), now, keepPause ? Number(next.resumeOnReceipt || old.resume_on_receipt) : 0);
    const rows: AuditChange[] = [
      { action, field: "auto_top_up_enabled", oldValue: !!old.enabled, newValue: enabled },
      { action, field: "auto_top_up_threshold_usd", oldValue: dollars(old.threshold_cents), newValue: dollars(threshold) },
      { action, field: "auto_top_up_amount_usd", oldValue: dollars(old.amount_cents), newValue: dollars(amount) },
    ];
    const changedState = (old.paused_reason && !keepPause) || old.off_reason !== off;
    const changes = rows.filter(row => row.oldValue !== row.newValue || (row.field === "auto_top_up_enabled" && changedState && off !== "dispute"));
    this.account.audit(changes, actor, reason);
    if (!enabled) {
      this.sql.exec(`UPDATE auto_top_up_attempts SET status='cancelled',updated_at=? WHERE tries=0 AND last_create_at IS NULL AND payment_intent IS NULL AND ${OPEN}`, now);
      this.sql.exec(`UPDATE auto_top_up_attempts SET lookup_only=1 WHERE (tries>0 OR last_create_at IS NOT NULL) AND payment_intent IS NULL AND ${OPEN}`);
    }
    // Invalidate pending instructions even when their timestamp ties this settings change.
    if (pending === "disable" || (pending === "on_change" && changes.length)) this.sql.exec("UPDATE stripe_card_setups SET threshold_cents=NULL,amount_cents=NULL WHERE status='pending' AND amount_cents IS NOT NULL AND created_at<=?", now);
  }

  turnOff(off: BillingOffReason, actor: string, reason: string | null = null) {
    this.ensure();
    const s = this.settings();
    const action = actor === "stripe" ? "stripe" : off === "support" ? "update_limits" : "self_serve";
    this.writeSettings(s, { enabled: false, threshold: s.threshold_cents, amount: s.amount_cents, off }, actor, action, reason, "disable");
  }

  private auditCard(oldValue: string | null, newValue: string | null, actor: string) {
    this.account.audit([{ action: actor === "stripe" ? "stripe" : "self_serve", field: "card_last4", oldValue, newValue }], actor, null);
  }

  remove(live: boolean, actor: BillingActor) {
    this.ensure();
    return this.storage.transactionSync(() => {
      const card = this.card();
      if (!card || Number(live) !== this.live) throw billingError("card_not_found");
      this.sql.exec("DELETE FROM stripe_cards WHERE live=?", this.live);
      this.sql.exec("UPDATE stripe_card_setups SET status='cancelled' WHERE live=? AND status IN ('checkout','pending')", this.live);
      this.auditCard(card.last4, null, actorLabel(actor));
      this.turnOff("card_removed", actorLabel(actor));
      const order = card.order_id ?? this.sql.exec<Setup>(`SELECT * FROM stripe_card_setups WHERE live=? AND customer_id=?
        AND status IN ('saved','superseded') ORDER BY created_at DESC,rowid DESC LIMIT 1`, this.live, card.customer_id).toArray()[0]?.order_id;
      return { controls: this.controls(), detachPaymentMethodId: card.payment_method_id, order };
    });
  }

  unresolvedDisputes(live: boolean) {
    this.ensure();
    return this.sql.exec<{ id: string; intent: string | null; charge: string | null }>(unresolvedDisputesSql, Number(live)).toArray();
  }

  recordDispute(input: DisputeInput, operator?: Resolution) {
    this.ensure();
    return this.storage.transactionSync(() => {
      const hasProtection = this.sql.exec("SELECT 1 FROM stripe_latest_card_order WHERE live=?", Number(input.live)).toArray().length > 0;
      this.sql.exec(`INSERT INTO stripe_dispute_purchases VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
        charge=COALESCE(excluded.charge,charge)`, input.id, input.intent, input.charge);
      const recorded = this.dispute(input.id, input.live, input.fingerprint);
      if (recorded && operator) this.account.audit([{ action: "auto_top_up_dispute_backfill", field: input.id, oldValue: null, newValue: "recorded" }],
        operator.actor, operator.reason);
      const unknown = this.sql.exec("SELECT 1 FROM stripe_unidentified_disputes WHERE id=?", input.id).toArray().length > 0;
      return { needsFingerprint: unknown && hasProtection, recorded };
    });
  }

  dispute(id: string, live = !!this.live, fingerprint?: string) {
    disputeId(id);
    this.ensure();
    return this.storage.transactionSync(() => {
      if (fingerprint) {
        this.sql.exec("INSERT OR IGNORE INTO stripe_disputed_cards(live,fingerprint,dispute_id,at) VALUES(?,?,?,?)",
          Number(live), fingerprint, id, Date.now());
        this.sql.exec("DELETE FROM stripe_unidentified_disputes WHERE id=?", id);
      } else if (!this.sql.exec("SELECT 1 FROM stripe_disputed_cards WHERE dispute_id=? LIMIT 1", id).toArray().length) {
        this.sql.exec("INSERT OR IGNORE INTO stripe_unidentified_disputes VALUES(?,?)", id, Number(live));
      }
      // Previous lost-close handlers stored the ledger reference as the dispute id.
      const seen = this.sql.exec("SELECT 1 FROM stripe_disputes WHERE id IN (?,?)", id, `stripe:dispute:${id}`).toArray().length;
      if (seen) {
        const active = this.sql.exec<Card>("SELECT * FROM stripe_cards WHERE live=?", Number(live)).toArray()[0];
        if (!fingerprint || !active || (active.fingerprint && active.fingerprint !== fingerprint)) return false;
      } else this.sql.exec("INSERT INTO stripe_disputes VALUES(?)", id);
      const s = this.settings();
      const forgotten = this.sql.exec<{ last4: string }>("DELETE FROM stripe_cards WHERE live=? RETURNING last4", Number(live)).toArray()[0];
      if (forgotten) this.auditCard(forgotten.last4, null, "stripe");
      if (seen) return false; // Identifying a previously unknown fingerprint only removes a matching saved card.
      this.sql.exec("UPDATE stripe_card_setups SET status='disputed' WHERE live=? AND status IN ('checkout','pending')", Number(live));
      if (!forgotten && s === emptySettings) return true;
      if (s.enabled || s.off_reason !== "dispute") this.turnOff("dispute", "stripe");
      return true;
    });
  }

  refunded(intent: string, refId: string, attemptId?: string) {
    if (attemptId) this.ensure();
    else if (!this.exists()) return;
    if (!attemptId && !this.sql.exec("SELECT 1 FROM auto_top_up_attempts WHERE payment_intent=?", intent).toArray().length) return;
    this.applyRecordedReversal(refId, !!this.live);
  }

  private unidentifiedDispute() {
    return this.sql.exec(`SELECT 1 FROM (${unresolvedDisputesSql}) LIMIT 1`, this.live).toArray().length > 0;
  }

  pendingReversal(input: StripeReversal, kind: "refund" | "dispute") {
    this.ensure();
    const { refId, paymentIntent: intent, amountCents, totalCents, creditMicros } = input;
    const inserted = this.sql.exec("INSERT OR IGNORE INTO stripe_pending_debits VALUES(?,?,?,?,?)", refId, intent, creditMicros, totalCents, amountCents);
    if (!inserted.rowsWritten && !this.sql.exec(`SELECT 1 FROM stripe_pending_debits
      WHERE ref_id=? AND payment_intent=? AND credit_micros=? AND total_cents=? AND amount_cents=?`,
      refId, intent, creditMicros, totalCents, amountCents).toArray().length) {
      throw new ApiError(502, "stripe_credit_conflict", "Stripe reversal differs from its receipt");
    }
    if (kind === "refund") this.sql.exec("INSERT OR IGNORE INTO stripe_pending_refunds VALUES(?,?)", refId, intent);
    this.sql.exec(`INSERT INTO stripe_pending_reversals(payment_intent,kind,at) VALUES(?,?,?)
      ON CONFLICT(payment_intent) DO UPDATE SET kind='dispute' WHERE excluded.kind='dispute'`, intent, kind, Date.now());
  }

  takePendingDebits(intent: string) {
    if (!this.exists()) return [];
    return this.sql.exec<StripeReversal>(`DELETE FROM stripe_pending_debits WHERE payment_intent=? RETURNING
      payment_intent AS paymentIntent, ref_id AS refId, credit_micros AS creditMicros, total_cents AS totalCents, amount_cents AS amountCents`, intent).toArray();
  }

  private stopForPendingReversal(intent: string) {
    const pending = this.sql.exec<{ kind: "refund" | "dispute" }>(
      "SELECT kind FROM stripe_pending_reversals WHERE payment_intent=?", intent).toArray()[0];
    if (!pending) return;
    let refunds = this.sql.exec<{ ref_id: string }>("DELETE FROM stripe_pending_refunds WHERE payment_intent=? RETURNING ref_id", intent).toArray();
    if (pending.kind === "refund" && !refunds.length) {
      // Older builds stored only the PI here. Use the durable refund receipt or wait for Stripe to redeliver it.
      refunds = this.sql.exec<{ ref_id: string }>(
        "SELECT ref_id FROM stripe_credit_reversals WHERE payment_intent=? AND ref_id GLOB 'stripe:refund:*'", intent).toArray();
      if (!refunds.length) return;
    }
    this.sql.exec("DELETE FROM stripe_pending_reversals WHERE payment_intent=?", intent);
    for (const r of refunds) this.applyRecordedReversal(r.ref_id, !!this.live);
    // reverseStripeCredit recorded the stop by dispute id before it reserved the pending reversal.
  }

  private awaitingRefundReceipt() {
    return this.sql.exec(`SELECT 1 FROM stripe_pending_reversals r JOIN auto_top_up_attempts a USING(payment_intent)
      WHERE r.kind='refund' AND a.live=? LIMIT 1`, this.live).toArray().length > 0;
  }

  reversalRecorded(intent: string) {
    if (!this.exists()) return false;
    const pending = this.sql.exec<{ kind: string }>("DELETE FROM stripe_pending_reversals WHERE payment_intent=? RETURNING kind", intent).toArray()[0];
    const refunds = this.sql.exec("DELETE FROM stripe_pending_refunds WHERE payment_intent=?", intent).rowsWritten;
    return pending?.kind === "refund" && !refunds;
  }

  private stopForRollbackReversal() {
    const reversed = this.sql.exec<{ ref_id: string }>(`SELECT r.ref_id FROM stripe_credit_reversals r
      CROSS JOIN auto_top_up_attempts a USING(payment_intent) WHERE a.live=?
      AND NOT EXISTS (SELECT 1 FROM stripe_auto_top_up_refund_stops WHERE ref_id=r.ref_id)
      AND NOT EXISTS (SELECT 1 FROM stripe_disputes WHERE r.ref_id GLOB 'stripe:dispute:*'
        AND id IN (substr(r.ref_id,length('stripe:dispute:')+1),r.ref_id))
      ORDER BY r.rowid`, this.live).toArray();
    for (const r of reversed) this.applyRecordedReversal(r.ref_id, !!this.live);
  }

  private applyRecordedReversal(refId: string, live: boolean) {
    if (refId.startsWith("stripe:dispute:")) this.dispute(refId.slice("stripe:dispute:".length), live);
    else if (this.sql.exec("INSERT OR IGNORE INTO stripe_auto_top_up_refund_stops VALUES(?)", refId).rowsWritten) {
      this.turnOff("refund", "stripe");
    }
  }

  // The trigger, the first send, every reconfirm and the PATCH preview use the same spending decision.
  private sendEligibility(p: TenantProfile, s: Settings, attempt?: Attempt, quoted = false, afterReceipts = false):
    { card?: Card; capped?: boolean; deadline?: number } {
    if (!s.enabled || s.console_resume_at !== null) return {};
    const hold = this.pendingUntil();
    if (!quoted && hold !== undefined) return { deadline: hold };
    if ((s.paused_reason && !(afterReceipts && s.paused_reason === "needs_review")) || !s.amount_cents || !s.threshold_cents || !p.monthlyCapUsd ||
        !belowThreshold(p.balanceUsd, s.threshold_cents) || !this.available(p)) return {};
    const amount = attempt ? attempt.credit_micros / 1e6 : s.amount_cents / 100;
    if (attempt && (Date.now() >= attempt.created_at + CREATE_WINDOW || attempt.status === "needs_review" ||
        !belowThreshold(p.balanceUsd, attempt.first_threshold_cents ?? s.threshold_cents) ||
        (sentToStripe(attempt) ? amount > s.amount_cents / 100 : amount !== s.amount_cents / 100))) return {};
    if (!quoted) {
      const month = this.monthAutoCredit(attempt?.id);
      if (!remainingTopUps(p.monthlyCapUsd, this.account.spend(), p.balanceUsd + month.outstanding, month.total, amount)) {
        return { capped: true, deadline: Date.parse(nextMonthStartUtc(Date.now())) };
      }
    }
    const card = this.card();
    if (!card || (attempt && card.payment_method_id !== attempt.payment_method_id) || this.cardActionRequired() || this.pendingDecline() ||
        (!afterReceipts && this.unresolved()) || this.unidentifiedDispute() || this.awaitingRefundReceipt() || this.account.suspended()) return {};
    return { card };
  }

  private patchCharge(p: TenantProfile, current: Settings, next: Settings, cap: number, spend: number,
    projection: Projection, open?: Attempt) {
    const afterReceipts = projection.incoming > 0 || projection.held;
    const balance = projection.balance;
    const quote = (settings: Settings, capUsd: number) => {
      if (!settings.amount_cents || !settings.threshold_cents) return;
      const effect = chargeQuote(projection, capUsd, spend, settings.amount_cents / 100, settings.threshold_cents / 100);
      const projected = { ...p, balanceUsd: balance, monthlyCapUsd: capUsd };
      if (effect && this.sendEligibility(projected, settings, undefined, true, projection.incoming > 0).card) return effect;
    };
    const effect = quote(next, cap);
    if (!effect || (!open && !afterReceipts)) return effect;
    const before = quote(current, p.monthlyCapUsd);
    if (before && next.amount_cents! <= current.amount_cents! && effect.chargesNowUsd <= before.chargesNowUsd) return;
    return effect;
  }

  // Called at the end of a balance/settings transaction. Never initialize billing tables on the settlement path.
  trigger(): number | undefined {
    if (this.env.STRIPE_AUTO_TOP_UP !== "on" || !this.exists()) return;
    const s = this.settings();
    if (!s.enabled) return;
    const open = this.open();
    if (open) return Math.min(Math.max(open.lease_until, open.next_try_at), this.pendingUntil() ?? Infinity);
    const { card, deadline } = this.sendEligibility(this.account.profile(), s);
    if (!card) return deadline;
    const now = Date.now();
    const { creditMicros, totalCents } = creditPrice(s.amount_cents! / 100);
    this.sql.exec(`INSERT INTO auto_top_up_attempts(id,live,credit_micros,total_cents,status,next_try_at,created_at,updated_at,customer_id,payment_method_id,email,fingerprint)
      VALUES(?,?,?,?,'pending',?,?,?,?,?,?,?)`, crypto.randomUUID(), this.live, creditMicros, totalCents, now, now, now, card.customer_id, card.payment_method_id, card.email, card.fingerprint);
    return now;
  }

  private unresolved() {
    return this.sql.exec("SELECT 1 FROM auto_top_up_attempts WHERE live=? AND status='needs_review' LIMIT 1", this.live).toArray().length > 0;
  }

  async check() {
    const at = this.storage.transactionSync(() => this.trigger());
    if (at !== undefined) await this.account.alarm(at);
  }

  async update(input: BillingPatch & { actor: BillingActor }) {
    this.ensure();
    const result = this.storage.transactionSync(() => this.updateSync(input));
    if (!result.ok) return result;
    if (result.alarm !== undefined) await this.account.alarm(result.alarm);
    await this.cancelIntent(result.cancel);
    return { ok: true as const, controls: this.controls() };
  }

  private updateSync(input: BillingPatch & { actor: BillingActor }) {
    const fail = (code: keyof typeof billingErrors) => ({ ok: false as const, code, status: billingErrors[code][0], message: billingErrors[code][1], effect: undefined });
    const p = this.account.profile(), s = this.settings(), patch = input.autoTopUp;
    const cap = input.monthlyCapUsd ?? p.monthlyCapUsd;
    const threshold = patch?.thresholdUsd !== undefined ? patch.thresholdUsd * 100 : s.threshold_cents;
    const amount = patch?.amountUsd !== undefined ? patch.amountUsd * 100 : s.amount_cents;
    const enabled = patch?.enabled ?? !!s.enabled, turnOn = patch?.enabled === true && (!s.enabled || !!s.paused_reason);
    const raise = (cap || Infinity) > (p.monthlyCapUsd || Infinity);
    const lower = (cap || Infinity) < (p.monthlyCapUsd || Infinity);
    const restoresCap = input.actor.kind === "console" && cap > 0 && s.console_resume_at !== null;
    if (input.monthlyCapUsd !== undefined && this.account.internal()) return fail("cap_managed_by_camelrun");
    if (patch && (patch.amountUsd !== undefined || patch.thresholdUsd !== undefined || patch.enabled === true)) validatePair(amount, threshold);
    if (patch?.enabled === true && !this.available()) return fail("auto_top_up_unavailable");
    if ((raise || turnOn || (threshold ?? 0) > (s.threshold_cents ?? 0) || (amount ?? 0) > (s.amount_cents ?? 0)) && input.actor.kind !== "console") return fail("console_required");
    if ((patch?.amountUsd !== undefined || patch?.thresholdUsd !== undefined || patch?.enabled === true) &&
        amountAboveCap(dollars(amount), cap)) return fail("amount_above_monthly_cap");
    if (turnOn) {
      if (!this.card()) return fail("card_required");
      if (requiresCardAction(s.paused_reason) || this.cardActionRequired() || this.pendingDecline()) return fail("card_action_required");
    }
    if (turnOn && !cap) return fail("monthly_cap_required");
    if (turnOn && this.unresolved()) return fail("auto_top_up_unavailable");
    if (enabled && (!amount || !threshold)) invalidBillingInput("Auto top-up needs `thresholdUsd` and `amountUsd`.");

    const open = this.outstanding();
    const spend = this.account.spend(), month = this.monthAutoCredit();
    const settingsChanged = turnOn || amount !== s.amount_cents || threshold !== s.threshold_cents;
    const cancelUnsent = open && !sentToStripe(open) && (lower || settingsChanged);
    // Preview without the reservation. A 409 leaves the pending attempt intact.
    const projection = this.chargeProjection(p.balanceUsd, month, open, !!cancelUnsent);
    const remaining = amount ? remainingTopUps(cap, spend, projection.balance, projection.monthCredit, amount / 100) : 0;
    const message: string[] = [], effect: BillingChangeEffect = { message: "" };
    const price = amount ? creditPrice(amount / 100).totalCents / 100 : 0;
    if (cap !== p.monthlyCapUsd) {
      const now = Date.now(), date = nextMonthStartUtc(now);
      const { blocksNow, blocksInDays, requiresConfirmation, trailingDailyUsd } = capChangeEffect(this.account.headroom(), { monthlyCapUsd: cap }, false, p.hardMonthlyCap, now);
      const roomUsd = Math.max(0, cap - spend);
      effect.monthlyCap = { fromUsd: p.monthlyCapUsd, toUsd: cap, direction: raise ? "raise" : "lower", roomUsd, monthSpendUsd: spend,
        blocksNow, blocksInDays, trailingDailyUsd, resetsAt: new Date(date).toISOString() };
      if (!raise) effect.monthCreditUsd = month.total;
      if (raise) {
        message.push(`A ${fmtUsd(cap)} monthly cap lets your agents spend ${fmtUsd(roomUsd)} more this month.`);
        if (enabled && amount) {
          const count = remaining, max = count * Math.round(price * 100) / 100;
          effect.autoTopUp = { maxChargeUsd: max, maxTopUps: count };
          message.push(`Auto top-up can charge your card up to ${fmtUsd(max)} more this month (${count} top-ups).`);
        }
      }
      if (blocksNow) message.push(`You've spent ${fmtUsd(spend)} this month, so a ${fmtUsd(cap)} monthly cap stops new runs now, until 00:00 UTC on ${date}.`);
      else if (requiresConfirmation) message.push(`At your recent rate of ${fmtUsd(trailingDailyUsd)} a day, a ${fmtUsd(cap)} monthly cap is reached in about ${Math.round(blocksInDays! * 24)} hours. New runs then stop until 00:00 UTC on ${date}.`);
    }
    if (lower && open && sentToStripe(open)) {
      effect.inProgressTopUp = amounts(open);
      message.push(`A ${fmtUsd(effect.inProgressTopUp.chargeUsd)} charge to add ${fmtUsd(effect.inProgressTopUp.amountUsd)} is already under way and can't be stopped.`);
    }
    const projected = { ...s, enabled: Number(enabled), threshold_cents: threshold, amount_cents: amount,
      console_resume_at: restoresCap ? null : s.console_resume_at,
      paused_reason: turnOn || (restoresCap && s.paused_reason === "no_cap") ? null : s.paused_reason };
    const immediate = this.patchCharge(p, s, projected, cap, spend, projection, open);
    if (immediate) {
      Object.assign(effect, immediate);
      message.push(immediate.message);
    }
    if (message.length && !input.confirm) return confirmation({ ...effect, message: message.join(" ") });
    const actor = actorLabel(input.actor);
    if (cancelUnsent) {
      this.sql.exec("UPDATE auto_top_up_attempts SET status='cancelled',failure_code=?,updated_at=? WHERE id=?",
        lower ? "cap_lowered" : "settings_changed", Date.now(), open.id);
    }
    if (cap !== p.monthlyCapUsd) {
      this.sql.exec("UPDATE tenant_profile SET monthly_cap_usd=?,limits_updated_at=? WHERE id=1", cap, Date.now());
      this.account.audit([{ action: "self_serve", field: "monthly_cap_usd", oldValue: p.monthlyCapUsd, newValue: cap }], actor, null);
    }
    const cancel = turnOn && s.paused_reason ? this.closeFailedAttempt() : undefined;
    if (restoresCap) this.sql.exec("DELETE FROM stripe_console_resume WHERE id=1");
    if (patch) {
      let off = enabled ? null : s.off_reason;
      if (patch.enabled === false) off = input.actor.kind === "api_key" ? "api_key" : null;
      const deferResume = turnOn && !!s.paused_reason && cardPauses.has(s.paused_reason) && this.pendingUntil() !== undefined;
      this.writeSettings(s, { enabled, threshold, amount, off, keepPause: (patch.enabled === undefined && projected.paused_reason !== null) || deferResume,
        resumeOnReceipt: deferResume }, actor, "self_serve", null, patch.enabled === false ? "disable" : "on_change");
      this.sql.exec("UPDATE tenant_profile SET limits_updated_at=? WHERE id=1", Date.now());
    }
    if (restoresCap && !patch) this.capRestored();
    return { ok: true as const, cancel, alarm: this.trigger() };
  }

  // Called inside addCredits' ledger transaction, including when a previous Worker already wrote the receipt.
  succeeded(id: string, intent: string, amountUsd: number, customerId?: string, live?: boolean, resolution?: Resolution) {
    this.ensure();
    const row = this.sql.exec<Attempt>("SELECT * FROM auto_top_up_attempts WHERE id=?", id).toArray()[0];
    if (!row || row.credit_micros !== Math.round(amountUsd * 1e6) || (row.payment_intent && row.payment_intent !== intent) ||
        (customerId !== undefined && row.customer_id !== customerId) || (live !== undefined && row.live !== Number(live))) {
      throw new ApiError(502, "stripe_credit_conflict", "Stripe payment differs from its receipt");
    }
    this.stopForPendingReversal(intent);
    if (row.status === "succeeded") return;
    this.sql.exec("UPDATE auto_top_up_attempts SET status='succeeded',payment_intent=?,poll_review=0,fingerprint_check_at=NULL,lease_until=0,updated_at=? WHERE id=?", intent, Date.now(), id);
    // An old Worker can deliver both the purchase and its refund before this object learns the PI's order.
    const reversal = this.sql.exec<{ ref_id: string }>("SELECT ref_id FROM stripe_credit_reversals WHERE payment_intent=? ORDER BY rowid DESC LIMIT 1", intent).toArray()[0];
    if (reversal) this.applyRecordedReversal(reversal.ref_id, !!row.live);
    if (row.status === "needs_review") this.finishReview(row, "succeeded", resolution);
    return { alarm: this.trigger() };
  }

  async notifyPaused(reason: BillingPause, attemptId: string | null) {
    const tenantId = this.account.profile().id;
    const alert = this.storage.transactionSync(() => this.account.claimAlert());
    if (alert) {
      const requestId = attemptId && this.sql.exec<{ stripe_request_id: string | null }>(
        "SELECT stripe_request_id FROM auto_top_up_attempts WHERE id=?", attemptId).one().stripe_request_id;
      await sendOpsAlert(this.env, "ops.auto_top_up_paused", `auto_top_up:${tenantId}:${attemptId ?? Date.now()}`,
        { tenantId, reason, attemptId, ...(requestId && { stripeRequestId: requestId }) });
    }
  }

  private capRestored() {
    if (this.exists()) this.sql.exec("UPDATE auto_top_up SET paused_reason=NULL,paused_at=NULL,updated_at=? WHERE id=1 AND paused_reason='no_cap'", Date.now());
  }

  capRemoved() {
    if (!this.exists()) return;
    const s = this.settings();
    if (!s.enabled || s.paused_reason) return;
    this.sql.exec("UPDATE auto_top_up SET paused_reason='no_cap',paused_at=?,updated_at=? WHERE id=1", Date.now(), Date.now());
    const open = this.open();
    if (open && !sentToStripe(open)) this.sql.exec("UPDATE auto_top_up_attempts SET status='cancelled',failure_code='cap_lowered',updated_at=? WHERE id=?", Date.now(), open.id);
    return { attemptId: open?.id ?? null };
  }

  private failedCardReplaced(a: Attempt, saved: Card, fingerprint: string | null, missingParam?: string | null) {
    if (missingParam === "customer") return saved.customer_id !== a.customer_id;
    if (missingParam === "payment_method") return saved.payment_method_id !== a.payment_method_id;
    return saved.payment_method_id !== a.payment_method_id && !!fingerprint && !!saved.fingerprint && saved.fingerprint !== fingerprint;
  }

  private requireCardAction(live: number, saved: Card, reason: BillingPause, fingerprint: string | null) {
    if (requiresCardAction(reason)) this.sql.exec("INSERT OR REPLACE INTO stripe_card_action_required VALUES(?,?,?,?)",
      live, saved.payment_method_id, fingerprint ?? saved.fingerprint, reason);
  }

  private async pause(a: Attempt, reason: BillingPause, code: string | null, decline: string | null, pi: string | null,
    options: { poll?: boolean; resolution?: Resolution; fingerprint?: string | null; missingParam?: string | null } = {}) {
    const now = Date.now(), next = now + POLL_INTERVAL;
    let nextAttempt: number | undefined;
    const changed = this.storage.transactionSync(() => {
      const status = reason === "needs_review" ? "needs_review" : "failed";
      const row = this.sql.exec(`UPDATE auto_top_up_attempts SET status=?,failure_code=?,decline_code=?,payment_intent=COALESCE(?,payment_intent),
        poll_review=?,next_try_at=?,lease_until=0,updated_at=? WHERE id=? AND tries=? AND (${OPEN} OR status='needs_review')`,
        status, code, decline, pi, Number(!!options.poll), next, now, a.id, a.tries);
      if (!row.rowsWritten) return false;
      if (pi) this.stopForPendingReversal(pi);
      if (a.status === "needs_review" && status !== "needs_review") this.finishReview(a, status, options.resolution);
      let pauseDisabled = false;
      if (cardPauses.has(reason)) {
        const saved = this.card();
        pauseDisabled = !!saved;
        const fingerprint = options.fingerprint ?? null;
        const identify = !fingerprint && code !== "resource_missing";
        this.sql.exec(`UPDATE auto_top_up_attempts SET card_failed_at=?,card_failure_reason=?,failed_fingerprint=?,fingerprint_check_at=? WHERE id=?`,
          now, reason, fingerprint, identify ? next : null, a.id);
        const param = code === "resource_missing" && (options.missingParam === "customer" || options.missingParam === "payment_method")
          ? options.missingParam : undefined;
        if (param) this.sql.exec("INSERT OR REPLACE INTO stripe_missing_resources VALUES(?,?)", a.id, param);
        if (saved && this.failedCardReplaced(a, saved, fingerprint, param)) {
          nextAttempt = this.trigger();
          return false;
        }
        if (identify) nextAttempt = next;
        else if (saved) this.requireCardAction(a.live, saved, reason, fingerprint);
      }
      if (reason === "needs_review" && a.status === "needs_review") return false;
      // A failure on the saved card still pauses its pending enable instruction after the account was turned off.
      return this.sql.exec("UPDATE auto_top_up SET paused_reason=?,paused_at=?,resume_on_receipt=0,updated_at=? WHERE id=1 AND (enabled=1 OR ?)",
        reason, now, now, Number(pauseDisabled)).rowsWritten > 0 || reason === "needs_review";
    });
    if (nextAttempt !== undefined) await this.account.alarm(nextAttempt);
    if (options.poll) await this.account.alarm(next);
    if (reason === "needs_review" && changed) console.error({ event: "auto_top_up_reconcile_required", tenantId: this.account.profile().id, attemptId: a.id });
    if (changed && reason === "needs_review") await this.notifyPaused(reason, a.id);
    return changed;
  }

  private async retry(a: Attempt, delay: number, status: "pending" | "processing",
    { pi = a.payment_intent, confirm = a.confirm_number, networkFailures = 0, lookup = false }:
      { pi?: string | null; confirm?: number; networkFailures?: number; lookup?: boolean } = {}) {
    const now = Date.now();
    const deadline = a.created_at + (lookup || (pi && !confirm) ? REVIEW_AGE : CREATE_WINDOW);
    const next = deadline > now ? Math.min(now + delay, deadline) : now + delay;
    const changed = this.storage.transactionSync(() => {
      const updated = this.sql.exec(`UPDATE auto_top_up_attempts SET status=?,payment_intent=?,confirm_count=MAX(confirm_count,confirm_number,?),confirm_number=?,
        next_try_at=?,lease_until=0,updated_at=?,network_failures=? WHERE id=? AND tries=? AND ${OPEN}`, status, pi, confirm, confirm, next, now, networkFailures, a.id, a.tries);
      if (updated.rowsWritten && pi) this.stopForPendingReversal(pi);
      return updated.rowsWritten;
    });
    if (changed) await this.account.alarm(next);
  }

  // Listing a single customer's intents is consistent. Search can miss a recently accepted create.
  private async lookup(a: Attempt): Promise<StripeObject | undefined> {
    const query = new URLSearchParams({ customer: a.customer_id, "created[gte]": String(Math.floor(a.created_at / 1000) - 60), limit: "100" });
    const cursors = new Set<string>();
    for (;;) {
      const page = await this.attemptRequest(a, `payment_intents?${query}`);
      if (!Array.isArray(page.data) || typeof page.has_more !== "boolean") throw new Error("Invalid payment intent list");
      const found = page.data.find((pi: StripeObject) => pi.metadata?.order === a.id);
      if (found) {
        this.verifyIntent(a, found);
        return found;
      }
      if (!page.has_more) return;
      const cursor = page.data.at(-1)?.id;
      if (!/^pi_[A-Za-z0-9]+$/.test(cursor ?? "") || cursors.has(cursor)) throw new Error("Invalid payment intent cursor");
      cursors.add(cursor);
      query.set("starting_after", cursor);
    }
  }

  private verifyIntent(a: Attempt, pi: StripeObject) {
    if (!/^pi_[A-Za-z0-9]+$/.test(pi.id ?? "") || (a.payment_intent && pi.id !== a.payment_intent) ||
        pi.livemode !== !!a.live || pi.amount !== a.total_cents || pi.currency !== "usd" || pi.customer !== a.customer_id ||
        pi.metadata?.order !== a.id) throw new Error("Unexpected payment intent");
  }

  private finishReview(a: Attempt, status: string, resolution?: Resolution) {
    if (!this.unresolved()) this.sql.exec("UPDATE auto_top_up SET paused_reason=NULL,paused_at=NULL,updated_at=? WHERE paused_reason='needs_review'", Date.now());
    if (resolution) this.account.audit([{ action: "auto_top_up_resolve", field: a.id, oldValue: "needs_review", newValue: status }], resolution.actor, resolution.reason);
  }

  async resolve({ attemptId, actor, reason, outcome }: Resolution & { attemptId: string; outcome?: "not_created" }) {
    this.ensure();
    const read = () => this.sql.exec<Attempt>("SELECT * FROM auto_top_up_attempts WHERE id=? AND live=?", attemptId, this.live).toArray()[0];
    const a = read();
    if (!a) throw new ApiError(404, "attempt_not_found", "Auto top-up attempt not found.");
    if (a.status === "pending" || a.status === "processing") throw new ApiError(409, "attempt_open", "The auto top-up attempt is still open.");
    let next: number | undefined;
    if (a.status === "needs_review") {
      const lookupAt = Date.now();
      let pi = a.payment_intent ? await this.attemptRequest(a, `payment_intents/${a.payment_intent}`) : await this.lookup(a);
      if (!pi) {
        const current = read()!;
        if (current.status !== "needs_review" || (!current.payment_intent && outcome !== "not_created")) {
          return { attemptId, status: current.status, paymentIntent: current.payment_intent };
        }
        if (current.payment_intent) pi = await this.attemptRequest(a, `payment_intents/${current.payment_intent}`);
      }
      if (pi) this.verifyIntent(a, pi);
      if (pi?.status === "succeeded") {
        if (pi.amount_received !== a.total_cents) throw new ApiError(502, "stripe_credit_conflict", "Stripe payment differs from its receipt");
        await this.account.credit(a.id, pi.id, a.credit_micros / 1e6, { actor, reason });
      } else if (pi?.status === "requires_action" || (pi?.status === "requires_payment_method" && pi.last_payment_error)) {
        await this.settleCardFailure(a, pi, { actor, reason });
      } else {
        const deadline = earliestOperatorRelease(a);
        if (!pi && lookupAt < deadline) {
          throw new ApiError(409, "auto_top_up_attempt_too_new", `Stripe may still finish this charge. Resolve it after ${new Date(deadline).toISOString()}.`);
        }
        if (pi && pi.status !== "canceled") {
          if (!a.payment_intent && Date.now() >= a.created_at + REVIEW_AGE && (pi.status === "processing" || pi.status === "requires_capture")) {
            // A review that started on a failed lookup can first learn the in-flight PI here.
            await this.pause(a, "needs_review", null, null, pi.id, { poll: true });
          }
          if (pi.status === "processing") {
            throw new ApiError(409, "auto_top_up_attempt_processing", "Stripe is still processing this charge. Resolve it once it has finished.");
          }
          if (!["requires_payment_method", "requires_confirmation", "requires_action", "requires_capture"].includes(pi.status)) {
            throw new ApiError(502, "stripe_unavailable", "Stripe request failed; retry later");
          }
          await this.cancelAndVerify(a, pi.id);
        }
        const status = pi ? "failed" : "cancelled";
        next = this.storage.transactionSync(() => {
          const updated = this.sql.exec(`UPDATE auto_top_up_attempts SET status=?,payment_intent=?,failure_code=?,poll_review=0,lease_until=0,updated_at=?
            WHERE id=? AND status='needs_review'`, status, pi?.id ?? null, pi?.last_payment_error?.code ?? (pi ? null : "not_created"), Date.now(), a.id);
          if (updated.rowsWritten) {
            if (pi) this.stopForPendingReversal(pi.id);
            this.finishReview(a, status, { actor, reason });
            return this.trigger();
          }
        });
      }
    } else if (this.settings().paused_reason === "needs_review" && !this.unresolved()) {
      // Older objects could record a successful webhook without clearing its review pause.
      next = this.storage.transactionSync(() => {
        this.finishReview(a, a.status, { actor, reason });
        return this.trigger();
      });
    }
    if (next !== undefined) await this.account.alarm(next);
    const result = read()!;
    return { attemptId, status: result.status, paymentIntent: result.payment_intent };
  }

  private attemptRequest(a: Attempt, path: string, body?: URLSearchParams, key?: string, cardErrors = false) {
    return stripeRequest(this.env, path, body, key, cardErrors, requestId => {
      // Keep the request that could have charged the card when later reads or cancellations also fail.
      const charging = !!body && !path.endsWith("/cancel");
      this.storage.transactionSync(() => this.sql.exec(`UPDATE auto_top_up_attempts SET stripe_request_id=?
        WHERE id=? AND (? OR stripe_request_id IS NULL)`, requestId, a.id, Number(charging)));
    });
  }

  private async stripeAttempt(a: Attempt, tenantId: string, canConfirm: boolean) {
    const key = `camelrun:auto-top-up:${a.id}`;
    if (a.payment_intent) {
      const path = `payment_intents/${a.payment_intent}`;
      if (a.confirm_number && canConfirm) {
        const body = new URLSearchParams({ payment_method: a.payment_method_id, off_session: "true", "expand[]": "payment_method" });
        return this.attemptRequest(a, `${path}/confirm`, body, `${key}:confirm:${a.confirm_number}`, true);
      }
      return this.attemptRequest(a, `${path}?expand[]=payment_method`, undefined, undefined, true);
    }
    const body = new URLSearchParams({ amount: String(a.total_cents), currency: "usd", customer: a.customer_id, payment_method: a.payment_method_id,
      off_session: "true", confirm: "true", "payment_method_types[0]": "card", description: "camelRun auto top-up",
      "metadata[purpose]": "agent-runtime-credit", "metadata[credit]": String(a.credit_micros), "metadata[order]": a.id, "metadata[tenant]": tenantId,
      "metadata[source]": "auto_top_up", "expand[]": "payment_method", ...(a.email && { receipt_email: a.email }) });
    return this.attemptRequest(a, "payment_intents", body, key, true);
  }

  // V2-L31. A decline is terminal for charging. Only its fingerprint lookup may be retried.
  private async identifyDecline(a: Attempt, response?: StripeObject) {
    const reason = a.card_failure_reason, checkAt = a.fingerprint_check_at;
    if (!reason || checkAt === null) return;
    let fingerprint: string | null = null;
    try {
      let pi = response;
      if (!pi?.latest_charge) {
        pi = a.payment_intent ? await this.attemptRequest(a, `payment_intents/${a.payment_intent}?expand[]=payment_method`) : await this.lookup(a);
        if (pi) {
          this.verifyIntent(a, pi);
          fingerprint = failedCardFingerprint(pi);
        }
      }
      if (!fingerprint && pi?.latest_charge) {
        const chargeId = stripeId(pi.latest_charge, "ch");
        const charge = await this.attemptRequest(a, `charges/${chargeId}`);
        if (charge.id === chargeId && stripeId(charge.payment_intent, "pi") === (a.payment_intent ?? pi.id)) {
          fingerprint = failedCardFingerprint({ latest_charge: charge });
        }
      }
    } catch { /* Keep the decline paused until Stripe identifies the card. */ }
    const next = this.storage.transactionSync(() => {
      const retryAt = fingerprint ? null : Date.now() + POLL_INTERVAL;
      const changed = this.sql.exec(`UPDATE auto_top_up_attempts SET failed_fingerprint=?,fingerprint_check_at=?
        WHERE id=? AND status='failed' AND fingerprint_check_at=?`, fingerprint, retryAt, a.id, checkAt);
      if (!changed.rowsWritten) return;
      if (!fingerprint) return retryAt;
      const saved = this.card();
      if (!saved) return;
      if (!this.failedCardReplaced(a, saved, fingerprint)) {
        this.requireCardAction(a.live, saved, reason, fingerprint);
        return;
      }
      this.sql.exec(`UPDATE auto_top_up SET paused_reason=NULL,paused_at=NULL,updated_at=?
        WHERE id=1 AND paused_reason=? AND paused_at=?`, Date.now(), reason, a.card_failed_at);
      return this.trigger();
    });
    if (next != null) await this.account.alarm(next);
  }

  private async recordCardFailure(a: Attempt, pi: StripeObject, reason: BillingPause, code: string | null,
    decline: string | null, id: string | null, resolution?: Resolution) {
    const fingerprint = pi.failedFingerprint ?? failedCardFingerprint(pi);
    const paused = await this.pause(a, reason, code, decline, id, { resolution, fingerprint, missingParam: pi.missingParam ?? pi.last_payment_error?.param });
    if (!fingerprint && code !== "resource_missing") {
      const pending = this.pendingDecline();
      if (pending?.id === a.id) {
        await this.identifyDecline(pending, pi);
        const settings = this.settings();
        if (settings.paused_reason !== reason || settings.paused_at !== pending.card_failed_at) return false;
      }
    }
    if (paused) await this.notifyPaused(reason, a.id);
    return paused;
  }

  private async settleCardFailure(a: Attempt, pi: StripeObject, resolution?: Resolution) {
    const authentication = pi.status === "requires_action";
    const code = pi.last_payment_error?.code ?? (authentication ? "authentication_required" : null);
    const decline = pi.last_payment_error?.decline_code ?? null;
    const reason = authentication ? "authentication_required" : declineReason(code, decline);
    const paused = await this.recordCardFailure(a, pi, reason, code, decline, pi.id, resolution);
    if (paused && (resolution || this.available())) await this.cancelIntent(pi.id);
  }

  private async handleResult(a: Attempt, pi: StripeObject, canConfirm: boolean) {
    if (pi.ok === false || ["requires_action", "requires_confirmation", "requires_payment_method", "canceled"].includes(pi.status)) {
      const error = pi.last_payment_error;
      const code = pi.code ?? error?.code ?? (pi.status === "requires_action" ? "authentication_required" : null);
      const decline = pi.declineCode ?? error?.decline_code ?? null;
      const id = pi.paymentIntentId ?? pi.id ?? a.payment_intent;
      if (id && (!/^pi_[A-Za-z0-9]+$/.test(id) || (a.payment_intent && a.payment_intent !== id))) throw new Error("Unexpected payment intent");
      const nextConfirm = Math.max(a.confirm_count, a.confirm_number) + 1;
      const retryProcessingError = code === "processing_error" && !decline && id && nextConfirm <= 2;
      if (!canConfirm && pi.ok !== false) {
        this.verifyIntent(a, pi);
        if (pi.status === "requires_action") {
          await this.settleCardFailure(a, pi);
          return;
        }
        const awaitingConfirm = a.confirm_number && (pi.status === "requires_confirmation" ||
          (pi.status === "requires_payment_method" && (!error || (code === "processing_error" && !decline))));
        if (awaitingConfirm || (pi.status === "requires_payment_method" && retryProcessingError)) {
          if (Date.now() >= a.created_at + REVIEW_AGE || a.status === "needs_review") {
            await this.pause(a, "needs_review", code, decline, id, { poll: true });
          } else await this.retry(a, POLL_INTERVAL, "pending", { pi: id, confirm: a.confirm_number || nextConfirm, lookup: true });
          return;
        }
        if (pi.status === "requires_payment_method" && error) {
          await this.settleCardFailure(a, pi);
          return;
        }
        if (pi.status !== "canceled") {
          // A read-only alarm can observe settlement but cannot cancel. Keep the attempt blocking.
          if (!this.available()) {
            if (Date.now() >= a.created_at + REVIEW_AGE) await this.pause(a, "needs_review", code, decline, id, { poll: true });
            else await this.retry(a, 5 * 60_000, "processing", { pi: id, confirm: 0 });
            return;
          }
          await this.cancelAndVerify(a, pi.id);
        }
        this.storage.transactionSync(() => {
          const updated = this.sql.exec(`UPDATE auto_top_up_attempts SET status='cancelled',poll_review=0,lease_until=0,updated_at=?
            WHERE id=? AND tries=? AND (${OPEN} OR poll_review=1)`, Date.now(), a.id, a.tries);
          if (updated.rowsWritten && a.poll_review) this.finishReview(a, "cancelled");
        });
        await this.check();
        return;
      }
      if (retryProcessingError) {
        await this.retry(a, nextConfirm === 1 ? 60_000 : 600_000, "pending", { pi: id, confirm: nextConfirm });
        return;
      }
      await this.recordCardFailure(a, pi, declineReason(code, decline), code, decline, id);
      return;
    }
    this.verifyIntent(a, pi);
    if (pi.status === "processing" || pi.status === "requires_capture") {
      if (Date.now() >= a.created_at + REVIEW_AGE) await this.pause(a, "needs_review", null, null, pi.id, { poll: true });
      else await this.retry(a, POLL_INTERVAL, "processing", { pi: pi.id, confirm: 0 });
      return;
    }
    if (pi.status !== "succeeded" || pi.amount_received !== a.total_cents) throw new Error("Unexpected payment result");
    await this.account.credit(a.id, pi.id, a.credit_micros / 1e6);
    const pm = pi.payment_method;
    if (pm?.type === "card" && pm.id === a.payment_method_id && pm.card) {
      this.sql.exec("UPDATE stripe_cards SET brand=?,last4=?,exp_month=?,exp_year=? WHERE live=? AND payment_method_id=?",
        pm.card.brand, pm.card.last4, pm.card.exp_month, pm.card.exp_year, a.live, pm.id);
    }
  }

  async rearm() {
    if (this.env.STRIPE_AUTO_TOP_UP !== "on") throw billingError("billing_settings_unavailable");
    if (this.ready) this.onWake();
    else if (!this.exists()) return false;
    const holds = await this.reconcileHolds();
    const setups = await this.reconcileSetups();
    const at = this.storage.transactionSync(() => this.nextAlarm(this.trigger()));
    if (at !== undefined) await this.account.alarm(at);
    return holds || !!setups;
  }

  async alarm() {
    if (!this.exists()) return;
    await this.reconcileHolds();
    await this.reconcileSetups();
    const decline = this.pendingDecline();
    if (decline?.fingerprint_check_at != null && decline.fingerprint_check_at <= Date.now()) await this.identifyDecline(decline);
    await this.chargeDue();
  }

  alarmDeadline() {
    return this.ready ? this.nextAlarm() : undefined;
  }

  private async chargeDue() {
    const claim = this.storage.transactionSync(() => {
      this.stopForRollbackReversal();
      const next = this.trigger();
      const now = Date.now();
      const a = this.open() ?? this.sql.exec<Attempt>(
        "SELECT * FROM auto_top_up_attempts WHERE live=? AND status='needs_review' AND poll_review=1 LIMIT 1", this.live).toArray()[0];
      if (!a) return { next };
      const due = Math.max(a.lease_until, a.next_try_at);
      const pending = this.pendingUntil();
      if (due > now) return { next: Math.min(due, pending ?? due) };
      if (pending !== undefined && (!a.payment_intent || a.confirm_number) && now < a.created_at + CREATE_WINDOW) {
        // Preserve the Stripe retry deadline. Releasing the last hold restores it in the same transaction.
        const until = Math.min(pending, a.created_at + CREATE_WINDOW);
        this.sql.exec("UPDATE auto_top_up_attempts SET held_retry_at=COALESCE(held_retry_at,next_try_at),next_try_at=? WHERE id=?", until, a.id);
        return { next: until };
      }
      const p = this.account.profile(), s = this.settings();
      const expired = now >= a.created_at + REVIEW_AGE;
      const eligibility = this.sendEligibility(p, s, a);
      const canConfirm = !!eligibility.card;
      if (!sentToStripe(a) && !canConfirm) {
        this.sql.exec("UPDATE auto_top_up_attempts SET status='cancelled',failure_code=?,updated_at=? WHERE id=?",
          eligibility.capped || !p.monthlyCapUsd ? "cap_lowered" : null, now, a.id);
        return { next: this.trigger() };
      }
      const lastCreate = a.last_create_at ?? a.updated_at;
      const lookup = !a.payment_intent && !canConfirm;
      if (lookup && !expired && now - lastCreate < 120_000) {
        const due = Math.min(lastCreate + 120_000, a.created_at + REVIEW_AGE);
        this.sql.exec("UPDATE auto_top_up_attempts SET lookup_only=1,next_try_at=? WHERE id=?", due, a.id);
        return { next: due };
      }
      const createAt = !a.payment_intent && !lookup ? now : a.last_create_at;
      this.sql.exec(`UPDATE auto_top_up_attempts SET status=?,tries=tries+1,lease_until=?,updated_at=?,last_create_at=?,first_cap_usd=COALESCE(first_cap_usd,?),
        first_threshold_cents=COALESCE(first_threshold_cents,?),lookup_only=? WHERE id=?`,
        a.poll_review ? "needs_review" : "processing", now + 60_000, now, createAt, p.monthlyCapUsd, s.threshold_cents, Number(!canConfirm), a.id);
      return { attempt: { ...a, tries: a.tries + 1, last_create_at: createAt }, tenantId: p.id, canConfirm, lookup };
    });
    if (!claim.attempt) {
      if (claim.next !== undefined) await this.account.alarm(claim.next);
      return;
    }
    // Dispatch in the same turn as the eligibility check and persisted request timestamp.
    await Promise.all([this.account.alarm(Date.now() + 60_000), this.runAttempt(claim.attempt, claim.tenantId, claim.canConfirm, claim.lookup)]);
  }

  private async runAttempt(a: Attempt, tenantId: string, canConfirm: boolean, lookup: boolean) {
    try {
      if (lookup) {
        const pi = await this.lookup(a);
        if (!pi) {
          if (Date.now() >= a.created_at + REVIEW_AGE || a.status === "needs_review") {
            await this.pause(a, "needs_review", null, null, null, { poll: true });
          } else await this.backoff(a, true);
          return;
        }
        const adopted = this.storage.transactionSync(() => {
          const updated = this.sql.exec(`UPDATE auto_top_up_attempts SET payment_intent=? WHERE id=? AND tries=? AND (${OPEN} OR status='needs_review')`, pi.id, a.id, a.tries);
          if (updated.rowsWritten) this.stopForPendingReversal(pi.id);
          return updated.rowsWritten;
        });
        if (!adopted) return;
        a.payment_intent = pi.id;
        await this.handleResult(a, pi, canConfirm);
      } else {
        await this.handleResult(a, await this.stripeAttempt(a, tenantId, canConfirm), canConfirm);
      }
    } catch {
      if (Date.now() >= a.created_at + REVIEW_AGE || a.status === "needs_review") {
        await this.pause(a, "needs_review", null, null, a.payment_intent, { poll: true });
      } else {
        await this.backoff(a, lookup || !canConfirm);
      }
    }
  }

  private backoff(a: Attempt, lookup: boolean) {
    const status = a.payment_intent && a.status === "processing" && !a.confirm_number ? "processing" : "pending";
    return this.retry(a, RETRY_DELAYS[Math.min(a.network_failures, RETRY_DELAYS.length - 1)], status,
      { networkFailures: a.network_failures + 1, lookup });
  }
}
