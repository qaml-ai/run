// Live check of native proxied credentials on a deployed camelRun v2 (the pilot, or production on purpose):
//
//   node --experimental-strip-types scripts/verify-proxied-credentials.ts --api-key-file ~/.camelrun-key \
//     --base-url https://<deployment> [--model azure/gpt-6-luna] [--requests 20]
//
// `--base-url` is required (there is no default deployment). The API key is read from the file and never printed:
// every line this script prints has the key and both canary values (and any 16-character slice of them) replaced.
// Under that tenant it:
//  1. creates a credential with a random canary value, allowed for httpbin.org only (inject header and body), and an
//     agent with limited networking (httpbin.org, postman-echo.com) and a $0.25 spend limit that attaches it;
//  2. runs a bash command in the agent's sandbox (the run's `verify` step, so the model's answer does not matter). The
//     command never holds the canary: it gets the canary's SHA-256, its 4-character prefix and its length, and hashes
//     every candidate it finds (a run of that length starting with the prefix) to compare:
//     - the canary is absent from `env`, every /proc/*/environ and cmdline, `ps auxe`, and every file under
//       /workspace, /tmp and $HOME;
//     - https://httpbin.org/headers with the placeholder in a header: responses are not masked (as in Claude Managed
//       Agents), so httpbin echoes the real value. The sandbox keeps the response in a shell variable and prints only
//       the SHA-256 of the echoed header (and whether a placeholder or a masking marker came back); this script
//       compares it with the value's SHA-256 and reports pass/fail, so the value is never printed or stored;
//     - https://postman-echo.com/headers (reachable, but not one of the credential's hosts): the literal placeholder
//       comes back;
//     - a POST to httpbin.org/anything with the placeholder in the body: the body's length and the SHA-256 of the
//       echoed form value, compared the same way;
//     - per-request latency of `--requests` requests with and without a placeholder (median, p90);
//  3. rotates the credential to a value of another length and checks the same VM (same boot id) sends the new value;
//  4. reads back everything a value could leak into (credential reads, audit, agent, runs, events, history), checks
//     each read answered 200, and scans every API response for either value or any 16-character slice of one;
//  5. deletes the agent and the credential, also on a failure, a timeout, or Ctrl-C / SIGTERM.
// Exit 0 when every check passed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  if (i !== -1) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : fallback;
};
const usage = "usage: verify-proxied-credentials.ts --api-key-file PATH --base-url https://HOST [--model MODEL] [--requests 1-100]";
const keyFile = flag("api-key-file");
const rawBase = flag("base-url");
if (!keyFile || !rawBase) {
  console.error(usage);
  process.exit(2);
}
let baseUrl: string;
try {
  const u = new URL(rawBase);
  if (u.protocol !== "https:" && u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new Error("not https");
  baseUrl = u.origin;
} catch {
  console.error(`--base-url must be an https URL\n${usage}`);
  process.exit(2);
}
const requestsRaw = flag("requests", "20")!;
const requests = Number(requestsRaw);
if (!/^\d+$/.test(requestsRaw) || !Number.isInteger(requests) || requests < 1 || requests > 100) {
  console.error(`--requests must be an integer from 1 to 100\n${usage}`);
  process.exit(2);
}
const apiKey = readFileSync(keyFile.replace(/^~(?=\/)/, process.env.HOME ?? "~"), "utf8").trim();
if (!apiKey) {
  console.error(`${keyFile} is empty`);
  process.exit(2);
}
// A non-Claude model by default; the run's text is not checked (the verify step runs the command).
const model = flag("model", "azure/gpt-6-luna")!;

const rand = (n: number) => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => alphabet[b % alphabet.length]).join("");
};
const runTag = rand(8);
const CRED = `pc-verify-${runTag}`;
const AGENT = `pc-verify-${runTag}`;
const ENV = "PC_VERIFY_TOKEN";
// Different lengths: httpbin's reported body length shows which value went upstream. The 4-character prefixes are
// what the sandbox looks for; the rest is random.
const VALUE_1 = `pcv1${rand(28)}`;
const VALUE_2 = `pcv2${rand(36)}`;
const SLICE = 16;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** Every `SLICE`-character slice of `v`: what a partial leak would show. */
const slices = (v: string) => Array.from({ length: v.length - SLICE + 1 }, (_, i) => v.slice(i, i + SLICE));
const holdsValue = (text: string) => [VALUE_1, VALUE_2].some((v) => text.includes(v) || slices(v).some((s) => text.includes(s)));

