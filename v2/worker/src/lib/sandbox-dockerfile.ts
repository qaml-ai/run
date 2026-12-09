/**
 * Dockerfile to sandbox environment: reads a Dockerfile and says what camelRun's sandbox environment
 * (`AgentConfig.sandbox`, lib/sandbox-env.ts) can take of it, and what it cannot.
 *
 * It is a translator, not a builder. The sandbox is one image (Debian trixie, uid 1000, no root at run time), so the
 * `FROM` line is recorded and judged, never pulled. What maps:
 *
 * - `apt-get install` of plain package names -> `packages.system` (root, at build time, from the signed archive).
 * - `pip install` / `pip3 install` / `python -m pip install` of plain requirements -> `packages.pip`;
 *   `npm install -g` -> `packages.npm`.
 * - `ENV`, `ARG` defaults -> `env`; `WORKDIR` -> the working directory of the steps after it.
 * - every other `RUN` -> a `setup` step (the build runs it as the sandbox user, so steps that write system
 *   directories fail there; the build log says which).
 * - `COPY`/`ADD` from the build context -> `copies` (the caller reads the files; `sandbox.files` are a scratch
 *   area that is not kept, so a caller that wants them in the workspace writes them to the repository).
 *
 * What does not map is listed in `unsupported` with its line number and a reason, never dropped silently: a
 * second `FROM` stage, `COPY --from`, `ADD <url>`, `USER` other than root, `RUN --mount`, `ONBUILD`. `EXPOSE`,
 * `ENTRYPOINT`, `CMD`, `HEALTHCHECK`, `VOLUME`, `LABEL`, `STOPSIGNAL` and `SHELL` are recorded and have no effect:
 * the sandbox starts no service from an image.
 *
 * No imports: the module also runs under `node --experimental-strip-types` (`v2/scripts/dockerfile-to-sandbox.ts`).
 */

export interface DockerfileInstruction {
  line: number;
  op: string;
  /** The text after the instruction, continuation lines joined; a heredoc body is kept inside it. */
  args: string;
}

export interface DockerfileCopy {
  line: number;
  op: "COPY" | "ADD";
  /** Context-relative sources. */
  srcs: string[];
  /** As written (absolute, or relative to `workdir`). */
  dest: string;
  /** `dest` resolved against the WORKDIR in effect. */
  destAbs: string;
  workdir: string;
}

export interface DockerfileSetupStep {
  line: number;
  command: string;
  /** The WORKDIR in effect when the step runs. */
  cwd: string;
  /** The ENV in effect when the step runs (a later `ENV PATH` does not apply to an earlier step). */
  env: Record<string, string>;
}

export interface DockerfileUnsupported {
  line: number;
  instruction: string;
  reason: string;
}

export interface DockerfileTranslation {
  base: { ref: string; image: string; tag: string; digest?: string; family: BaseFamily };
  stages: number;
  packages: { system: string[]; pip: string[]; npm: string[] };
  setup: DockerfileSetupStep[];
  env: Record<string, string>;
  copies: DockerfileCopy[];
  /** The WORKDIR at the end ("/" when none was set). */
  workdir: string;
  /** Absolute directories the Dockerfile makes or fills (WORKDIR, `mkdir`, COPY destinations), outside system trees. */
  dirs: string[];
  ignored: { line: number; instruction: string; args: string }[];
  unsupported: DockerfileUnsupported[];
}

export type BaseFamily = "debian" | "ubuntu" | "alpine" | "fedora" | "conda" | "cuda" | "gpu-ml" | "other";

