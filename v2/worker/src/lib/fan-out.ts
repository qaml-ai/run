/**
 * `fan_out` (Hosted MCP) as a `POST /v2/swarms` request: one prompt template over a list of items, run by N cloud
 * workers in parallel. Core only (no MCP types), so the mapping and its defaults are tested without a client.
 *
 * Defaults, and our reasons for them (REST keeps the core's defaults: concurrency 25, max 100, no default budget):
 * - **concurrency 10** (`FAN_OUT_DEFAULT_CONCURRENCY`): an unattended local agent can fan out by accident, and a
 *   coding worker costs about $0.02 or more; 10 keeps a mistake small and leaves most of a Free tenant's 50 busy-agent
 *   slots to the person's own runs. Up to the core's 100 when asked.
 * - **at most 250 items per call** (`FAN_OUT_MAX_ITEMS` = `SWARM_SYNC_MAX_ITEMS`, one Swarm DO wave's subrequest budget).
 *   Larger lists are split into several calls (each is its own swarm) or go to REST (2,000).
 * - **a budget always**: `budgetUsd`, else the preset's, else $5 per swarm (`FAN_OUT_DEFAULT_BUDGET_USD`, approved by
 *   Miguel 2026-12-10). Measured no-VM research workers cost $0.0001-0.007 each and a worker that installs and tests a
 *   package about $0.02, so $5 covers a 250-item web fan-out with room and stops a shell fan-out at about 250 such items; it is the swarm's total `spendLimitUsd` (new workers stop at 1x, in-flight abort at 2x).
 *   At most `FAN_OUT_MAX_BUDGET_USD` over MCP; a larger swarm goes through REST with a full API key.
 * - **preset `camelrun/shell`** when neither `preset` nor `definition` names the worker: `bash`, `files`, `web_search`
 *   and `web_fetch`. In dogfood-1 (2026-12-10) a fan_out whose items had to run commands failed 3 of 3 on the old
 *   web-only default ("no terminal or shell tool is available"). A shell costs nothing until it is used: a worker's VM
 *   boots on its first command (or as the model streams a `bash` call), never at run start (swarm workers skip the run
 *   prewarm, pi/engine-extensions.ts `vmPrewarmAllowed`), and its workspace repository is created then too, not at
 *   run start (`provisionRepoEarly`). Funding is checked at swarm and run admission as for every preset, and VM time
 *   is billed per command (`recordVmBillableMs`, counted in the worker's cost and spend limits), so a worker that only
 *   searches the web boots no VM, creates no repository and pays no VM time. What it does add: the bash and file
 *   tools' definitions in each model call (about 5 KB, roughly 1,500 input tokens, mostly cached after the first).
 *   `camelrun/research` stays for web-only lists that want neither.
 *   A shell worker gets no more than any agent with `bash` on the account: no stored credential (a fan_out worker
 *   inherits none and names none), the account's default sandbox egress, and its own throwaway workspace, so it has
 *   nothing to push to a remote with; the budget, item budget and concurrency limits above apply as to any preset.
 */
import { apiError } from "./error-codes.ts";
import { SWARM_MAX_CONCURRENCY, SWARM_SYNC_MAX_ITEMS, type SwarmCreateInput, type SwarmTarget, type SwarmWorkerConfig } from "../swarm/types.ts";

export const FAN_OUT_DEFAULT_CONCURRENCY = 10;
export const FAN_OUT_MAX_ITEMS = SWARM_SYNC_MAX_ITEMS;
export const FAN_OUT_DEFAULT_BUDGET_USD = 5;
/** 250 items at about $0.20, the high end of a coding worker; a runaway stop for an unattended client, not a price. */
export const FAN_OUT_MAX_BUDGET_USD = 50;
/**
 * Rendered prompt bounds: one item's prompt at most `FAN_OUT_MAX_ITEM_PROMPT_CHARS` (a template of 100,000 characters
 * and an item of the same), all of them at most `FAN_OUT_MAX_TOTAL_PROMPT_CHARS` (4 M characters, at most 16 MiB of
 * UTF-8: `POST /v2/swarms`'s `SWARM_MAX_REQUEST_BYTES`, half the Durable Object RPC argument limit). Checked before
 * any prompt is built, so a template that repeats `{{item}}` cannot blow up memory.
 */
export const FAN_OUT_MAX_ITEM_PROMPT_CHARS = 200_000;
export const FAN_OUT_MAX_TOTAL_PROMPT_CHARS = 4_000_000;
/** The placeholder a prompt template uses for each item. */
export const ITEM_PLACEHOLDER = "{{item}}";

export interface FanOutPreset {
  slug: string;
  description: string;
  builtins: NonNullable<SwarmWorkerConfig["builtins"]>;
  instructions: string;
  /** The preset's swarm budget, when it has one (else `FAN_OUT_DEFAULT_BUDGET_USD`). */
  budgetUsd?: number;
}