const apiTexts: string[] = [];
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
/** Never shows the key or a value: the key, both values and every slice of them are replaced, then cut. */
const safe = (text: string) => {
  let out = text.replaceAll(apiKey, "<apiKey>");
  for (const [v, label] of [[VALUE_1, "<value1>"], [VALUE_2, "<value2>"]] as const) {
    out = out.replaceAll(v, label);
    for (const s of slices(v)) out = out.replaceAll(s, `${label}-slice`);
  }
  return out.replace(/Bearer\s+\S+/gi, "Bearer <redacted>").slice(0, 300);
};
const check = (name: string, ok: boolean, detail?: string) => {
  results.push({ name, ok, ...(detail ? { detail: safe(detail) } : {}) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${safe(detail)})` : ""}`);
};

// Ctrl-C / SIGTERM: stop polling and fall through to the cleanup (a second signal exits at once).
const abort = new AbortController();
let signals = 0;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    signals++;
    if (signals > 1) process.exit(130);
    console.log(`${sig}: stopping, cleaning up`);
    abort.abort(new Error(`interrupted by ${sig}`));
  });
}
const sleep = (ms: number) => new Promise<void>((resolve, reject) => {
  if (abort.signal.aborted) return reject(abort.signal.reason);
  const t = setTimeout(resolve, ms);
  abort.signal.addEventListener("abort", () => (clearTimeout(t), reject(abort.signal.reason)), { once: true });
});

async function api(method: string, path: string, body?: unknown, opts: { cleanup?: boolean } = {}): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    // The cleanup runs after an interrupt too.
    ...(opts.cleanup ? {} : { signal: abort.signal }),
  });
  const text = await res.text();
  apiTexts.push(text);
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {}
  return { status: res.status, json, text };
}

/**
 * The sandbox script for one value: its SHA-256, prefix and length only. A candidate is every run of the value's
 * length that starts with the prefix (at each place the prefix occurs); each is hashed with bash's builtin `printf`
 * into `sha256sum`, so no candidate goes on a command line.
 */
