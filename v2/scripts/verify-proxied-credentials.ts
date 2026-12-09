// Live check of native proxied credentials on a deployed camelRun v2 (production or the pilot):
//
//   node --experimental-strip-types scripts/verify-proxied-credentials.ts --api-key-file ~/.camelrun-key \
//     [--base-url https://run.camelai.com] [--model azure/gpt-6-luna] [--requests 20]
//
// The API key is read from the file and never printed. Under that tenant it:
//  1. creates a credential with a random canary value, allowed for httpbin.org only (inject header and body), and an
//     agent with limited networking (httpbin.org, postman-echo.com) that attaches it;
//  2. runs a bash command in the agent's sandbox (the run's `verify` step, so the model's answer does not matter):
//     - the canary is absent from `env`, every /proc/*/environ and cmdline, `ps auxe`, and every file under
//       /workspace, /tmp and $HOME. The sandbox gets the canary only as two halves that are joined inside grep's
//       stdin, so the check itself never writes it to an environment, a command line or a file;
//     - https://httpbin.org/headers with the placeholder in a header: the echo is `[camelrun_masked]` with
//       `X-Camelrun-Egress-Masked: 1`, and holds neither the placeholder nor the canary;
//     - https://postman-echo.com/headers (reachable, but not one of the credential's hosts): the placeholder comes
//       back as it is, with no marker;
//     - a POST to httpbin.org/anything with the placeholder in the body: httpbin reports the body's length, which
//       shows the value's length upstream without echoing it;
//     - per-request latency of `--requests` requests with and without a placeholder (median, p90);
//  3. rotates the credential to a value of another length and checks the same VM (same boot id) sends the new value;
//  4. scans every API response it received for both values, then deletes the agent and the credential.
// Exit 0 when every check passed.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  if (i !== -1) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : fallback;
};
const keyFile = flag("api-key-file");
if (!keyFile) {
  console.error("usage: verify-proxied-credentials.ts --api-key-file PATH [--base-url URL] [--model MODEL] [--requests N]");
  process.exit(2);
}
const apiKey = readFileSync(keyFile.replace(/^~(?=\/)/, process.env.HOME ?? "~"), "utf8").trim();
if (!apiKey) throw new Error(`${keyFile} is empty`);
const baseUrl = (flag("base-url", "https://run.camelai.com") ?? "").replace(/\/+$/, "");
// A non-Claude model by default; the run's text is not checked (the verify step runs the command).
const model = flag("model", "azure/gpt-6-luna")!;
const requests = Math.max(1, Math.min(100, Number(flag("requests", "20"))));

const rand = (n: number) => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => alphabet[b % alphabet.length]).join("");
};
const run = rand(8);
const CRED = `pc-verify-${run}`;
const AGENT = `pc-verify-${run}`;
const ENV = "PC_VERIFY_TOKEN";
// Different lengths: httpbin's reported body length shows which value went upstream.
const VALUE_1 = `pcv1${rand(28)}`;
const VALUE_2 = `pcv2${rand(36)}`;
const MARKER = "[camelrun_masked]";

