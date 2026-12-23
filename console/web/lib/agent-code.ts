import type { BuiltinSuite, SandboxConfig } from "@/lib/api";
import { FOLLOW_DEFAULT } from "@/lib/default-model";

/**
 * Ready-to-paste code for one agent: the request that creates it (New agent's "Create from code") and the one that
 * runs it and waits for the reply (the session page's "Call from code"). Both follow Get started's snippets
 * (`snippets()` in pages/start-code.tsx and docs/quickstart.md): `CAMELRUN_API_KEY`, `canonicalApiOrigin()`, curl with
 * `jq`, TypeScript run with tsx, Python on the standard library, and no comment lines (pasted into zsh, `# …` prints
 * "command not found"). Neither prints the create answer whole: it holds the new agent's own token.
 */

/** Where the snippets say to put a key. */
export const API_KEY_PLACEHOLDER = "cr_live_...";

/** The name the create snippet uses until the form has one. */
export const NAME_PLACEHOLDER = "my-agent";

/** What `PUT /v2/agents/:key` takes from New agent (v2/docs/API_V2.md, "Durable Keyed Agents"). */
export interface NewAgentBody {
  definition?: string;
  model?: string;
  instructions?: string;
  builtins?: BuiltinSuite[];
  sandbox?: SandboxConfig;
  repoId?: string;
}

/**
 * The body New agent sends, from its fields: a definition by itself takes that definition's model, instructions and
 * tools; with no definition, or one being customized, the form's own setup goes too. No model means the agent follows
 * the account default. The sheet sends exactly this, and its code shows exactly this.
 *
 * A customized definition sends every field it shows, empty or not, because an omitted one takes the definition's
 * value: Account default is `camelrun/default` and cleared instructions are `""` (#1453).
 */
export function newAgentBody({ definition, ownSetup, model, instructions, builtins, sandbox, repoId }: {
  /** A definition's slug, or undefined to start blank. */
  definition?: string;
  /** False while a chosen definition is used as it is. */
  ownSetup: boolean;
  model: string;
  instructions: string;
  builtins: BuiltinSuite[];
  sandbox?: SandboxConfig;
  /** An existing repository, or undefined for a new one made when it first saves a file. */
  repoId?: string;
}): NewAgentBody {
  const overrides = !!definition && ownSetup;
  return {
    ...(definition ? { definition } : {}),
    ...(ownSetup && model.trim() ? { model: model.trim() } : overrides ? { model: FOLLOW_DEFAULT } : {}),
    ...(ownSetup && (instructions.trim() || overrides) ? { instructions: instructions.trim() } : {}),
    ...(ownSetup ? { builtins } : {}),
    ...(ownSetup && sandbox ? { sandbox } : {}),
    ...(repoId ? { repoId } : {}),
  };
}

/**
 * The agent's address: the key encoded for a URL, and also for a shell line and a string literal (`encodeURIComponent`
 * leaves `!'()*`, which a shell reads).
 */
export function agentUrl(origin: string, key: string) {
  const path = encodeURIComponent(key).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${origin}/v2/agents/${path}`;
}

export interface AgentSnippets {
  curl: string;
  typescript: string;
  python: string;
}

/**
 * An object literal with one field per line, lists kept on the field's line: JSON for curl, a JS object for
 * TypeScript (plain keys unquoted), a dict for Python. JSON strings are also valid TypeScript and Python strings;
 * Python spells the booleans its own way.
 */
function literal(body: NewAgentBody, lang: "json" | "typescript" | "python") {
  const entries = Object.entries(body).filter(([, value]) => value !== undefined);
  if (!entries.length) return "{}";
  const indent = lang === "python" ? "    " : "  ";
  const value = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(value).join(", ")}]`;
    if (item && typeof item === "object") {
      return `{${Object.entries(item).map(([k, v]) => `${JSON.stringify(k)}: ${value(v)}`).join(", ")}}`;
    }
    if (item === null && lang === "python") return "None";
    if (typeof item === "boolean" && lang === "python") return item ? "True" : "False";
    return JSON.stringify(item);
  };
  const key = (name: string) => (lang === "typescript" && /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));
  const lines = entries.map(([name, item]) => `${indent}${key(name)}: ${value(item)}`);
  return `{\n${lines.join(",\n")}${lang === "json" ? "" : ","}\n}`;
}