export const FAN_OUT_PRESETS: Readonly<Record<string, FanOutPreset>> = {
  "camelrun/shell": {
    slug: "camelrun/shell",
    description: "the default: bash and files in its own empty Linux sandbox, plus web_search and web_fetch; for items that run commands (tests, builds, installs, scripts); the VM boots only on the first command",
    builtins: ["bash", "files", "web_search", "web_fetch"],
    instructions:
      "You are one worker in a parallel batch. Do exactly the task in the message for its one item. You have bash and file tools in your own empty Linux sandbox (nothing from the caller's machine is in it: clone or download what you need, install what you need) and web_search and web_fetch. You have no stored credentials; never push to a remote. Reply with the result only, concise and self-contained: the commands that mattered, their outcome (exit codes, versions, the failing lines) and sources as URLs; when an output schema is given, fill it.",
  },
  "camelrun/research": {
    slug: "camelrun/research",
    description: "web_search and web_fetch only, no shell and no sandbox; the cheapest worker for web lookups",
    builtins: ["web_search", "web_fetch"],
    instructions:
      "You are one worker in a parallel batch. Do exactly the task in the message for its one item, using web_search and web_fetch when facts are needed, and cite sources as URLs. Reply with the result only, concise and self-contained; when an output schema is given, fill it.",
  },
  "camelrun/plain": {
    slug: "camelrun/plain",
    description: "no tools, the model only; for classification, extraction and rewriting",
    builtins: [],
    instructions:
      "You are one worker in a parallel batch. Do exactly the task in the message for its one item and reply with the result only; when an output schema is given, fill it.",
  },
};
export const FAN_OUT_DEFAULT_PRESET = "camelrun/shell";

/** A preset by exact slug: own keys only, so "toString" or "__proto__" is unknown, not an Object.prototype member. */
const ownPreset = (slug: string): FanOutPreset | undefined =>
  Object.hasOwn(FAN_OUT_PRESETS, slug) ? FAN_OUT_PRESETS[slug] : undefined;

/**
 * For a fan_out swarm whose preset has no shell (`metadata.preset`, set by `fanOutSwarmInput`): one line saying so and
 * naming `camelrun/shell`, so an item that answers "I cannot run commands" is explained in the task's status instead
 * of reading as a success. Nothing is switched or rerun. Other swarms (a definition, REST): undefined.
 */
export function fanOutWorkerNote(metadata: Record<string, unknown> | null | undefined): string | undefined {
  if (metadata?.source !== "fan_out" || typeof metadata.preset !== "string") return undefined;
  const preset = ownPreset(metadata.preset);
  if (!preset || preset.builtins.includes("bash")) return undefined;
  return `${preset.slug} workers have no shell and cannot run commands; if an item needs one, run it again with fan_out preset "camelrun/shell".`;
}

export function getFanOutPreset(raw: string): FanOutPreset {
  const slug = raw.trim();
  const preset = ownPreset(slug) ?? ownPreset(`camelrun/${slug}`);
  if (preset) return preset;
  if (slug === "camelrun/coder" || slug === "coder") {
    throw apiError("preset_unsupported", "fan_out does not run the coder preset yet (each worker would need its own clone and branch); use preset camelrun/shell to run commands per item, delegate_task for one coding task that becomes a pull request, or a definition of your own");
  }
  throw apiError("preset_not_found", `Unknown fan_out preset '${slug.slice(0, 80)}'. Presets: ${Object.keys(FAN_OUT_PRESETS).join(", ")}; or pass definition`);
}

export interface FanOutArgs {
  prompt: string;
  items?: unknown[];
  inputs?: unknown[];
  preset?: string;
  definition?: string;
  model?: string;
  repo?: string;
  concurrency?: number;
  budgetUsd?: number;
  itemBudgetUsd?: number;
  outputSchema?: Record<string, unknown>;
  notify?: { webhook: string };
  requestId?: string;
  timeoutSeconds?: number;
}

const itemText = (item: unknown): string => (typeof item === "string" ? item : JSON.stringify(item));

/**
 * One item's prompt: the template with every `{{item}}` replaced, or the item appended after a blank line. Replaced by a
 * function, so `$&`, `$$`, `` $` `` and `$'` in an item stay literal (and cannot grow the prompt past `renderedLength`).
 */
export function renderItemPrompt(template: string, item: unknown): string {
  const text = itemText(item);
  return template.includes(ITEM_PLACEHOLDER) ? template.replaceAll(ITEM_PLACEHOLDER, () => text) : `${template}\n\n${text}`;
}

/** A rendered prompt's length, computed without building it. */
function renderedLength(template: string, placeholders: number, text: string): number {
  return placeholders > 0
    ? template.length - placeholders * ITEM_PLACEHOLDER.length + placeholders * text.length
    : template.length + 2 + text.length;
}

