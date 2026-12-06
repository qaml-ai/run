// Runner-side grading, no LLM: the agent's JSON reply against the npm registry's own manifest for that exact version.
// A run is a SUCCESS only when the reply is one valid JSON object AND fileCount, unpackedSize and hasInstallScripts all
// match the registry. riskScore and oneLine are shown, never graded.

export const BUCKETS = [
  "success",
  "429",
  "5xx",
  "container_start_timeout",
  "bad_json",
  "wrong_answer",
  "model_error",
  "spend_limit",
  "other",
];

/** Buckets that point at platform pressure: the safety monitor stops launching when these pile up. */
export const INFRA_BUCKETS = new Set(["429", "5xx", "container_start_timeout"]);

export const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];

/** The task prompt from the design doc (deepseek-swarm-demo-design.md §2), kept short on purpose. */
export function taskPrompt(name, version) {
  return (
    `Audit npm package \`${name}@${version}\`. In your sandbox use bash only. Run \`npm view\`, \`npm pack\`, list the ` +
    "tarball, read package.json lifecycle scripts, grep the files for network, eval/Function, child_process, and " +
    "obfuscation. Reply with ONE JSON object: {name, version, fileCount, unpackedSize, hasInstallScripts, " +
    "usesChildProcess, usesEval, networkCalls, riskScore 0-10, oneLine}."
  );
}

/**
 * The agent's reply as one JSON object, or null. Accepts a bare object, one fenced ```json block, or text with one
 * object in it (the first balanced {...} that parses).
 */
export function parseReply(text) {
  if (text && typeof text === "object" && !Array.isArray(text)) return text;
  if (typeof text !== "string" || !text.trim()) return null;
  const tryParse = (s) => {
    try {
      const v = JSON.parse(s);
      return v && typeof v === "object" && !Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(text.trim());
  if (direct) return direct;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) {
    const v = tryParse(fence[1].trim());
    if (v) return v;
  }
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        const v = tryParse(text.slice(start, i + 1));
        if (v) return v;
        break;
      }
    }
  }
  return null;
}

/** Ground truth from a registry manifest (`GET registry.npmjs.org/<name>/<version>`). */
export function truthFromManifest(manifest) {
  const dist = manifest?.dist ?? {};
  const scripts = manifest?.scripts ?? {};
  return {
    fileCount: Number.isFinite(dist.fileCount) ? dist.fileCount : null,
    unpackedSize: Number.isFinite(dist.unpackedSize) ? dist.unpackedSize : null,
    hasInstallScripts: INSTALL_SCRIPTS.some((s) => typeof scripts[s] === "string" && scripts[s].trim() !== ""),
  };
}

const toNumber = (v) => {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^\s*\d+\s*$/.test(v)) return Number(v);
  return NaN;
};
const toBool = (v) => {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
};

/** Compare a parsed reply with the truth: { ok, mismatches: [{ field, got, want }] }. */
export function compareWithTruth(reply, truth) {
  const mismatches = [];
  const fc = toNumber(reply.fileCount);
  if (truth.fileCount === null || fc !== truth.fileCount) mismatches.push({ field: "fileCount", got: reply.fileCount ?? null, want: truth.fileCount });
  const us = toNumber(reply.unpackedSize);
  if (truth.unpackedSize === null || us !== truth.unpackedSize) mismatches.push({ field: "unpackedSize", got: reply.unpackedSize ?? null, want: truth.unpackedSize });
  const hi = toBool(reply.hasInstallScripts);
  if (hi !== truth.hasInstallScripts) mismatches.push({ field: "hasInstallScripts", got: reply.hasInstallScripts ?? null, want: truth.hasInstallScripts });
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * The bucket of a run that ended (or never started). `launchError` is an HttpError from PUT/POST after retries; `run`
 * is the final RunRecord. Checked in order: launch failure, the run's own error code, then the answer.
 */
export function bucketFor({ launchError, run, reply, comparison }) {
  if (launchError) {
    if (launchError.status === 429) return "429";
    if (launchError.status >= 500 || launchError.status === 0) return "5xx";
    if (launchError.code === "insufficient_credits" || /spend_limit/.test(launchError.code ?? "")) return "spend_limit";
    return "other";
  }
  const code = run?.error?.code ?? "";
  if (run && run.status !== "completed") {
    if (/^container_(start|port)_timeout$|^container_start_failed$|^vm_boot/.test(code)) return "container_start_timeout";
    if (/spend_limit/.test(code)) return "spend_limit";
    // A provider's own rate limit (providerError "rate_limited") is the model host's, not camelRun's: model_error.
    if (code === "model_error" || run.error?.providerError) return "model_error";
    if (code === "concurrency_limit_exceeded") return "429";
    return "other";
  }
  if (!reply) return "bad_json";
  if (!comparison?.ok) return "wrong_answer";
  return "success";
}

/** A registry reader with a cache; `fetchJson(url)` is injectable so tests never touch the network. */
export function createRegistry({ base = "https://registry.npmjs.org", fetchJson }) {
  const root = base.replace(/\/+$/, "");
  const cache = new Map();
  return {
    truth(name, version) {
      const key = `${name}@${version}`;
      if (!cache.has(key)) {
        const url = `${root}/${name.startsWith("@") ? name.replace("/", "%2f") : name}/${encodeURIComponent(version)}`;
        cache.set(
          key,
          fetchJson(url).then(truthFromManifest, (err) => {
            cache.delete(key);
            throw err;
          }),
        );
      }
      return cache.get(key);
    },
  };
}