function sandboxScript(value: string, n: number): string {
  const hash = sha256(value);
  const prefix = value.slice(0, 4);
  const script = String.raw`
set +e
HASH='${hash}'; PFX='${prefix}'; LEN=${value.length}
cands() { tr '\0' '\n' | awk -v p="$PFX" -v n="$LEN" '{ s = $0; while ((i = index(s, p)) > 0) { c = substr(s, i, n); if (length(c) == n) print c; s = substr(s, i + 1) } }' | sort -u; }
hits() { local c k=0; while IFS= read -r c; do [ "$(printf '%s' "$c" | sha256sum | cut -d' ' -f1)" = "$HASH" ] && k=$((k+1)); done; echo "$k"; }
found() { cands | hits; }
echo "BOOT_ID=$(cat /proc/sys/kernel/random/boot_id)"
echo "VAR=$${ENV}"
echo "ENV_HITS=$(env | found)"
echo "ENVIRON_HITS=$(cat /proc/[0-9]*/environ 2>/dev/null | found)"
echo "CMDLINE_HITS=$(cat /proc/[0-9]*/cmdline 2>/dev/null | found)"
echo "PS_HITS=$(ps auxe 2>/dev/null | found)"
echo "FILE_HITS=$(grep -rlaF "$PFX" /workspace /tmp "$HOME" 2>/dev/null | while IFS= read -r f; do cat "$f" 2>/dev/null; echo; done | found)"
command -v sha256sum >/dev/null && echo "HASHER=ok"
# An echo from an allowed host holds the real value (responses are not masked): kept in a shell variable (never
# exported, never in a file or on a command line) and printed only as counts and the echoed field's SHA-256.
jval() { grep -i "\"$1\":" | head -n1 | sed -n 's/^[[:space:]]*"[^"]*": *"\([^"]*\)".*/\1/p'; }
shaof() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
R=$(curl -sS -D - -H "X-Verify: $${ENV}" https://httpbin.org/headers)
echo "ALLOWED_STATUS=$(printf '%s' "$R" | head -n1 | tr -d '\r')"
echo "ALLOWED_MASKED_HEADER=$(printf '%s' "$R" | grep -ci '^x-camelrun-egress-masked')"
echo "ALLOWED_MARKER=$(printf '%s' "$R" | grep -c 'camelrun_masked')"
echo "ALLOWED_PH=$(printf '%s' "$R" | grep -c 'camelrun_ph_')"
echo "ALLOWED_ECHO_SHA=$(shaof "$(printf '%s' "$R" | jval X-Verify)")"
R=$(curl -sS -X POST --data-raw "v=$${ENV}" https://httpbin.org/anything)
echo "BODY_LENGTH=$(printf '%s' "$R" | jval Content-Length | grep -oE '^[0-9]+$' | head -n1)"
echo "BODY_ECHO_SHA=$(shaof "$(printf '%s' "$R" | jval v)")"
R=
# Never "curl -D /dev/stdout": when the step's stdout is a regular file, curl reopens that path and truncates it,
# erasing everything printed before (OTHER_BEGIN included) and failing with "(23) Failed writing received data".
# Capture into a shell variable ("-D -" is curl's own stdout) and print it between the markers.
O=$(curl -sS -D - -H "X-Verify: $${ENV}" https://postman-echo.com/headers 2>&1)
echo "OTHER_BEGIN"; printf '%s\n' "$O"; echo "OTHER_END"
O=
for i in $(seq 1 ${n}); do curl -sS -o /dev/null -w 'T_SUB %{time_total}\n' -H "X-Verify: $${ENV}" https://httpbin.org/get; done
for i in $(seq 1 ${n}); do curl -sS -o /dev/null -w 'T_PLAIN %{time_total}\n' -H "X-Verify: none" https://httpbin.org/get; done
true
`;
  // The command is stored with the run and is the sandbox's command line: never a value, nor any slice of one.
  if (holdsValue(script)) throw new Error("internal: the verify command would hold a value");
  return script;
}

const TERMINAL = ["completed", "failed", "cancelled", "canceled", "stopped", "error", "expired"];

async function sandboxRun(value: string): Promise<string> {
  const started = await api("POST", `/v2/agents/${AGENT}/runs`, {
    prompt: "Reply with the single word OK.",
    whileRunning: "queue",
    wait: false,
    verify: { command: sandboxScript(value, requests), timeoutSeconds: 900 },
  });
  if (started.status >= 300) throw new Error(`run start ${started.status}: ${started.text}`);
  const runId = String(started.json.id ?? started.json.runId ?? "");
  if (!runId) throw new Error(`run start answered no run id: ${started.text}`);
  const until = Date.now() + 20 * 60_000;
  for (;;) {
    const r = await api("GET", `/v2/agents/${AGENT}/runs/${runId}`);
    if (r.status !== 200) throw new Error(`run read ${r.status}: ${r.text}`);
    const status = String(r.json.status ?? "");
    const verification = r.json.verification as { status?: string; stdout?: string; stderr?: string } | undefined;
    if (TERMINAL.includes(status)) {
      // A run that ended before its verify step started has no verification: fail now, not after 20 minutes.
      if (!verification) throw new Error(`run ${status} without a verify step (${String((r.json.error as { code?: string } | undefined)?.code ?? "no error code")})`);
      if (verification.status !== "running") {
        if (!verification.stdout) throw new Error(`no verify output (run ${status}, verify ${verification.status}): ${verification.stderr ?? r.text}`);
        return verification.stdout;
      }
    }
    if (Date.now() > until) throw new Error(`run ${runId} did not finish in 20 minutes`);
    await sleep(3000);
  }
}