/**
 * The `POST /v2/swarms` body for a `fan_out` call (the core validates the rest: budgets, schemas, targets, notify).
 * Returns the effective budget too, for the result.
 */
export function fanOutSwarmInput(args: FanOutArgs): { input: SwarmCreateInput; budgetUsd: number; concurrency: number; preset: string | null } {
  if (args.items !== undefined && args.inputs !== undefined) {
    throw apiError("invalid_request", "Give items or inputs (an alias), not both");
  }
  const items = args.items ?? args.inputs;
  if (!Array.isArray(items) || items.length === 0) throw apiError("invalid_request", "items must be a non-empty array");
  if (items.length > FAN_OUT_MAX_ITEMS) {
    throw apiError("swarm_too_many_items",
      `fan_out takes at most ${FAN_OUT_MAX_ITEMS} items per call (got ${items.length}); split the list over several fan_out calls (each is its own swarm and taskId), or use POST /v2/swarms (up to 2,000)`);
  }
  const template = args.prompt.trim();
  if (!template) throw apiError("invalid_request", "prompt must be a non-empty template (use {{item}} where each item goes)");
  const placeholders = template.split(ITEM_PLACEHOLDER).length - 1;
  let total = 0;
  items.forEach((item, i) => {
    if (item === null || item === undefined || (typeof item === "string" && !item.trim())) {
      throw apiError("invalid_request", `items[${i}] is empty`);
    }
    const length = renderedLength(template, placeholders, itemText(item));
    if (length > FAN_OUT_MAX_ITEM_PROMPT_CHARS) {
      throw apiError("payload_too_large", `items[${i}]'s prompt would be ${length} characters; at most ${FAN_OUT_MAX_ITEM_PROMPT_CHARS} per item (shorten the template or the item, or use {{item}} fewer times)`);
    }
    total += length;
  });
  if (total > FAN_OUT_MAX_TOTAL_PROMPT_CHARS) {
    throw apiError("payload_too_large", `The items' prompts would total ${total} characters; at most ${FAN_OUT_MAX_TOTAL_PROMPT_CHARS} per fan_out (split the list over several calls)`);
  }
  if (args.repo !== undefined) {
    throw apiError("repo_unsupported",
      "fan_out does not take a repository yet (each worker would need its own clone, credential and branch); use delegate_task for coding work on a repository. Nothing was started.");
  }
  if (args.definition !== undefined && args.preset !== undefined) {
    throw apiError("invalid_request", "Give preset or definition, not both");
  }

  const model = args.model?.trim() || undefined;
  let target: SwarmTarget;
  let presetSlug: string | null = null;
  let presetBudget: number | undefined;
  if (args.definition !== undefined) {
    target = { definition: args.definition.trim(), ...(model ? { model } : {}) };
  } else {
    const preset = getFanOutPreset(args.preset ?? FAN_OUT_DEFAULT_PRESET);
    presetSlug = preset.slug;
    presetBudget = preset.budgetUsd;
    target = {
      config: {
        ...(model ? { model } : {}),
        builtins: [...preset.builtins],
        instructions: preset.instructions,
      },
    };
  }

  const budgetUsd = args.budgetUsd ?? presetBudget ?? FAN_OUT_DEFAULT_BUDGET_USD;
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > FAN_OUT_MAX_BUDGET_USD) {
    throw apiError("invalid_request", `budgetUsd must be more than 0 and at most ${FAN_OUT_MAX_BUDGET_USD} (default ${FAN_OUT_DEFAULT_BUDGET_USD})`);
  }
  if (args.itemBudgetUsd !== undefined && (!Number.isFinite(args.itemBudgetUsd) || args.itemBudgetUsd <= 0 || args.itemBudgetUsd > budgetUsd)) {
    throw apiError("invalid_request", "itemBudgetUsd must be more than 0 and at most budgetUsd");
  }
  const concurrency = args.concurrency ?? FAN_OUT_DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > SWARM_MAX_CONCURRENCY) {
    throw apiError("invalid_request", `concurrency must be an integer from 1 to ${SWARM_MAX_CONCURRENCY} (default ${FAN_OUT_DEFAULT_CONCURRENCY})`);
  }

  const input: SwarmCreateInput = {
    target,
    items: items.map((item) => ({ prompt: renderItemPrompt(template, item) })),
    concurrency,
    spendLimitUsd: budgetUsd,
    ...(args.itemBudgetUsd !== undefined ? { itemSpendLimitUsd: args.itemBudgetUsd } : {}),
    ...(args.outputSchema ? { outputSchema: args.outputSchema } : {}),
    ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
    ...(args.notify ? { notify: args.notify } : {}),
    ...(args.requestId ? { idempotencyKey: args.requestId } : {}),
    metadata: { source: "fan_out", ...(presetSlug ? { preset: presetSlug } : { definition: args.definition!.trim() }) },
    wait: false,
  };
  return { input, budgetUsd, concurrency, preset: presetSlug };
}
