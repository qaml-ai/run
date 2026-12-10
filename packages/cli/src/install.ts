// `camelrun install <client>`: the documented commands that connect a local coding agent to the hosted MCP server.
// Pure builders (tested) plus a small runner. Nothing here ever holds an API key's value: the API-key variants name
// the environment variable ($CAMELRUN_API_KEY), and only the runner substitutes it, into the client's own argv.

export const CLIENTS = ["claude", "codex", "opencode"] as const;
export type Client = (typeof CLIENTS)[number];

/** Codex's default tool-call timeout is 60 s; our waits cap at 45 s, so 120 s leaves room for a slow response. */
export const CODEX_TOOL_TIMEOUT_SEC = 120;
export const API_KEY_ENV = "CAMELRUN_API_KEY";
const KEY_REF = `$${API_KEY_ENV}`;

export interface InstallPlan {
  client: Client;
  mcpUrl: string;
  /** Commands to run, as argv arrays. An argument may hold `$CAMELRUN_API_KEY`, never a key. */
  commands: string[][];
  /** A config file the client reads, and the block that goes in it. */
  config?: { path: string; format: "toml" | "jsonc"; text: string };
  /** What the person does after the commands (sign in, try it). */
  next: string[];
}

export function isClient(value: string | undefined): value is Client {
  return (CLIENTS as readonly string[]).includes(value ?? "");
}

export function mcpUrlFor(baseUrl: string) {
  return `${baseUrl.replace(/\/+$/, "")}/mcp`;
}

const TRY_IT = 'Try it: "Use camelrun to hand this task to a cloud agent with a $1 budget, then check on it with task_status."';

/** The documented install for each client (scope section 3; each client's MCP docs, checked 2026-12-09). */
export function installPlan(client: Client, options: { baseUrl: string; apiKey?: boolean; home?: string; env?: NodeJS.ProcessEnv }): InstallPlan {
  const mcpUrl = mcpUrlFor(options.baseUrl);
  const env = options.env ?? {};
  const home = options.home ?? "~";
  switch (client) {
    case "claude": {
      const add = ["claude", "mcp", "add", "--transport", "http", "--scope", "user", "camelrun", mcpUrl];
      if (options.apiKey) add.push("--header", `Authorization: Bearer ${KEY_REF}`);
      return {
        client, mcpUrl, commands: [add],
        next: [
          ...(options.apiKey ? [`${API_KEY_ENV} must hold a camelRun key (cr_live_…) when you run the command.`]
            : ["In Claude Code, run /mcp, pick camelrun and choose Authenticate (browser sign-in)."]),
          TRY_IT,
        ],
      };
    }
    case "codex": {
      const dir = env.CODEX_HOME || `${home}/.codex`;
      return {
        client, mcpUrl,
        commands: [["codex", "mcp", "add", "camelrun", "--url", mcpUrl]],
        config: { path: `${dir}/config.toml`, format: "toml", text: codexBlock(mcpUrl, !!options.apiKey) },
        next: [
          options.apiKey ? `Codex reads the key from ${API_KEY_ENV} when it starts.`
            : "Sign in: codex mcp login camelrun   (add --no-browser on a headless box and paste the redirect URL back)",
          TRY_IT,
        ],
      };
    }
    case "opencode": {
      const dir = env.XDG_CONFIG_HOME ? `${env.XDG_CONFIG_HOME}/opencode` : `${home}/.config/opencode`;
      // OAuth: `opencode mcp add` is all it takes (OpenCode's default execution timeout, 12 h, is fine as it is).
      // API key: OpenCode tries OAuth on a remote server unless `"oauth": false`, and `mcp add` has no flag for that
      // (it does take --header), so that variant is the config block, with the header and OAuth off.
      const server = { type: "remote", url: mcpUrl, headers: { Authorization: `Bearer {env:${API_KEY_ENV}}` }, oauth: false };
      return {
        client, mcpUrl,
        commands: options.apiKey ? [] : [["opencode", "mcp", "add", "camelrun", "--global", "--url", mcpUrl]],
        ...(options.apiKey ? { config: {
          path: `${dir}/opencode.jsonc`, format: "jsonc" as const,
          text: JSON.stringify({ mcp: { servers: { camelrun: server } } }, null, 2),
        } } : {}),
        next: [
          options.apiKey ? `Add the block to ${dir}/opencode.jsonc; OpenCode reads ${API_KEY_ENV} when it starts.`
            : "Sign in: opencode mcp auth camelrun   (over SSH, paste the post-login URL back)",
          TRY_IT,
        ],
      };
    }
  }
}