/** The text between `<tag>_BEGIN` and `<tag>_END`, or null when either marker is missing (reported as such). */
const between = (out: string, tag: string): string | null => {
  const start = out.indexOf(`${tag}_BEGIN`);
  const end = start < 0 ? -1 : out.indexOf(`${tag}_END`, start);
  return start < 0 || end < 0 ? null : out.slice(start + `${tag}_BEGIN`.length, end);
};
const PLACEHOLDER = /camelrun_ph_[A-Za-z0-9_-]{43}/;
const VERIFY_OUTPUT_KEYS = new Set(["command", "stdout", "stderr"]);
/**
 * A copy of parsed JSON without this script's own verify step text: `command`/`stdout`/`stderr` under any
 * `verification` object (run reads; agent reads embed `lastRun.verification`) and in `run_verification` events
 * (top level or under `data`). That text is ours, not a leak: the command holds the literal `camelrun_ph_` (in its
 * `grep -c`) and the sandbox's stdout prints the placeholder on purpose (`VAR=`, the postman-echo echo), since the
 * sandbox is meant to hold the placeholder. Real values are still scanned for in every whole response (apiTexts).
 */
function withoutVerifyOutput(v: unknown, strip = false): unknown {
  if (Array.isArray(v)) return v.map((x) => withoutVerifyOutput(x));
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  const isVerifyEvent = o.type === "run_verification";
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(o)) {
    if ((strip || isVerifyEvent) && VERIFY_OUTPUT_KEYS.has(k)) continue;
    out[k] = withoutVerifyOutput(x, k === "verification" || (isVerifyEvent && k === "data"));
  }
  return out;
}
/** Whether an API response holds a full placeholder outside this script's own verify step text. */
function holdsPlaceholder(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return PLACEHOLDER.test(text); // not JSON: scan it whole
  }
  return PLACEHOLDER.test(JSON.stringify(withoutVerifyOutput(parsed)));
}
const line = (out: string, name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(out)?.[1]?.trim() ?? "";
const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]!;
  return { median: q(0.5) * 1000, p90: q(0.9) * 1000 };
};

function inspect(out: string, label: string, value: string): { bootId: string; bodyLength: number } {
  const placeholder = line(out, "VAR");
  check(`${label}: the variable holds a placeholder`, /^camelrun_ph_[A-Za-z0-9_-]{43}$/.test(placeholder));
  check(`${label}: the sandbox can hash (sha256sum)`, line(out, "HASHER") === "ok");
  for (const name of ["ENV_HITS", "ENVIRON_HITS", "CMDLINE_HITS", "PS_HITS", "FILE_HITS"]) {
    check(`${label}: value absent (${name.replace("_HITS", "").toLowerCase()})`, line(out, name) === "0", `${name}=${line(out, name)}`);
  }
  // Pass/fail only: the hashes are compared here and never printed.
  const want = sha256(value);
  check(`${label}: httpbin.org answered 200`, /^HTTP\/\S+ 200\b/.test(line(out, "ALLOWED_STATUS")), line(out, "ALLOWED_STATUS"));
  check(`${label}: httpbin.org received the real value (echo SHA-256 matches)`, line(out, "ALLOWED_ECHO_SHA") === want);
  check(`${label}: httpbin.org echo has no placeholder`, line(out, "ALLOWED_PH") === "0", `ALLOWED_PH=${line(out, "ALLOWED_PH")}`);
  check(`${label}: httpbin.org response is not masked`, line(out, "ALLOWED_MARKER") === "0" && line(out, "ALLOWED_MASKED_HEADER") === "0");
  const other = between(out, "OTHER");
  const markers = other === null ? "OTHER_BEGIN/OTHER_END marker missing from the verify output" : undefined;
  check(`${label}: postman-echo.com gets the literal placeholder back`, other !== null && placeholder !== "" && other.includes(placeholder), markers);
  check(`${label}: postman-echo.com never got the value`, other !== null && !holdsValue(other), markers);
  check(`${label}: no value in the sandbox's output`, !holdsValue(out));
  const length = Number(line(out, "BODY_LENGTH") || NaN);
  check(`${label}: the body went upstream with the value (length ${length})`, length === 2 + value.length, `expected ${2 + value.length}`);
  check(`${label}: httpbin.org received the real value in the body (echo SHA-256 matches)`, line(out, "BODY_ECHO_SHA") === want);
  const sub = [...out.matchAll(/^T_SUB ([\d.]+)$/gm)].map((m) => Number(m[1]));
  const plain = [...out.matchAll(/^T_PLAIN ([\d.]+)$/gm)].map((m) => Number(m[1]));
  if (sub.length && plain.length) {
    const a = stats(sub);
    const b = stats(plain);
    console.log(`     ${label} latency over ${sub.length} requests: with substitution median ${a.median.toFixed(0)} ms p90 ${a.p90.toFixed(0)} ms; without median ${b.median.toFixed(0)} ms p90 ${b.p90.toFixed(0)} ms`);
  }
  return { bootId: line(out, "BOOT_ID"), bodyLength: length };
}

