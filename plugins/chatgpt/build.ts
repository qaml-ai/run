import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import Ajv2020 from "ajv/dist/2020.js";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { FileSystem } from "effect/FileSystem";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

/**
 * The camelRun plugin for ChatGPT and Codex: check plugin/ against the Agent Plugins schemas (schemas/, copied from
 * https://agent-plugins.org/schemas/1.0.0/) and the limits of OpenAI's directory submission
 * (https://developers.openai.com/plugins/deploy/submission-errors), then zip it for the Plugins dashboard.
 *
 *   node --experimental-strip-types plugins/chatgpt/build.ts          # writes plugins/chatgpt/dist/camelrun-<version>.zip
 *   node --experimental-strip-types plugins/chatgpt/build.ts --check  # checks only
 *
 * Errors stop the build. Warnings name what the dashboard still needs before the plugin can be submitted for review.
 */
const here = fileURLToPath(new URL(".", import.meta.url));
export const PLUGIN_ROOT = join(here, "plugin");

const CATEGORIES = ["Productivity", "Creativity", "Developer Tools", "Business & Operations", "Data & Analytics", "Communication", "Education & Research", "Security", "Finance", "Healthcare", "Travel", "Entertainment", "Other"] as const;
const SUBMISSION_URLS = ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"] as const;
const ICONS = ["logo", "logoDark", "composerIcon", "composerIconDark"] as const;
const AI_PLATFORMS = /\b(?:ChatGPT|GPT-?\w*|OpenAI|Codex|Claude|Anthropic|Gemini|Copilot|Llama|Mistral|Grok)\b/i;
const MODEL_ID = /\b(?:openai|anthropic|openrouter|google)\/[\w.-]+|\b(?:gpt|claude|gemini)-[\w.-]+/i;
/** API tokens, OAuth tokens and the like: none may be in the ZIP. */
const SECRET = /\b(?:art|aro|arr|arc|sk|rk)_(?:live_|test_)?[A-Za-z0-9_-]{16,}/;