const apiTexts: string[] = [];
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
const check = (name: string, ok: boolean, detail?: string) => {
  results.push({ name, ok, ...(detail ? { detail } : {}) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};
/** Never shows a value: a detail string is cut and both values replaced before it is printed. */
const safe = (text: string) => text.replaceAll(VALUE_1, "<value1>").replaceAll(VALUE_2, "<value2>").slice(0, 300);

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  apiTexts.push(text);
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {}
  return { status: res.status, json, text };
}

/** The sandbox script. `$1`/`$2` are the halves of the current value; nothing joins them outside grep's stdin. */
function sandboxScript(half1: string, half2: string, n: number): string {
  return String.raw`
set +e
H1='${half1}'; H2='${half2}'
found() { grep -F -c -f <(printf '%s%s\n' "$H1" "$H2") 2>/dev/null || true; }
echo "BOOT_ID=$(cat /proc/sys/kernel/random/boot_id)"
echo "VAR=$${ENV}"
echo "ENV_HITS=$(env | found)"
echo "ENVIRON_HITS=$(cat /proc/[0-9]*/environ 2>/dev/null | tr '\0' '\n' | found)"
echo "CMDLINE_HITS=$(cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\0' ' ' | found)"
echo "PS_HITS=$(ps auxe 2>/dev/null | found)"
echo "FILE_HITS=$(grep -rlF -f <(printf '%s%s\n' "$H1" "$H2") /workspace /tmp "$HOME" 2>/dev/null | wc -l)"
echo "ALLOWED_BEGIN"; curl -sS -D /dev/stdout -H "X-Verify: $${ENV}" https://httpbin.org/headers; echo; echo "ALLOWED_END"
echo "OTHER_BEGIN"; curl -sS -D /dev/stdout -H "X-Verify: $${ENV}" https://postman-echo.com/headers; echo; echo "OTHER_END"
echo "BODY_BEGIN"; curl -sS -X POST --data-raw "v=$${ENV}" https://httpbin.org/anything; echo; echo "BODY_END"
for i in $(seq 1 ${n}); do curl -sS -o /dev/null -w 'T_SUB %{time_total}\n' -H "X-Verify: $${ENV}" https://httpbin.org/get; done
for i in $(seq 1 ${n}); do curl -sS -o /dev/null -w 'T_PLAIN %{time_total}\n' -H "X-Verify: none" https://httpbin.org/get; done
true
`;
}

async function sandboxRun(half1: string, half2: string): Promise<string> {
  const started = await api("POST", `/v2/agents/${AGENT}/runs`, {
    prompt: "Reply with the single word OK.",
    whileRunning: "queue",
    wait: false,
    verify: { command: sandboxScript(half1, half2, requests), timeoutSeconds: 900 },
  });
  if (started.status >= 300) throw new Error(`run start ${started.status}: ${safe(started.text)}`);
  const runId = String(started.json.id ?? started.json.runId ?? "");
  const until = Date.now() + 20 * 60_000;
  for (;;) {
    const r = await api("GET", `/v2/agents/${AGENT}/runs/${runId}`);
    const status = String(r.json.status ?? "");
    const verification = r.json.verification as { status?: string; stdout?: string; stderr?: string } | undefined;
    if (["completed", "failed", "cancelled", "stopped"].includes(status) && verification && verification.status !== "running") {
      if (!verification.stdout) throw new Error(`no verify output (run ${status}, verify ${verification.status}): ${safe(verification.stderr ?? r.text)}`);
      return verification.stdout;
    }
    if (Date.now() > until) throw new Error(`run ${runId} did not finish`);
    await new Promise((res) => setTimeout(res, 3000));
  }
}

const between = (out: string, tag: string) => out.split(`${tag}_BEGIN`)[1]?.split(`${tag}_END`)[0] ?? "";
const line = (out: string, name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(out)?.[1]?.trim() ?? "";
const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]!;
  return { median: q(0.5) * 1000, p90: q(0.9) * 1000 };
};

function inspect(out: string, label: string, value: string): { bootId: string; bodyLength: number } {
  const placeholder = line(out, "VAR");
  check(`${label}: the variable holds a placeholder`, /^camelrun_ph_[A-Za-z0-9_-]{43}$/.test(placeholder));
  for (const name of ["ENV_HITS", "ENVIRON_HITS", "CMDLINE_HITS", "PS_HITS", "FILE_HITS"]) {
    check(`${label}: value absent (${name.replace("_HITS", "").toLowerCase()})`, line(out, name) === "0", `${name}=${line(out, name)}`);
  }
  const allowed = between(out, "ALLOWED");
  check(`${label}: httpbin.org echo is masked`, allowed.includes(MARKER));
  check(`${label}: httpbin.org response has X-Camelrun-Egress-Masked: 1`, /^x-camelrun-egress-masked:\s*1\s*$/im.test(allowed));
  check(`${label}: httpbin.org echo has no placeholder`, !allowed.includes("camelrun_ph_"));
  const other = between(out, "OTHER");
  check(`${label}: postman-echo.com gets the placeholder as it is`, placeholder !== "" && other.includes(placeholder));
  check(`${label}: postman-echo.com response is not masked`, !other.includes(MARKER) && !/x-camelrun-egress-masked/i.test(other));
  check(`${label}: no value in the sandbox's output`, !out.includes(VALUE_1) && !out.includes(VALUE_2));
  const body = between(out, "BODY");
  const length = Number(/"Content-Length":\s*"(\d+)"/.exec(body)?.[1] ?? NaN);
  check(`${label}: the body went upstream with the value (length ${length})`, length === 2 + value.length, `expected ${2 + value.length}`);
  const sub = [...out.matchAll(/^T_SUB ([\d.]+)$/gm)].map((m) => Number(m[1]));
  const plain = [...out.matchAll(/^T_PLAIN ([\d.]+)$/gm)].map((m) => Number(m[1]));
  if (sub.length && plain.length) {
    const a = stats(sub);
    const b = stats(plain);
    console.log(`     ${label} latency over ${sub.length} requests: with substitution median ${a.median.toFixed(0)} ms p90 ${a.p90.toFixed(0)} ms; without median ${b.median.toFixed(0)} ms p90 ${b.p90.toFixed(0)} ms`);
  }
  return { bootId: line(out, "BOOT_ID"), bodyLength: length };
}