/** Single-quoted for a POSIX shell: a `'` inside closes the quote, adds an escaped one, and opens it again. */
const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Lines every snippet starts with: the key and the agent's address. */
function curlHead(url: string) {
  return [
    `export CAMELRUN_API_KEY=${API_KEY_PLACEHOLDER}`,
    `AGENT=${url}`,
    'AUTH="Authorization: Bearer $CAMELRUN_API_KEY"',
    'JSON="Content-Type: application/json"',
    "",
  ];
}

const TS_HEAD = (url: string) => [
  `const agent = "${url}";`,
  "const headers = {",
  "  Authorization: `Bearer ${process.env.CAMELRUN_API_KEY}`,",
  '  "Content-Type": "application/json",',
  "};",
];

// urlopen raises on an error answer. It names its User-Agent: run.camelai.com refuses urllib's default one.
const PY_HEAD = (url: string) => [
  "import json, os, urllib.request",
  "",
  `agent = "${url}"`,
  `headers = {"Authorization": f"Bearer {os.environ['CAMELRUN_API_KEY']}",`,
  '           "Content-Type": "application/json", "User-Agent": "camelrun-console"}',
];

/** `PUT /v2/agents/<name>` with New agent's body. Each prints the agent's ID, or the API's error. */
export function createAgentSnippets(origin: string, name: string, body: NewAgentBody): AgentSnippets {
  const url = agentUrl(origin, name.trim() || NAME_PLACEHOLDER);
  return {
    curl: [
      ...curlHead(url),
      `curl -sS -X PUT $AGENT -H "$AUTH" -H "$JSON" -d ${shellQuote(literal(body, "json"))} | jq -r '.id // .error.message'`,
    ].join("\n"),
    typescript: [
      ...TS_HEAD(url),
      `const body = ${literal(body, "typescript")};`,
      "",
      'const res = await fetch(agent, { method: "PUT", headers, body: JSON.stringify(body) });',
      "const out = await res.json();",
      "console.log(res.ok ? out.id : out.error.message);",
    ].join("\n"),
    python: [
      ...PY_HEAD(url),
      `body = ${literal(body, "python")}`,
      "",
      'req = urllib.request.Request(agent, json.dumps(body).encode(), headers, method="PUT")',
      "try:",
      '    print(json.load(urllib.request.urlopen(req))["id"])',
      "except urllib.error.HTTPError as err:",
      '    print(json.load(err)["error"]["message"])',
    ].join("\n"),
  };
}

/** The message the run snippet sends; the reader swaps in their own. */
export const RUN_PROMPT = "Say hello.";

/** `POST /v2/agents/<key>/runs` with `wait: true`: one message, then the reply printed (or the API's error). */
export function runAgentSnippets(origin: string, key: string, prompt = RUN_PROMPT): AgentSnippets {
  const url = agentUrl(origin, key);
  return {
    curl: [
      ...curlHead(url),
      `curl -sS $AGENT/runs -H "$AUTH" -H "$JSON" \\`,
      `  -d ${shellQuote(`{"prompt": ${JSON.stringify(prompt)}, "wait": true}`)} | jq -r '.text // .error.message'`,
    ].join("\n"),
    typescript: [
      ...TS_HEAD(url),
      `const body = { prompt: ${JSON.stringify(prompt)}, wait: true };`,
      "",
      'const res = await fetch(`${agent}/runs`, { method: "POST", headers, body: JSON.stringify(body) });',
      "const run = await res.json();",
      "console.log(res.ok ? run.text : run.error.message);",
    ].join("\n"),
    python: [
      ...PY_HEAD(url),
      `body = {"prompt": ${JSON.stringify(prompt)}, "wait": True}`,
      "",
      'req = urllib.request.Request(f"{agent}/runs", json.dumps(body).encode(), headers, method="POST")',
      "try:",
      '    print(json.load(urllib.request.urlopen(req))["text"])',
      "except urllib.error.HTTPError as err:",
      '    print(json.load(err)["error"]["message"])',
    ].join("\n"),
  };
}
