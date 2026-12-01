/**
 * End-to-end smoke test of browser sessions against production Cloudflare Browser Run, on both engines, through
 * Browser Run's CDP endpoint (wss://api.cloudflare.com/client/v4/accounts/{account}/browser-run/devtools/browser).
 *
 *   CLOUDFLARE_API_TOKEN=... BROWSER_RUN_ACCOUNT_ID=... \
 *     node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/browser-session-smoke.ts [kitesurf|chromium|both]
 *
 * Kitesurf runs through the Worker's own `kitesurfDriver`. Chromium runs through a REST driver with the binding
 * driver's semantics (acquire with a keep-alive, connect per connection by session id, close), since the binding
 * itself only exists inside a deployed Worker. Every action goes through BrowserSessionManager, as in a run.
 * It prints what worked and what failed per action; it never prints the token. A few minutes of browser time at most.
 */
import { kitesurfDriver, type SessionDriver } from "../worker/src/browser-session/drivers.ts";
import { BrowserSessionManager, type ActionOutcome } from "../worker/src/browser-session/manager.ts";
import { adaptWebSocket, type CdpEndpoint, type CdpSocket } from "../worker/src/lib/cdp.ts";
import { nodeSqlStorage } from "../tests/helpers/node-sql.ts";

const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
const account = process.env.BROWSER_RUN_ACCOUNT_ID ?? "";
if (!token || !account) throw new Error("set CLOUDFLARE_API_TOKEN and BROWSER_RUN_ACCOUNT_ID");
const api = `https://api.cloudflare.com/client/v4/accounts/${account}/browser-run`;
const auth = { Authorization: `Bearer ${token}` };

function nodeOpen(endpoint: CdpEndpoint): Promise<CdpSocket> {
  const url = endpoint.url.replace(/^http/, "ws");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: endpoint.headers } as unknown as string[]);
    ws.addEventListener("open", () => resolve(adaptWebSocket(ws)), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket error")), { once: true });
  });
}

/** Chromium on Browser Run over REST + CDP, with the binding driver's semantics. */
function chromiumRestDriver(): SessionDriver {
  return {
    provider: "cloudflare",
    engine: "chromium",
    billing: "platform",
    persistent: true,
    liveView: true,
    async acquire(keepAliveMs) {
      const res = await fetch(`${api}/devtools/browser?keep_alive=${Math.min(1_200_000, Math.max(10_000, keepAliveMs))}`, { method: "POST", headers: auth });
      const body = (await res.json()) as { sessionId?: string };
      if (!body.sessionId) throw new Error(`acquire failed: HTTP ${res.status}`);
      return body.sessionId;
    },
    connect: (id) => nodeOpen({ url: `${api}/devtools/browser/${id}`, headers: auth }),
    async release(id) {
      if (id) await fetch(`${api}/devtools/browser/${id}`, { method: "DELETE", headers: auth });
    },
    async recordedTimes(id) {
      const res = await fetch(`${api}/devtools/session`, { headers: auth });
      const list = (await res.json()) as Array<{ sessionId: string; startTime?: number; endTime?: number }>;
      return list.find((s) => s.sessionId === id) ?? null;
    },
  };
}

const FORM = `data:text/html,${encodeURIComponent(`<!doctype html><title>Smoke form</title>
<h1>Sign up</h1>
<form id="f"><label>Name <input id="name" name="name"></label>
<label>Plan <select id="plan"><option value="free">Free</option><option value="pro">Pro</option></select></label>
<label><input type="checkbox" id="tos"> I agree</label>
<input type="file" id="cv">
<button type="submit">Submit</button></form>
<button id="al" onclick="alert('hello from the page')">Alert</button>
<p id="out"></p>
<script>
document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault();
  const n = document.getElementById('name').value, p = document.getElementById('plan').value, t = document.getElementById('tos').checked;
  const files = document.getElementById('cv').files.length;
  document.getElementById('out').textContent = 'Thanks ' + n + ' (' + p + ', tos=' + t + ', files=' + files + ')';
  console.log('submitted ' + n);
});
</script>`)}`;

type Result = { step: string; ok: boolean; detail: string; ms: number };