let createdCredential = false;
let createdAgent = false;
try {
  console.log(`camelRun ${baseUrl}: credential ${CRED}, agent ${AGENT}, model ${model}`);
  const cred = await api("PUT", `/v2/credentials/${CRED}`, { value: VALUE_1, envName: ENV, allowedHosts: ["httpbin.org"], inject: ["header", "body"], description: "verify-proxied-credentials" });
  check("credential created", cred.status === 201, `${cred.status} ${safe(cred.text)}`);
  if (cred.status !== 201) throw new Error("cannot continue");
  createdCredential = true;
  const agent = await api("PUT", `/v2/agents/${AGENT}`, {
    model,
    builtins: ["bash"],
    instructions: "Reply with the single word OK.",
    network: { allowedHosts: ["httpbin.org", "postman-echo.com"] },
    credentials: [{ credential: CRED }],
  });
  check("agent created with the credential attached", agent.status === 201 || agent.status === 200, `${agent.status} ${safe(agent.text)}`);
  if (agent.status >= 300) throw new Error("cannot continue");
  createdAgent = true;

  const h = Math.floor(VALUE_1.length / 2);
  const first = inspect(await sandboxRun(VALUE_1.slice(0, h), VALUE_1.slice(h)), "before rotation", VALUE_1);

  const rotated = await api("PUT", `/v2/credentials/${CRED}`, { value: VALUE_2 });
  check("credential rotated", rotated.status === 200, `${rotated.status}`);
  const h2 = Math.floor(VALUE_2.length / 2);
  const second = inspect(await sandboxRun(VALUE_2.slice(0, h2), VALUE_2.slice(h2)), "after rotation", VALUE_2);
  check("the rotation reached the same VM", first.bootId !== "" && first.bootId === second.bootId, `boot ids ${first.bootId.slice(0, 8)} / ${second.bootId.slice(0, 8)}`);

  // Every read that could hold a value or a placeholder.
  await api("GET", `/v2/credentials/${CRED}`);
  await api("GET", `/v2/credentials`);
  await api("GET", `/v2/credentials/${CRED}/audit`);
  const agentRead = await api("GET", `/v2/agents/${AGENT}`);
  check("agent read shows the attachment, no placeholder", agentRead.text.includes(CRED) && !agentRead.text.includes("camelrun_ph_"));
  await api("GET", `/v2/agents/${AGENT}/runs`);
  await api("GET", `/v2/agents/${AGENT}/events`);
} catch (err) {
  check("verification ran to the end", false, safe(err instanceof Error ? err.message : String(err)));
} finally {
  const leaked = apiTexts.filter((t) => t.includes(VALUE_1) || t.includes(VALUE_2)).length;
  check(`no value in ${apiTexts.length} API responses`, leaked === 0, leaked ? `${leaked} responses held a value` : undefined);
  if (createdAgent) {
    const del = await api("DELETE", `/v2/agents/${AGENT}`);
    console.log(`cleanup: agent ${AGENT} delete ${del.status}`);
  }
  if (createdCredential) {
    const del = await api("DELETE", `/v2/credentials/${CRED}`);
    console.log(`cleanup: credential ${CRED} delete ${del.status}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}