/** Splits a Dockerfile into instructions: comments and blank lines dropped, `\` continuations and heredocs joined. */
export function parseDockerfile(text: string): DockerfileInstruction[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: DockerfileInstruction[] = [];
  let i = 0;
  while (i < lines.length) {
    const first = lines[i]!;
    const startLine = i + 1;
    if (/^\s*(#.*)?$/.test(first)) {
      i++;
      continue;
    }
    let buf = first;
    i++;
    while (/\\\s*$/.test(buf) && i < lines.length) {
      buf = buf.replace(/\\\s*$/, "");
      const next = lines[i]!;
      i++;
      if (/^\s*#/.test(next)) {
        buf += "\\\n";
        continue;
      }
      buf += next;
    }
    // BuildKit heredocs: `RUN python - <<'PY'` ... `PY`; the body is part of the instruction.
    const heredocs = [...buf.matchAll(/<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/g)].map((m) => m[2]!);
    for (const tag of heredocs) {
      while (i < lines.length) {
        const l = lines[i]!;
        buf += "\n" + l;
        i++;
        if (l.trim() === tag) break;
      }
    }
    const m = /^\s*([A-Za-z]+)\s*([\s\S]*)$/.exec(buf);
    if (m) out.push({ line: startLine, op: m[1]!.toUpperCase(), args: m[2]!.trim() });
  }
  return out;
}

function baseFamily(image: string, tag: string): BaseFamily {
  const name = image.toLowerCase();
  const t = tag.toLowerCase();
  if (/(^|\/)(nvidia\/cuda|pytorch\/pytorch)/.test(name) || /cuda/.test(t)) return /pytorch/.test(name) ? "gpu-ml" : "cuda";
  if (/vllm|sglang|tensorflow|jax/.test(name)) return "gpu-ml";
  if (/(^|\/)(fedora|centos|rockylinux|almalinux|amazonlinux)$/.test(name)) return "fedora";
  if (/alpine/.test(name) || /alpine/.test(t)) return "alpine";
  if (/(micromamba|miniforge|miniconda|mambaorg|anaconda|condaforge)/.test(name)) return "conda";
  if (/(^|\/)ubuntu$/.test(name) || /(focal|jammy|noble)/.test(t)) return "ubuntu";
  if (/(^|\/)debian$/.test(name) || /(bookworm|trixie|bullseye)/.test(t)) return "debian";
  if (/(^|\/)(python|node|golang|rust|ruby|openjdk|eclipse-temurin|php|bun)$/.test(name.replace(/^docker\.io\//, "")) || /oven\/bun/.test(name)) return "debian";
  return "other";
}

function splitRef(ref: string): { image: string; tag: string; digest?: string } {
  let r = ref;
  let digest: string | undefined;
  const at = r.indexOf("@");
  if (at >= 0) {
    digest = r.slice(at + 1);
    r = r.slice(0, at);
  }
  const colon = r.lastIndexOf(":");
  if (colon > r.lastIndexOf("/")) return { image: r.slice(0, colon), tag: r.slice(colon + 1), digest };
  return { image: r, tag: "latest", digest };
}

/** Splits shell text on `&&` outside quotes (the only separator the install forms use). */
export function splitAnd(command: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      cur += c;
      if (c === quote && command[i - 1] !== "\\") quote = "";
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "&" && command[i + 1] === "&") {
      parts.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.filter(Boolean);
}

function words(s: string): string[] | null {
  // Plain words only: any quote, expansion, redirection or operator means "not a plain install form".
  if (/[`$"'<>|;(){}*?\\&]/.test(s)) return null;
  return s.split(/\s+/).filter(Boolean);
}

const APT_DROP = [
  /^(apt-get|apt)\s+(-\S+\s+)*update(\s+-\S+)*$/,
  /^(apt-get|apt)\s+(-\S+\s+)*(clean|autoremove|autoclean)(\s+-\S+)*$/,
  /^rm\s+-[rf]+\s+\/var\/lib\/apt\/lists\/?\*?$/,
  /^rm\s+-[rf]+\s+\/var\/cache\/apt\/?\*?$/,
  /^rm\s+-[rf]+\s+\/var\/lib\/apt\/lists\/?\*?\s+\/var\/cache\/apt\/?\*?$/,
];

function aptInstall(seg: string): string[] | null {
  const w = words(seg);
  if (!w || (w[0] !== "apt-get" && w[0] !== "apt")) return null;
  const i = w.indexOf("install");
  if (i < 0) return null;
  const pkgs: string[] = [];
  for (const a of w.slice(i + 1)) {
    if (a.startsWith("-")) continue;
    pkgs.push(a);
  }
  // The sandbox accepts `name` or `name=version` only (lib/sandbox-env.ts validDebianPackage).
  if (!pkgs.length || pkgs.some((p) => !/^[a-z0-9][a-z0-9+.-]+(=[0-9][A-Za-z0-9.+~:-]*)?$/.test(p))) return null;
  return pkgs;
}

function pipInstall(seg: string): string[] | null {
  const w = words(seg.replace(/^python3?\s+-m\s+pip/, "pip"));
  if (!w || !/^pip3?$/.test(w[0]!) || w[1] !== "install") return null;
  const pkgs: string[] = [];
  for (const a of w.slice(2)) {
    if (a === "--no-cache-dir" || a === "--break-system-packages" || a === "-q" || a === "--quiet" || a === "--upgrade" || a === "-U") continue;
    if (a.startsWith("-")) return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,_-]+\])?((==|>=|<=|~=|!=|<|>)[A-Za-z0-9.*+!_-]+)*$/.test(a)) return null;
    pkgs.push(a);
  }
  return pkgs.length ? pkgs : null;
}

function npmInstall(seg: string): string[] | null {
  const w = words(seg);
  if (!w || w[0] !== "npm" || !(w[1] === "install" || w[1] === "i") || !(w.includes("-g") || w.includes("--global"))) return null;
  const pkgs = w.slice(2).filter((a) => !a.startsWith("-"));
  return pkgs.length && pkgs.every((p) => /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@[A-Za-z0-9.^~*<>=-]+)?$/.test(p)) ? pkgs : null;
}

const SYSTEM_TREE = /^\/(usr|bin|sbin|lib|lib64|etc|var|opt|proc|sys|dev|run|boot|srv|mnt|media|tmp|home)(\/|$)/;

function expand(value: string, env: Record<string, string>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, a, def, b) => env[a ?? b] ?? def ?? "");
}

function envPairs(args: string): [string, string][] {
  const out: [string, string][] = [];
  const re = /([A-Za-z_][A-Za-z0-9_]*)(?:=|\s+)("(?:[^"\\]|\\.)*"|'[^']*'|\S*)/g;
  const body = args.includes("=") ? args : args.replace(/^(\S+)\s+/, "$1=");
  for (const m of body.matchAll(re)) {
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out.push([m[1]!, v]);
  }
  return out;
}

function shellWords(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (const m of s.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

function resolveDir(base: string, p: string): string {
  const joined = p.startsWith("/") ? p : `${base.replace(/\/$/, "")}/${p}`;
  const parts: string[] = [];
  for (const seg of joined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

export function translateDockerfile(text: string): DockerfileTranslation {
  const ins = parseDockerfile(text);
  const out: DockerfileTranslation = {
    base: { ref: "", image: "", tag: "", family: "other" },
    stages: 0,
    packages: { system: [], pip: [], npm: [] },
    setup: [],
    env: {},
    copies: [],
    workdir: "/",
    dirs: [],
    ignored: [],
    unsupported: [],
  };
  const vars: Record<string, string> = {};
  // ARG defaults are environment variables of the RUN steps after them (Docker), but not of the image.
  const argVars: Record<string, string> = {};
  const addDir = (d: string) => {
    if (d !== "/" && !SYSTEM_TREE.test(d) && !out.dirs.includes(d)) out.dirs.push(d);
  };
  const addAll = (list: string[], into: string[]) => {
    for (const p of list) if (!into.includes(p)) into.push(p);
  };
  let skipStage = false;
  for (const { line, op, args } of ins) {
    if (op === "FROM") {
      out.stages++;
      if (out.stages > 1) {
        skipStage = true;
        out.unsupported.push({ line, instruction: "FROM", reason: "a second build stage: only the last stage's own steps are not modelled; the first stage is translated alone" });
        continue;
      }
      const ref = expand(args.split(/\s+/).filter((w) => !w.startsWith("--"))[0] ?? "", vars);
      const r = splitRef(ref);
      out.base = { ref, ...r, family: baseFamily(r.image, r.tag) };
      continue;
    }
    if (skipStage) continue;
    switch (op) {
      case "ARG": {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/.exec(args);
        if (m && m[2] !== undefined) {
          vars[m[1]!] = expand(m[2].replace(/^["']|["']$/g, ""), vars);
          argVars[m[1]!] = vars[m[1]!]!;
        }
        break;
      }
      case "ENV":
        for (const [k, v] of envPairs(args)) {
          const val = expand(v, { ...vars, ...out.env });
          out.env[k] = val;
          vars[k] = val;
        }
        break;
      case "WORKDIR":
        out.workdir = resolveDir(out.workdir, expand(args, vars));
        addDir(out.workdir);
        break;
      case "USER":
        if (!/^(root|0)(:|$)/.test(args)) out.unsupported.push({ line, instruction: "USER", reason: `USER ${args}: the sandbox runs every command as one user (uid 1000, no root); a task that needs another user cannot be reproduced` });
        break;
      case "COPY":
      case "ADD": {
        const w = shellWords(args);
        const flags = w.filter((x) => x.startsWith("--"));
        const rest = w.filter((x) => !x.startsWith("--"));
        if (flags.some((f) => /^--from=(docker\.io\/)?(ghcr\.io\/astral-sh\/uv)(:|@|$)/.test(f))) {
          // The sandbox image ships uv (Dockerfile.cf-container); the pinned version can differ, which the caller reports.
          out.ignored.push({ line, instruction: op, args: `${args} (uv: the sandbox image has uv)` });
          break;
        }
        if (flags.some((f) => f.startsWith("--from"))) {
          out.unsupported.push({ line, instruction: op, reason: "COPY --from: a file from another stage or image is not available" });
          break;
        }
        if (rest.length < 2 || rest.some((r) => /^https?:\/\//.test(r)) || rest[0]!.startsWith("[")) {
          out.unsupported.push({ line, instruction: op, reason: rest.some((r) => /^https?:\/\//.test(r)) ? "ADD of a URL" : "COPY in JSON form or without a destination" });
          break;
        }
        const dest = expand(rest[rest.length - 1]!, vars);
        const destAbs = resolveDir(out.workdir, dest) + (dest.endsWith("/") && dest !== "/" ? "/" : "");
        out.copies.push({ line, op: op as "COPY" | "ADD", srcs: rest.slice(0, -1).map((s) => expand(s, vars)), dest, destAbs, workdir: out.workdir });
        addDir(dest.endsWith("/") ? destAbs.replace(/\/$/, "") : destAbs.replace(/\/[^/]*$/, "") || "/");
        break;
      }
      case "RUN": {
        if (/^--(mount|network|security)/.test(args)) {
          out.unsupported.push({ line, instruction: "RUN", reason: "RUN with --mount/--network/--security flags" });
          break;
        }
        const heredoc = args.includes("<<");
        const segs = heredoc ? [args] : splitAnd(args);
        const rest: string[] = [];
        for (const seg of segs) {
          if (!heredoc) {
            if (APT_DROP.some((re) => re.test(seg))) continue;
            const apt = aptInstall(seg);
            if (apt) {
              addAll(apt, out.packages.system);
              continue;
            }
            const pip = pipInstall(seg);
            if (pip) {
              addAll(pip, out.packages.pip);
              continue;
            }
            const npm = npmInstall(seg);
            if (npm) {
              addAll(npm, out.packages.npm);
              continue;
            }
            const mk = /^mkdir\s+(-p\s+)?(\/\S+)(\s+\/\S+)*$/.exec(seg);
            if (mk) for (const d of seg.split(/\s+/).slice(1)) if (d.startsWith("/")) addDir(d.replace(/\/$/, ""));
          }
          rest.push(seg);
        }
        if (rest.length) out.setup.push({ line, command: rest.join(" && "), cwd: out.workdir, env: { ...argVars, ...out.env } });
        break;
      }
      case "ENTRYPOINT":
      case "CMD":
      case "EXPOSE":
      case "HEALTHCHECK":
      case "VOLUME":
      case "LABEL":
      case "STOPSIGNAL":
      case "SHELL":
        out.ignored.push({ line, instruction: op, args });
        break;
      case "ONBUILD":
        out.unsupported.push({ line, instruction: "ONBUILD", reason: "ONBUILD triggers" });
        break;
      default:
        out.unsupported.push({ line, instruction: op, reason: "unknown instruction" });
    }
  }
  return out;
}

/**
 * The sandbox definition (`PUT /v2/agents/:key` `sandbox`) of a translation: packages, setup steps and env. `/workspace`
 * is a scratch directory during the build, so a step's `cwd` is only kept when it is `/workspace` or below.
 */
export function sandboxFromTranslation(t: DockerfileTranslation): {
  packages: { system?: string[]; pip?: string[]; npm?: string[] };
  setup: { command: string; cwd?: string }[];
  env: Record<string, string>;
} {
  const packages: { system?: string[]; pip?: string[]; npm?: string[] } = {};
  if (t.packages.system.length) packages.system = t.packages.system;
  if (t.packages.pip.length) packages.pip = t.packages.pip;
  if (t.packages.npm.length) packages.npm = t.packages.npm;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(t.env)) if (!/^(PATH|HOME|USER|LOGNAME|LANG|PWD|SHELL|VIRTUAL_ENV|NODE_PATH)$/.test(k) && !/^(CAMELRUN_|CAMELFS_)/.test(k)) env[k] = v;
  return {
    packages,
    setup: t.setup.map((s) => (s.cwd === "/" || s.cwd === "/workspace" || s.cwd.startsWith("/workspace/") ? { command: s.command, ...(s.cwd !== "/" ? { cwd: s.cwd } : {}) } : { command: s.command })),
    env,
  };
}

/** One Dockerfile line the sandbox cannot reproduce as written: the API's `unmapped` entries. */
export interface DockerfileUnmapped {
  line: number;
  instruction: string;
  reason: string;
}

/** The sandbox definition of a Dockerfile (before normalizeSandboxEnvironment) and what of it does not map. */
export interface DockerfileSandbox {
  sandbox: {
    packages: { system?: string[]; pip?: string[]; npm?: string[] };
    setup: { command: string; cwd?: string }[];
    env: Record<string, string>;
    files: { path: string; data: string }[];
  };
  unmapped: DockerfileUnmapped[];
  ignored: { line: number; instruction: string; args: string }[];
  base: DockerfileTranslation["base"];
  /** The layout the Dockerfile's directories suggest (WORKDIR, COPY destinations, `mkdir`), workspace-backed. */
  suggestedLayout: { paths: Record<string, { source: "workspace" }>; workdir?: string } | null;
}

/** Where COPY'd build-context files go in the build's scratch workspace (`sandbox.files`). */
export const DOCKERFILE_CONTEXT_DIR = ".dockerfile-context";

/** Names the sandbox sets itself (lib/sandbox-env.ts RESERVED_ENV_NAMES, CAMELFS_*): kept out of `env`. */
const RESERVED_ENV = /^(PATH|HOME|USER|LOGNAME|LANG|PWD|SHELL|CAMELRUN_ENV|NODE_PATH|VIRTUAL_ENV|CARGO_HOME|RUSTUP_HOME|GOPATH|GOBIN|GOTOOLCHAIN|GEM_HOME|GEM_PATH)$|^CAMELFS_/;

/** Programs a setup step (uid 1000, no root, no_new_privs) cannot run as the Dockerfile meant them. */
const NEEDS_ROOT = /(^|[\s;&|(])(apt-get|apt|apk|yum|dnf|microdnf|zypper|useradd|adduser|groupadd|addgroup|usermod|chown\s+(-\S+\s+)*root|sudo|su)(\s|$)/;

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function base64Utf8(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function underAny(p: string, dirs: readonly string[]): boolean {
  return dirs.some((d) => p === d || p.startsWith(d.endsWith("/") ? d : d + "/"));
}

/** Matches one path segment against a Docker/fnmatch glob pattern (`*`, `?`, `[...]`, no `/` crossing). */
function globSegmentMatch(pattern: string, segment: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      let j = i + 1;
      if (j < pattern.length && (pattern[j] === "!" || pattern[j] === "^")) j++;
      if (j < pattern.length && pattern[j] === "]") j++;
      while (j < pattern.length && pattern[j] !== "]") j++;
      if (j >= pattern.length) {
        re += "\\[";
      } else {
        let body = pattern.slice(i + 1, j).replace(/\\/g, "\\\\");
        if (body.startsWith("!")) body = "^" + body.slice(1);
        re += `[${body}]`;
        i = j;
      }
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re).test(segment);
}

function globPartsMatch(pat: readonly string[], parts: readonly string[], pi = 0, si = 0): boolean {
  if (pi === pat.length && si === parts.length) return true;
  if (pi === pat.length) return false;
  if (pat[pi] === "**") {
    return globPartsMatch(pat, parts, pi + 1, si) || (si < parts.length && globPartsMatch(pat, parts, pi, si + 1));
  }
  if (si === parts.length) return false;
  return globSegmentMatch(pat[pi]!, parts[si]!) && globPartsMatch(pat, parts, pi + 1, si + 1);
}

function expandContextGlob(pattern: string, ctxDirs: readonly string[], ctxAll: readonly string[]): string[] {
  const dirsOnly = pattern.endsWith("/");
  const norm = pattern.replace(/^\/+/, "").replace(/^\.\/+/, "").replace(/\/+$/, "");
  const patParts = norm.split("/").filter((p) => p && p !== ".");
  if (!patParts.length) return [];
  const pool = dirsOnly ? ctxDirs : ctxAll;
  let hits = pool.filter((c) => globPartsMatch(patParts, c.split("/")));
  if (patParts.includes("**") && hits.length > 1) {
    const dirSet = new Set(ctxDirs);
    const matchedDirs = hits.filter((h) => dirSet.has(h));
    if (matchedDirs.length) hits = hits.filter((h) => !matchedDirs.some((d) => h.startsWith(d + "/")));
  }
  return hits;
}

/**
 * Translates a Dockerfile into a sandbox definition (`AgentConfig.sandbox`): packages, ordered setup steps (RUN and
 * COPY in Dockerfile order), env and the COPY'd build-context files. `layoutPaths` are the sandbox's layout paths:
 * a step whose WORKDIR is one of them (or below) keeps it; any other WORKDIR outside /workspace is reported, since
 * the step then runs in the build's scratch directory. `buildContext` maps context-relative paths to UTF-8 text.
 */
export function dockerfileToSandbox(text: string, opts: { buildContext?: Record<string, string>; layoutPaths?: readonly string[] } = {}): DockerfileSandbox {
  const t = translateDockerfile(text);
  const layout = opts.layoutPaths ?? [];
  const ctx = opts.buildContext ?? {};
  const unmapped: DockerfileUnmapped[] = t.unsupported.map((u) => ({ ...u }));
  const add = (line: number, instruction: string, reason: string) => {
    if (!unmapped.some((u) => u.line === line && u.reason === reason)) unmapped.push({ line, instruction, reason });
  };
  const ins = parseDockerfile(text);
  const fromLine = ins.find((i) => i.op === "FROM")?.line ?? 1;
  if (!ins.some((i) => i.op === "FROM")) add(1, "FROM", "no FROM line: not a Dockerfile");
  if (["alpine", "fedora", "conda", "cuda", "gpu-ml"].includes(t.base.family)) {
    add(fromLine, "FROM", `base image ${t.base.ref} (${t.base.family}): the sandbox is one Debian 13 image without GPUs; its packages and tools differ`);
  }
  // ENV of a name the sandbox sets itself (PATH, HOME, ...) has no effect.
  let stage = 0;
  for (const i of ins) {
    if (i.op === "FROM") stage++;
    if (stage !== 1 || i.op !== "ENV") continue;
    for (const [k] of envPairs(i.args)) {
      if (RESERVED_ENV.test(k)) add(i.line, "ENV", `ENV ${k}: the sandbox sets ${k} itself (the environment's directories come first on PATH)`);
    }
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(t.env)) if (!RESERVED_ENV.test(k)) env[k] = v;

  type Step = { line: number; command: string; cwd?: string };
  const steps: Step[] = [];
  for (const s of t.setup) {
    let cwd: string | undefined;
    if (s.cwd === "/workspace" || s.cwd.startsWith("/workspace/") || underAny(s.cwd, layout)) cwd = s.cwd;
    else if (s.cwd !== "/") {
      add(s.line, "RUN", `runs in WORKDIR ${s.cwd}, which is not a sandbox layout path: add it to \`sandbox.layout.paths\`, or the step runs in the build's scratch directory`);
    }
    const m = NEEDS_ROOT.exec(s.command);
    if (m) add(s.line, "RUN", `runs ${m[2]!.split(/\s/)[0]}, which needs root: setup steps run as the sandbox user (uid 1000); Debian packages go in \`packages.system\``);
    // ARG values and ENV values of the time (a later ENV does not apply to an earlier step), as Docker gives them.
    const exports = Object.entries(s.env).filter(([k, v]) => !RESERVED_ENV.test(k) && env[k] !== v);
    const prefix = exports.map(([k, v]) => `export ${k}=${shQuote(v)}; `).join("");
    steps.push({ line: s.line, command: prefix + s.command, ...(cwd && cwd !== "/workspace" ? { cwd } : {}) });
  }
  const files: { path: string; data: string }[] = [];
  const ctxPaths = Object.keys(ctx).sort();
  const ctxDirSet = new Set<string>();
  for (const p of ctxPaths) {
    const parts = p.split("/");
    for (let k = 1; k < parts.length; k++) ctxDirSet.add(parts.slice(0, k).join("/"));
  }
  const ctxDirs = [...ctxDirSet].sort();
  const ctxAll = [...new Set([...ctxPaths, ...ctxDirs])].sort();
  const pushFile = (src: string) => {
    const p = `${DOCKERFILE_CONTEXT_DIR}/${src}`;
    if (!files.some((f) => f.path === p)) files.push({ path: p, data: base64Utf8(ctx[src]!) });
  };
  for (const c of t.copies) {
    const expandedSrcs: string[] = [];
    let hasWildcard = false;
    for (const raw of c.srcs) {
      if (/[*?[]/.test(raw)) {
        hasWildcard = true;
        for (const h of expandContextGlob(raw, ctxDirs, ctxAll)) {
          if (!expandedSrcs.includes(h)) expandedSrcs.push(h);
        }
      } else {
        if (!expandedSrcs.includes(raw)) expandedSrcs.push(raw);
      }
    }
    if (hasWildcard && !expandedSrcs.length) {
      add(c.line, c.op, `${c.op} ${c.srcs.join(" ")}: wildcard source matched no files in \`buildContext\``);
      continue;
    }
    const cmds: string[] = [];
    let missing = "";
    const dest = c.destAbs;
    const many = expandedSrcs.length > 1 || dest.endsWith("/");
    for (const raw of expandedSrcs) {
      const src = raw.replace(/^\.\/+/, "").replace(/\/+$/, "");
      const isRoot = src === "" || src === ".";
      const dirEntries = ctxPaths.filter((p) => isRoot || p.startsWith(src + "/"));
      if (!isRoot && Object.hasOwn(ctx, src)) {
        pushFile(src);
        const d = dest.replace(/\/$/, "");
        cmds.push(many ? `mkdir -p ${shQuote(d)} && cp -a ${shQuote(`${DOCKERFILE_CONTEXT_DIR}/${src}`)} ${shQuote(d + "/")}` : `mkdir -p "$(dirname ${shQuote(d)})" && cp -a ${shQuote(`${DOCKERFILE_CONTEXT_DIR}/${src}`)} ${shQuote(d)}`);
      } else if (dirEntries.length) {
        for (const p of dirEntries) pushFile(p);
        const d = dest.replace(/\/$/, "") || "/";
        cmds.push(`mkdir -p ${shQuote(d)} && cp -a ${shQuote(isRoot ? `${DOCKERFILE_CONTEXT_DIR}/.` : `${DOCKERFILE_CONTEXT_DIR}/${src}/.`)} ${shQuote(d === "/" ? "/" : d + "/")}`);
      } else {
        missing = raw;
        break;
      }
    }
    if (missing) {
      add(c.line, c.op, `${c.op} ${missing}: not in \`buildContext\` (pass the file's text there, or write it to the agent's repository)`);
      continue;
    }
    if (!(dest.startsWith("/workspace/") || dest === "/workspace" || underAny(dest.replace(/\/$/, ""), layout))) {
      add(c.line, c.op, `${c.op} to ${dest}: not a sandbox layout path or /workspace, so the build cannot write there (add it to \`sandbox.layout.paths\`)`);
    }
    // COPY runs from the build's scratch workspace, where `files` are.
    steps.push({ line: c.line, command: cmds.join(" && ") });
  }
  steps.sort((a, b) => a.line - b.line);
  const packages: DockerfileSandbox["sandbox"]["packages"] = {};
  if (t.packages.system.length) packages.system = t.packages.system;
  if (t.packages.pip.length) packages.pip = t.packages.pip;
  if (t.packages.npm.length) packages.npm = t.packages.npm;
  // The suggested layout: the top-level directories the Dockerfile makes, outside system trees, workspace-backed.
  const tops = [...new Set(t.dirs.filter((d) => !d.startsWith("/workspace")).map((d) => "/" + d.split("/")[1]!))].sort();
  const suggestedLayout = tops.length
    ? { paths: Object.fromEntries(tops.slice(0, 16).map((p) => [p, { source: "workspace" as const }])), ...(t.workdir !== "/" && underAny(t.workdir, tops) ? { workdir: t.workdir } : {}) }
    : null;
  unmapped.sort((a, b) => a.line - b.line);
  return {
    sandbox: { packages, setup: steps.map(({ command, cwd }) => ({ command, ...(cwd ? { cwd } : {}) })), env, files },
    unmapped,
    ignored: t.ignored,
    base: t.base,
    suggestedLayout,
  };
}