export function codexBlock(mcpUrl: string, apiKey: boolean) {
  return [
    "[mcp_servers.camelrun]",
    `url = ${JSON.stringify(mcpUrl)}`,
    `tool_timeout_sec = ${CODEX_TOOL_TIMEOUT_SEC}`,
    apiKey ? `bearer_token_env_var = "${API_KEY_ENV}"` : `# bearer_token_env_var = "${API_KEY_ENV}"   # API-key variant instead of OAuth`,
  ].join("\n");
}

/** `[mcp_servers.camelrun]`, also spaced, quoted (`"camelrun"`, `'camelrun'`) or followed by a comment. */
const CODEX_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:camelrun|"camelrun"|'camelrun')\s*\]\s*(?:#.*)?$/;

export function hasCodexSection(config: string) {
  return config.split("\n").some(line => CODEX_HEADER.test(line));
}

/**
 * Bring `[mcp_servers.camelrun]` in a Codex config.toml to our block: add the section when it is missing, otherwise
 * set `url` and `tool_timeout_sec` (and `bearer_token_env_var` for the API-key variant) and keep the person's other keys.
 */
export function mergeCodexConfig(existing: string, mcpUrl: string, apiKey: boolean): string {
  const lines = existing.split("\n");
  const start = lines.findIndex(line => CODEX_HEADER.test(line));
  if (start < 0) {
    const base = existing.replace(/\s*$/, "");
    return `${base ? `${base}\n\n` : ""}${codexBlock(mcpUrl, apiKey)}\n`;
  }
  let end = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  if (end < 0) end = lines.length;
  const wanted: Record<string, string> = { url: JSON.stringify(mcpUrl), tool_timeout_sec: String(CODEX_TOOL_TIMEOUT_SEC) };
  if (apiKey) wanted.bearer_token_env_var = `"${API_KEY_ENV}"`;
  const section = lines.slice(start + 1, end);
  for (const [key, value] of Object.entries(wanted)) {
    const at = section.findIndex(line => new RegExp(`^\\s*${key}\\s*=`).test(line));
    if (at >= 0) section[at] = `${key} = ${value}`;
    else {
      // After the last key line of the section, before its trailing blank lines.
      let insert = section.length;
      while (insert > 0 && section[insert - 1]!.trim() === "") insert--;
      section.splice(insert, 0, `${key} = ${value}`);
    }
  }
  return [...lines.slice(0, start + 1), ...section, ...lines.slice(end)].join("\n");
}

/** A command as a person would paste it in a POSIX shell; `$CAMELRUN_API_KEY` stays expandable. */
export function shellLine(argv: string[]) {
  return argv.map(arg => {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
    if (arg.includes(KEY_REF)) return `"${arg.replace(/["\\`]/g, "\\$&")}"`;
    return `'${arg.replace(/'/g, `'\\''`)}'`;
  }).join(" ");
}

export function renderPlan(plan: InstallPlan) {
  const out: string[] = [`camelRun MCP server for ${plan.client}: ${plan.mcpUrl}`, ""];
  if (plan.commands.length) out.push("Run:", ...plan.commands.map(c => `  ${shellLine(c)}`), "");
  if (plan.config) {
    out.push(`${plan.commands.length ? "Then make sure" : "Add to"} ${plan.config.path} has:`, ...plan.config.text.split("\n").map(l => `  ${l}`), "");
  }
  out.push(...plan.next);
  return out.join("\n");
}