async function runEngine(engine: "kitesurf" | "chromium"): Promise<Result[]> {
  const results: Result[] = [];
  const usage: unknown[] = [];
  const files = new Map<string, string>([["cv.txt", Buffer.from("hello cv").toString("base64")]]);
  const env = { VAULT_SECRET: "smoke-vault-secret-0123456789abcdef", BROWSER_RUN_ACCOUNT_ID: account, BROWSER_RUN_API_TOKEN: token, BROWSER: undefined as never };
  const manager = new BrowserSessionManager({
    sql: nodeSqlStorage(),
    env,
    settings: () => ({ provider: "cloudflare", engine, evaluate: true }),
    driver: async (_p, e) => (e === "kitesurf" ? kitesurfDriver(env, { openSocket: nodeOpen }) : chromiumRestDriver()),
    credentialRecord: async () => null,
    onUsage: (u) => void usage.push(u),
    scheduleReap: async () => {},
    readWorkspaceFile: async (p) => ({ name: p, base64: files.get(p)!, size: Buffer.from(files.get(p)!, "base64").length }),
    writeWorkspaceFile: async (p, b64) => {
      files.set(p, b64);
      return p;
    },
  });
  const ctx = { runId: "smoke", callId: "c" };
  const step = async (name: string, fn: () => Promise<ActionOutcome | string>, check?: (o: ActionOutcome) => string | null) => {
    const t0 = Date.now();
    try {
      const o = await fn();
      const problem = typeof o === "string" || !check ? null : check(o);
      const detail = typeof o === "string" ? o : `${o.summary}${o.notes.length ? ` | notes: ${o.notes.join(" / ")}` : ""}`;
      results.push({ step: name, ok: problem === null, detail: (problem ? `${problem} :: ` : "") + detail.slice(0, 300), ms: Date.now() - t0 });
      return typeof o === "string" ? null : o;
    } catch (err) {
      results.push({ step: name, ok: false, detail: `${(err as { code?: string }).code ?? "error"}: ${(err as Error).message.slice(0, 300)}`, ms: Date.now() - t0 });
      return null;
    }
  };
  const ref = (o: ActionOutcome | null, text: string): string => {
    const all = `${o?.body ?? ""}\n${o?.snapshot?.text ?? ""}`;
    const line = all.split("\n").find((l) => l.toLowerCase().includes(text.toLowerCase()) && /ref=e\d+/.test(l));
    return line ? /ref=(e\d+)/.exec(line)![1]! : "e0";
  };

  const opened = await step("open example.com", () => manager.open({ url: "https://example.com", viewport: { width: 1100, height: 750 } }, ctx), (o) => (o.session.engine === engine ? null : "wrong engine"));
  const snap = await step("snapshot", () => manager.snapshot(undefined, ctx, {}), (o) => (/link/.test(o.body ?? "") ? null : "no link in snapshot"));
  console.log(`--- ${engine} example.com snapshot:\n${snap?.body ?? opened?.snapshot?.text}`);
  await step("click link", () => manager.click(undefined, ctx, { ref: ref(snap, "link") }), (o) => (o.session.url && !o.session.url.startsWith("https://example.com") ? null : `still on ${o.session.url}`));
  await step("wait url iana", () => manager.wait(undefined, ctx, { url: "iana.org", timeoutMs: 15_000 }));
  await step("back", () => manager.history(undefined, ctx, { direction: "back" }), (o) => (o.session.url?.includes("example.com") ? null : `at ${o.session.url}`));
  await step("state check (viewport)", async () => {
    const ev = await manager.evaluate(undefined, ctx, { expression: "innerWidth + 'x' + innerHeight" });
    return ev.body === "1100x750" ? ev : { ...ev, summary: `viewport ${ev.body}` };
  }, (o) => (o.body === "1100x750" ? null : `viewport ${o.body}`));
  const form = await step("navigate form (data URL)", () => manager.navigate(undefined, ctx, { url: FORM }));
  console.log(`--- ${engine} form snapshot:\n${form?.snapshot?.text}`);
  await step("type name", () => manager.type(undefined, ctx, { ref: ref(form, "textbox"), text: "Ada Lovelace" }), (o) => (/Ada Lovelace/.test(o.snapshot?.text ?? "") ? null : "typed text not in diff"));
  await step("select plan", () => manager.select(undefined, ctx, { ref: ref(form, "combobox"), values: ["pro"] }));
  await step("check tos (fill)", () => manager.fill(undefined, ctx, { fields: [{ ref: ref(form, "checkbox"), value: true }] }));
  await step("upload file", () => manager.upload(undefined, ctx, { ref: ref(form, "[file]"), paths: ["cv.txt"] }), (o) => (/cv\.txt \(8 bytes\)/.test(o.summary) ? null : "wrong size"));
  files.set("bin.png", "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4z8Dwn4EBAAj+Af/KOtJRAAAAAElFTkSuQmCC");
  await step("upload binary (expect ok on chromium)", () => manager.upload(undefined, ctx, { ref: ref(form, "[file]"), paths: ["bin.png"] }));
  await step("upload text again", () => manager.upload(undefined, ctx, { ref: ref(form, "[file]"), paths: ["cv.txt"] }));
  await step("click submit", () => manager.click(undefined, ctx, { ref: ref(form, 'button "Submit"') }));
  await step("wait Thanks", () => manager.wait(undefined, ctx, { text: "Thanks Ada Lovelace (pro, tos=true, files=1)", timeoutMs: 10_000 }));
  await step("console", () => manager.console(undefined, ctx, { all: true }), (o) => (/submitted Ada/.test(o.body ?? "") ? null : `console: ${o.body}`));
  await step("network", () => manager.network(undefined, ctx, { limit: 5 }));
  await step("press Tab", () => manager.press(undefined, ctx, { key: "Tab" }));
  await step("scroll", () => manager.scroll(undefined, ctx, { direction: "down", amount: 200 }));
  await step("hover", () => manager.hover(undefined, ctx, { ref: ref(form, 'button "Alert"') }));
  await step("alert dialog", () => manager.click(undefined, ctx, { ref: ref(form, 'button "Alert"') }), (o) => (o.session.dialog ? null : "no dialog reported"));
  await step("dismiss dialog", () => manager.dialog(undefined, ctx, { accept: true }));
  await step("extract markdown", () => manager.extract(undefined, ctx, { format: "markdown" }), (o) => (/Sign up/.test(o.body ?? "") ? null : "no heading"));
  const shot = await step("screenshot", () => manager.screenshot(undefined, ctx, {}), (o) => (o.image && o.image.width > 0 ? null : "no image"));
  if (shot?.image) console.log(`--- ${engine} screenshot ${shot.image.width}x${shot.image.height} ${shot.image.base64.length} b64 chars`);
  await step("element screenshot", () => manager.screenshot(undefined, ctx, { ref: ref(form, 'button "Submit"') }));
  await step("tabs new", () => manager.tabs(undefined, ctx, { action: "new", url: "https://example.com" }));
  await step("tabs list", () => manager.tabs(undefined, ctx, { action: "list" }));
  await step("tabs select 1", () => manager.tabs(undefined, ctx, { action: "select", index: 1 }));
  await step("tabs close 2", () => manager.tabs(undefined, ctx, { action: "close", index: 2 }));
  await step("ssrf blocked", async () => {
    try {
      await manager.navigate(undefined, ctx, { url: "http://169.254.169.254/latest/meta-data" });
      return "NOT BLOCKED";
    } catch (err) {
      return (err as { code?: string }).code === "browser_url_blocked" ? "blocked as expected" : `other error ${(err as Error).message}`;
    }
  });
  await step("live view", () => manager.liveView(undefined, ctx, { expiresInSeconds: 60 }), (o) => (/live\.browser\.run/.test(o.summary) ? null : "no url"));
  // A reconnect: drop the in-memory connection and act again.
  await step("reconnect", async () => {
    (manager as unknown as { dropLive(id: string): void }).dropLive(manager.store.listOpen()[0]!.id);
    return manager.snapshot(undefined, ctx, {});
  }, (o) => (o.notes.some((n) => (engine === "chromium" ? /resumed/ : /rebuilt/).test(n)) ? null : `notes: ${o.notes.join(" / ")}`));
  // A run ends: the object drops the socket; the next turn reconnects (Chromium) or rebuilds (Kitesurf).
  await step("next turn after run end", async () => {
    await manager.onRunSettled("smoke");
    return manager.snapshot(undefined, { runId: "smoke-2", callId: "c2" }, {});
  }, (o) => (o.notes.some((n) => (engine === "chromium" ? /resumed/ : /rebuilt/).test(n)) && /example\.com|Example/.test(`${o.session.url} ${o.body}`) ? null : `notes: ${o.notes.join(" / ")} url ${o.session.url}`));
  await step("close", async () => manager.closeByTool(undefined, {}));
  await manager.closeAll("smoke");
  console.log(`--- ${engine} usage: ${JSON.stringify(usage)}`);
  return results;
}

const which = process.argv[2] ?? "both";
const engines = which === "both" ? (["kitesurf", "chromium"] as const) : [which as "kitesurf" | "chromium"];
const all: Record<string, Result[]> = {};
for (const e of engines) all[e] = await runEngine(e);
for (const [e, rs] of Object.entries(all)) {
  console.log(`\n===== ${e}: ${rs.filter((r) => r.ok).length}/${rs.length} ok`);
  for (const r of rs) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.step.padEnd(26)} ${String(r.ms).padStart(6)} ms  ${r.detail.replace(/https:\/\/live\.browser\.run\S+/g, "<live-view-url>")}`);
}
process.exit(0);
