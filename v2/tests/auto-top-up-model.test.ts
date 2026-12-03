import assert from "node:assert/strict";
import { test } from "node:test";
import { start } from "./fixtures/auto-top-up-harness.ts";
import { outcomes, type Data } from "./fixtures/stripe-fake.ts";

function random(seed: number) {
  let state = seed >>> 0;
  return (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * n);
  };
}

// A succeeded intent may be visible at Stripe before either the HTTP answer or the webhook reaches the DO.
// Only that outstanding attempt can lack a receipt. Once it settles, every success must have exactly one.
function receipts(snapshot: Data, intents: Data[]) {
  const credits: Data[] = snapshot.credits;
  for (const pi of intents) {
    const rows = credits.filter(row => row.ref_id === "stripe:" + pi.id);
    if (pi.status === "succeeded") {
      if (pi.metadata.order !== snapshot.row?.attempt_id || rows.length) {
        assert.equal(rows.length, 1);
        assert.equal(rows[0].amount_usd, Number(pi.metadata.credit) / 1e6);
      }
    } else assert.equal(rows.length, 0);
  }
  for (const row of credits) assert.ok(intents.some(pi => pi.status === "succeeded" && row.ref_id === "stripe:" + pi.id));
}

test("seeded interleavings preserve Stripe attempts, receipts, card and consent", { timeout: 300_000 }, async t => {
  const h = await start(t);
  const startSeed = Number(process.env.TOP_UP_SEED ?? 1);
  const seeds = Number(process.env.TOP_UP_SEEDS ?? 200);
  const steps = Number(process.env.TOP_UP_STEPS ?? 40);
  async function run(seed: number) {
    const pick = random(seed);
    const deficit = seed % 6 === 1, exact = seed % 6 === 2;
    const a = await h.account(deficit ? -100 : exact ? 5.06 : pick(5));
    const stripe = h.fake.scenario(a.id);
    let current = await a.snapshot(), step = -1, operation = "";
    let held: { release(): void; done: Promise<unknown> } | undefined;
    const seen = new Set<string>();
    let mayStartCharge = false;
    let observed: Data | undefined;
    const apply = async (op: string, data: Data = {}) => {
      observed = await a.hook(op, data);
      if (observed.row?.enabled && (op === "settle" || op === "settings" && !current.row?.enabled && !observed.code)) mayStartCharge = true;
      if (op === "settings" && current.row?.enabled && !current.row.attempt_id && current.due === null) {
        assert.equal(observed.due, null, "saving settings while on cannot queue a purchase");
      }
      return observed;
    };
    let acceptedTurnOn = false;
    const patch = (settings: Data, key = "enabling") => {
      acceptedTurnOn = settings.enabled === true && key === "enabling";
      const body = settings.enabled === true ? { revision: current.row?.revision ?? 0, ...settings } : settings;
      return apply("settings", { key, patch: body });
    };
    const check = async () => {
      const next = observed ?? await a.snapshot();
      observed = undefined;
      if (!current.row?.enabled && next.row?.enabled) assert.ok(acceptedTurnOn, "off → on requires a caller canEnableCharges accepts");
      acceptedTurnOn = false;
      assert.ok(!next.row?.locked || !next.row.enabled, "a locked account is never on");
      receipts(next, a.intents());
      if (next.due === null && !next.row?.attempt_id) mayStartCharge = false;
      current = next;
    };
    stripe.onCreate = async (p, replay) => {
      const snapshot = await a.snapshot();
      const r = snapshot.row, order = p.get("metadata[order]")!;
      receipts(snapshot, a.intents());
      assert.equal(r.attempt_id, order);
      assert.equal(r.attempt_state, "open");
      assert.ok(!current.row?.attempt_id, "new attempt while prior charge is outstanding");
      assert.ok(mayStartCharge, "one activation or settlement starts at most one charge");
      mayStartCharge = false;
      assert.ok(!replay && !seen.has(order), "an attempt is sent only once, even after a dropped connection");
      seen.add(order);
      assert.equal(r.enabled, 1);
      assert.equal(r.locked, 0);
      assert.ok(snapshot.cap > 0 && snapshot.monthSpendUsd < snapshot.cap, "monthly cap permits the charge at send time");
      assert.equal(r.attempt_amount_cents, r.amount_cents);
      assert.equal(r.attempt_payment_method_id, r.payment_method_id);
      assert.equal(r.attempt_customer_id, r.customer_id);
      assert.equal(p.get("payment_method"), r.attempt_payment_method_id);
      assert.equal(p.get("customer"), r.attempt_customer_id);
      assert.equal(Number(p.get("amount")), r.attempt_amount_cents + Math.round(r.attempt_amount_cents * 550 / 10_000));
      assert.equal(Number(p.get("metadata[credit]")), r.attempt_amount_cents * 10000);
      assert.equal(p.get("metadata[tenant]"), a.id);
    };
    const release = async () => {
      if (!held) return;
      held.release();
      await held.done;
      held = undefined;
    };
    const alarm = async (hold: boolean, outcome = outcomes[pick(outcomes.length)]) => {
      stripe.outcome = outcome;
      if (hold && !held && current.due !== null && current.due <= Date.now() && current.row.enabled && !current.row.attempt_id) {
        const gate = stripe.hold(), done = a.hook("alarm");
        // A stale job may fail its balance or cap recheck and never send.
        const arrived = await Promise.race([gate.arrived.then(() => true), done.then(() => false)]);
        if (arrived) held = { release: gate.release, done };
        else { gate.release(); await done; }
      } else await apply("alarm");
    };
    try {
      await a.save();
      await check();
      await patch({ enabled: true });
      await check();
      if (exact) {
        for (const cost of [0.03, 0.03]) {
          await apply("settle", { cost });
          await check();
          await alarm(false);
          await check();
        }
        assert.equal(seen.size, 0, "exactly the threshold after two settlements");
        await apply("settle", { cost: 0.000001 });
        await check();
      }
      await alarm(!deficit && !!pick(2), deficit ? "succeed" : outcomes[seed % outcomes.length]);
      await check();
      if (deficit) {
        await h.webhook("payment_intent.succeeded", a.intents()[0]);
        await check();
        await patch({ enabled: true });
        await check();
        await patch({ amountUsd: 25 });
        await check();
        await alarm(false);
        await check();
        assert.equal(seen.size, 1, "a very negative opening balance triggers a single purchase");
      }
      for (step = 0; step < steps; step++) {
        const r = current.row;
        const successes = a.intents().filter(pi => pi.status === "succeeded");
        const pi = successes[pick(successes.length)];
        const action = pick(25);
        operation = String(action);
        switch (action) {
          case 0: case 1: case 2: await apply("settle", { cost: 1 + pick(30) }); break;
          case 3: case 4: case 5: await alarm(!!pick(2)); break;
          case 6: await release(); break;
          case 7: case 8:
            if (pi) {
              await h.webhook("payment_intent.succeeded", pi);
              if (pick(2)) await h.webhook("payment_intent.succeeded", pi);
            }
            break;
          case 9: await patch({ enabled: false }, pick(2) ? "api" : "enabling"); break;
          case 10: await patch({ thresholdUsd: 1 + pick(5), amountUsd: 5 + pick(25) }); break;
          case 11: case 12: {
            if (action === 11 && pick(2)) {
              assert.equal((await patch({ enabled: true }, "api")).code, "auto_top_up_forbidden");
              break;
            }
            const expected = r.attempt_id ? "charge_unconfirmed" : r.locked ? "auto_top_up_locked" : !r.payment_method_id ? "card_required"
              : current.cap === 0 ? "monthly_cap_required" : undefined;
            assert.equal((await patch({ enabled: true })).code, expected);
            break;
          }
          case 13: await a.save(String(1000 + pick(9000))); break;
          case 14: await apply("remove"); break;
          case 15: await apply("cap", { cap: [0, 10, 1000][pick(3)] }); break;
          case 16: case 17:
            if (pi) {
              const refund = action === 16;
              const credited = current.credits.some((row: Data) => row.ref_id === "stripe:" + pi.id);
              await h.webhook(refund ? "refund.updated" : "charge.dispute.closed", {
                id: (refund ? "re_" : seed % 2 ? "du_" : "dp_") + pi.id.slice(3), currency: "usd", amount: pi.amount,
                payment_intent: pi.id, status: refund ? "succeeded" : "lost",
              }, {}, credited ? 200 : 503);
            }
            break;
          case 18:
            if (pi) await h.webhook("charge.dispute.created", { payment_intent: pi.id });
            break;
          case 19:
            // Ops verifies Stripe first. A known intent still needs cancellation or a receipt.
            if (r.locked || r.attempt_state === "unknown") {
              const reconciled = !a.intents().some(pi => pi.metadata.order === r.attempt_id);
              const attemptId = reconciled && pick(2) ? r.attempt_id : pick(2) ? undefined : crypto.randomUUID();
              const next = await apply("unlock", { attemptId });
              assert.equal(next.row.attempt_id, r.attempt_state === "unknown" && attemptId === r.attempt_id ? null : r.attempt_id);
            }
            break;
          case 20: if (!held) await apply("advance", { ms: 610_000 }); break;
          case 21: await apply("credit", { amount: pick(5) }); break;
          case 22:
            for (const pi of a.intents().filter(pi => pi.status === "processing")) Object.assign(pi, { status: "succeeded", amount_received: pi.amount });
            break;
          case 23:
            if (pi) assert.equal((await h.webhook("payment_intent.succeeded", { ...pi, customer: "cus_other" }, {}, 502)).error.code, "stripe_credit_conflict");
            break;
          case 24: {
            await a.hook("flag", { on: false });
            const path = "/v2/billing/auto-top-up", headers = { ...a.headers(), "x-worker-flag": "off" };
            assert.equal((await h.call(path, "GET", undefined, headers)).enabled, !!r.enabled);
            await h.call(path, "PATCH", { enabled: true }, headers, 404);
            await h.call(path, "PATCH", { enabled: false }, headers);
            await a.hook("flag", { on: true });
            break;
          }
        }
        await check();
      }
      await release();
      await check();
      await patch({ enabled: false }, "api");
      await check();
      for (const pi of a.intents().filter(pi => pi.status === "processing")) Object.assign(pi, { status: "succeeded", amount_received: pi.amount });
      for (let i = 0; i < 2 && current.row.attempt_id; i++) {
        const order = current.row.attempt_id;
        await apply("advance", { ms: 610_000 });
        await apply("alarm");
        await check();
        if (!a.intents().some(pi => pi.metadata.order === order)) {
          assert.equal(current.row.attempt_id, order, "a miss must stay unconfirmed until ops reconciles it");
          await apply("unlock", { attemptId: order });
          await check();
        }
      }
      assert.equal(current.row.attempt_id, null);
    } catch (cause) {
      throw new Error(`TOP_UP_SEED=${seed}, step ${step}, action ${operation}`, { cause });
    } finally {
      await release();
      stripe.onCreate = undefined;
    }
  }
  // Independent tenants share one workerd and HTTP fixture. Each seed's steps remain strictly ordered.
  let nextSeed = startSeed;
  const runners = Array.from({ length: Math.min(8, seeds) }, async () => {
    while (nextSeed < startSeed + seeds) await run(nextSeed++);
  });
  for (const result of await Promise.allSettled(runners)) if (result.status === "rejected") throw result.reason;
});