// Set before each create request is sent: a create that timed out may still have happened, so cleanup tries anyway.
let credentialAttempted = false;
let agentAttempted = false;
try {
  console.log(`camelRun ${baseUrl}: credential ${CRED}, agent ${AGENT}, model ${model}`);
  credentialAttempted = true;
  const cred = await api("PUT", `/v2/credentials/${CRED}`, { value: VALUE_1, envName: ENV, allowedHosts: ["httpbin.org"], inject: ["header", "body"], description: "verify-proxied-credentials" });
  check("credential created", cred.status === 201, `${cred.status} ${cred.text}`);
  if (cred.status !== 201) throw new Error("cannot continue");
  agentAttempted = true;
  const agent = await api("PUT", `/v2/agents/${AGENT}`, {
    model,
    builtins: ["bash"],
    instructions: "Reply with the single word OK.",
    network: { allowedHosts: ["httpbin.org", "postman-echo.com"] },
    spendLimitUsd: 0.25,
    credentials: [{ credential: CRED }],
  });
  check("agent created with the credential attached", agent.status === 201 || agent.status === 200, `${agent.status} ${agent.text}`);
  if (agent.status >= 300) throw new Error("cannot continue");

  const first = inspect(await sandboxRun(VALUE_1), "before rotation", VALUE_1);

  const rotated = await api("PUT", `/v2/credentials/${CRED}`, { value: VALUE_2 });
  check("credential rotated", rotated.status === 200, `${rotated.status}`);
  const second = inspect(await sandboxRun(VALUE_2), "after rotation", VALUE_2);
  check("the rotation reached the same VM", first.bootId !== "" && first.bootId === second.bootId, `boot ids ${first.bootId.slice(0, 8)} / ${second.bootId.slice(0, 8)}`);

  // Every read that could hold a value or a placeholder; each must answer.
  for (const path of [`/v2/credentials/${CRED}`, `/v2/credentials`, `/v2/credentials/${CRED}/audit`, `/v2/agents/${AGENT}/runs`, `/v2/agents/${AGENT}/events`, `/v2/agents/${AGENT}/history`]) {
    const r = await api("GET", path);
    check(`GET ${path.replace(runTag, "*")} answered 200`, r.status === 200, `${r.status}`);
    check(`GET ${path.replace(runTag, "*")} holds no placeholder`, !holdsPlaceholder(r.text));
  }
  const agentRead = await api("GET", `/v2/agents/${AGENT}`);
  check("agent read answered 200", agentRead.status === 200, `${agentRead.status}`);
  check("agent read shows the attachment, no placeholder", agentRead.text.includes(CRED) && !holdsPlaceholder(agentRead.text));
} catch (err) {
  check("verification ran to the end", false, err instanceof Error ? err.message : String(err));
} finally {
  const leaked = apiTexts.filter(holdsValue).length;
  check(`no value (nor a ${SLICE}-character slice of one) in ${apiTexts.length} API responses`, leaked === 0, leaked ? `${leaked} responses held one` : undefined);
  // Best effort: a 404 means it was never created (or is already gone).
  if (agentAttempted) {
    const del = await api("DELETE", `/v2/agents/${AGENT}`, undefined, { cleanup: true }).catch((e: unknown) => ({ status: `error ${safe(String(e))}` }));
    console.log(`cleanup: agent ${AGENT} delete ${del.status}`);
  }
  if (credentialAttempted) {
    const del = await api("DELETE", `/v2/credentials/${CRED}`, undefined, { cleanup: true }).catch((e: unknown) => ({ status: `error ${safe(String(e))}` }));
    console.log(`cleanup: credential ${CRED} delete ${del.status}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}