const boundedText = (max: number) => Schema.String.check(Schema.isMaxLength(max), Schema.isPattern(/\S/));
const oneLine = (max: number) => boundedText(max).check(Schema.makeFilter((value: string) => !/[\n\r\t\u2028\u2029]/.test(value)));
const matches = (pattern: RegExp) => Schema.is(Schema.String.check(Schema.isPattern(pattern)));
const isName = matches(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const isVersion = matches(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
const isColor = matches(/^#[0-9A-Fa-f]{6}$/);
const isDescription = Schema.is(boundedText(1024));
const isLongDescription = Schema.is(boundedText(4000));
const isTitle = Schema.is(oneLine(30));
const isDeveloperName = Schema.is(oneLine(80));
const isAuthorName = Schema.is(oneLine(120));
const isCategory = Schema.is(Schema.Literals(CATEGORIES));
const isCapabilityList = Schema.is(Schema.Array(oneLine(120)).check(Schema.isMaxLength(20)));
const isSkillDescription = Schema.is(Schema.String.check(Schema.isMaxLength(1024)));
const Https = Schema.String.check(Schema.isMaxLength(1024), Schema.makeFilter((value: string) => {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username;
}));
const https = Schema.is(Https);
const Prompt = oneLine(128).check(Schema.makeFilter((value: string) => !value.includes("@")));
const validPrompts = Schema.is(Schema.Union([Prompt, Schema.Array(Prompt).check(
  Schema.isMaxLength(3),
  Schema.makeFilter((prompts: readonly string[]) => new Set(prompts.map(prompt => prompt.trim().toLowerCase().replace(/\s+/g, " "))).size === prompts.length),
)]));
const remoteMcp = Schema.is(Schema.Tuple([Schema.Struct({ type: Schema.Literal("streamable-http"), url: Https })]));
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const record = (value: unknown): Readonly<Record<string, unknown>> => isRecord(value) ? value : {};
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

class InvalidPluginJson extends Schema.TaggedError<InvalidPluginJson>()("InvalidPluginJson", { path: Schema.String }) {}

const readJson = (path: string) => Effect.suspend(() =>
  decodeJson(readFileSync(path, "utf8")).pipe(Effect.mapError(() => new InvalidPluginJson({ path }))));

/** WCAG contrast of two #RRGGBB colors. */
function contrast(a: string, b: string) {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** A PNG's width and height, from its IHDR chunk. */
function pngSize(file: string) {
  const bytes = readFileSync(file);
  if (bytes.subarray(1, 4).toString("latin1") !== "PNG") return undefined;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]);
}

const validatePackage = Effect.fn("ChatGptPlugin.validate")(function* (root: string) {
  const errors: string[] = [], warnings: string[] = [];
  const pluginJson = yield* readJson(join(root, "plugin.json"));
  const mcpJson = yield* readJson(join(root, "mcp.json"));

  // Keep the upstream JSON schemas authoritative for the Agent Plugins format.
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  for (const [name, document] of [["plugin", pluginJson], ["mcp", mcpJson]] as const) {
    const path = join(here, "schemas", `${name}.schema.json`);
    const schema = yield* readJson(path);
    if (!isRecord(schema)) return yield* new InvalidPluginJson({ path });
    const check = ajv.compile(schema);
    if (!check(document)) errors.push(...check.errors!.map(error => `${name}.json${error.instancePath}: ${error.message}`));
  }

  const manifest = record(pluginJson);
  if (!isName(manifest.name)) errors.push("name: at most 64 letters, digits, _ and -");
  if (!isVersion(manifest.version)) errors.push("version: a semantic version");
  if (!isDescription(manifest.description)) errors.push("description: 1 to 1024 characters");
  if (!isAuthorName(record(manifest.author).name)) errors.push("author.name: required");

  const openai = record(record(manifest.extensions)["com.openai"]);
  const ui = record(openai.interface);
  if (!isTitle(ui.displayName)) errors.push("interface.displayName: one line, at most 30 characters");
  if (!isTitle(ui.shortDescription)) errors.push("interface.shortDescription: one line, at most 30 characters");
  if (!isLongDescription(ui.longDescription)) errors.push("interface.longDescription: 1 to 4000 characters");
  if (!isDeveloperName(ui.developerName)) errors.push("interface.developerName: one line, at most 80 characters");
  // The directory rejects a name or description that mentions an AI assistant, model or platform, ChatGPT included.
  for (const [field, value] of [["description", manifest.description], ["interface.displayName", ui.displayName], ["interface.shortDescription", ui.shortDescription], ["interface.longDescription", ui.longDescription]]) {
    const platform = AI_PLATFORMS.exec(String(value ?? ""));
    if (platform) errors.push(`${field}: names an AI assistant, model or platform (${platform[0]})`);
  }
  if (!isCategory(ui.category)) errors.push(`interface.category: one of ${CATEGORIES.join(", ")}`);
  if (!isCapabilityList(ui.capabilities)) errors.push("interface.capabilities: at most 20, each one line of at most 120 characters");
  if (!validPrompts(ui.defaultPrompt)) {
    errors.push("interface.defaultPrompt: at most 3 unique one-line prompts of at most 128 characters, without @mentions");
  }
  for (const field of SUBMISSION_URLS) {
    if (ui[field] === undefined) warnings.push(`interface.${field} is missing: required to submit an MCP plugin for review`);
    else if (!https(ui[field])) errors.push(`interface.${field}: an https URL of at most 1024 characters`);
  }
  for (const [field, against] of [["brandColor", "#FFFFFF"], ["brandColorDark", "#212121"]] as const) {
    const color = ui[field];
    if (color === undefined) continue;
    if (!isColor(color)) errors.push(`interface.${field}: #RRGGBB`);
    else if (contrast(color, against) < 2) errors.push(`interface.${field}: at least 2:1 contrast against ${against}`);
  }
  for (const field of ICONS) {
    const path = ui[field];
    if (path === undefined) { if (field === "logo" || field === "composerIcon") errors.push(`interface.${field}: required`); continue; }
    if (typeof path !== "string" || !path.startsWith("./")) { errors.push(`interface.${field}: a ./ path inside the plugin`); continue; }
    const file = resolve(root, path);
    if (relative(root, file).startsWith("..")) { errors.push(`interface.${field}: a ./ path inside the plugin`); continue; }
    if (!existsSync(file)) { errors.push(`interface.${field}: ${path} does not exist`); continue; }
    const size = pngSize(file);
    if (!path.endsWith(".png") || !size) errors.push(`interface.${field}: a PNG`);
    else if (size.width !== size.height || size.width < 48 || size.width > 4096) errors.push(`interface.${field}: square, 48 to 4096 pixels (is ${size.width}x${size.height})`);
    if (statSync(file).size > 5 * 1024 * 1024) errors.push(`interface.${field}: at most 5 MiB`);
  }

  // Skills: each a directory of skills/ with SKILL.md, whose front matter names and describes it.
  const skills = readdirSync(join(root, "skills"), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  for (const skill of skills) {
    const text = readFileSync(join(root, "skills", skill, "SKILL.md"), "utf8");
    const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
    const meta = record(front === undefined ? undefined : parseYaml(front));
    if (!meta.name || !isSkillDescription(meta.description) || !body?.trim()) errors.push(`skills/${skill}/SKILL.md: front matter with name and a description of at most 1024 characters, then instructions`);
    else if (`${manifest.name}:${meta.name}`.length > 64) errors.push(`skills/${skill}: ${manifest.name}:${meta.name} is longer than 64 characters`);
    const agent = join(root, "skills", skill, "agents", "openai.yaml");
    if (existsSync(agent)) {
      const { interface: metadata, ...rest } = record(parseYaml(readFileSync(agent, "utf8")));
      const face = record(metadata);
      if (!face.display_name || !face.short_description) errors.push(`skills/${skill}/agents/openai.yaml: interface.display_name and interface.short_description`);
      if (Object.keys(rest).some(key => key !== "policy" && key !== "dependencies")) errors.push(`skills/${skill}/agents/openai.yaml: only interface, policy and dependencies`);
    }
  }
  const onboarding = openai.onboardingSkill;
  if (onboarding && (typeof onboarding !== "string" || !existsSync(resolve(root, onboarding)))) errors.push(`onboardingSkill: ${onboarding} does not exist`);

  // One remote MCP server, over HTTPS.
  if (!remoteMcp(Object.values(record(record(mcpJson).mcpServers)))) errors.push("mcp.json: exactly one streamable-http server with an https URL");

  // Review cases: five positive, three negative, naming tools the server has.
  const review = record(openai.review);
  const hostedMcp = readFileSync(new URL("../../v2/worker/src/hosted-mcp.ts", import.meta.url), "utf8");
  const names = new Set(Array.from(hostedMcp.matchAll(/^\s*register\(\s*"([^"]+)"/gm), match => match[1]));
  const cases = record(review.test_cases);
  const positive = Array.isArray(cases.positive) ? cases.positive.map(record) : [];
  const negative = Array.isArray(cases.negative) ? cases.negative.map(record) : [];
  if (positive.length !== 5 || negative.length !== 3) errors.push(`review.test_cases: exactly 5 positive and 3 negative (has ${positive.length} and ${negative.length})`);
  for (const [index, test] of positive.entries()) {
    if (!test.description || !test.prompt || !test.tools_triggered || !test.expected_behavior) errors.push(`review.test_cases.positive[${index}]: description, prompt, tools_triggered and expected_behavior`);
    for (const name of String(test.tools_triggered ?? "").split(",").map(name => name.trim()).filter(Boolean)) {
      if (!names.has(name)) errors.push(`review.test_cases.positive[${index}]: no tool named ${name}`);
    }
  }
  for (const [index, test] of negative.entries()) if (!test.description || !test.prompt) errors.push(`review.test_cases.negative[${index}]: description and prompt`);
  // The directory's check also reads the test cases, and flags a model or provider id there as naming another AI platform.
  for (const [kind, tests] of [["positive", positive], ["negative", negative]] as const) {
    for (const [index, test] of tests.entries()) {
      const id = MODEL_ID.exec(Object.values(test).join(" "));
      if (id) errors.push(`review.test_cases.${kind}[${index}]: names a model or provider (${id[0]})`);
    }
  }
  if ("test_credentials" in review || "reviewer_instructions" in review) errors.push("review: reviewer credentials and instructions go in the dashboard, never the ZIP");
  if (!review.demo_recording_url) warnings.push("review.demo_recording_url is missing: required to submit an MCP plugin for review");
  else if (!https(review.demo_recording_url)) errors.push("review.demo_recording_url: an https URL");
  if (!record(openai.publication).release_notes) warnings.push("publication.release_notes is missing: required to submit for review");

  for (const file of files(root)) {
    if (/\.(json|md|ya?ml|txt)$/.test(file) && SECRET.test(readFileSync(file, "utf8"))) errors.push(`${relative(root, file)}: looks like it holds a token or key`);
  }
  return { errors, warnings, name: manifest.name as string, version: manifest.version as string };
});

/** Everything wrong with the package in `root` (errors), and what submission still needs (warnings). */
export const validate = (root = PLUGIN_ROOT) => Effect.runSync(validatePackage(root));

const build = Effect.gen(function* () {
  const { errors, warnings, name, version } = yield* validatePackage(PLUGIN_ROOT);
  for (const warning of warnings) yield* Console.warn(`warning: ${warning}`);
  if (errors.length) {
    for (const error of errors) yield* Console.error(`error: ${error}`);
    process.exitCode = 1;
    return;
  }
  if (process.argv.includes("--check")) return;
  const fs = yield* FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dist = join(here, "dist"), zip = join(dist, `${name}-${version}.zip`);
  yield* fs.makeDirectory(dist, { recursive: true });
  yield* fs.remove(zip, { force: true });
  // The plugin's files at the archive's root; -X leaves out extra attributes, so the ZIP is the files alone.
  const status = yield* spawner.exitCode(ChildProcess.make("zip", ["-r", "-X", "-q", zip, ".", "-x", "*.DS_Store"], {
    cwd: PLUGIN_ROOT, stdin: "inherit", stdout: "inherit", stderr: "inherit",
  }));
  if (status === 0) yield* Console.log(zip);
  process.exitCode = status;
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  NodeRuntime.runMain(build.pipe(Effect.provide(NodeServices.layer)));
}
