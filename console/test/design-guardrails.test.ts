import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { expect, it } from "vitest";

/**
 * Design guardrails: patterns DESIGN.md rules out, checked on every console source file so drift fails the build.
 * The internal ops dashboard and the dither art are out of scope.
 */
const RULES: Record<string, { pattern: RegExp; why: string; applies?: (file: string) => boolean }> = {
  radix: {
    pattern: /from ["'](?:radix-ui|@radix-ui\/[^"']+)["']/g,
    why: "primitives are Base UI; import them from components/ui",
  },
  "base-ui-in-page": {
    pattern: /from ["']@base-ui\/react[^"']*["']/g,
    why: "pages use components/ui, never Base UI directly",
    applies: file => file.startsWith("web/pages/"),
  },
  asChild: {
    pattern: /\basChild\b/g,
    why: "Base UI uses render={<… />}, not asChild",
  },
  rounded: {
    pattern: /(?<![\w-])rounded(?:-(?:xl|2xl|3xl|full))?(?![\w-])/g,
    why: "everything is square; rounded-sm/md/lg follow the 0 radius token, other rounded classes don't",
  },
  palette: {
    pattern:
      /\b(?:bg|text|border|ring|fill|stroke|from|to|via|outline|decoration|divide|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/g,
    why: "colours come from the tokens in style.css, never the Tailwind palette",
  },
  "native-widget": {
    pattern: /<select\b|<datalist\b|type=["'](?:checkbox|radio)["']/g,
    why: "use the shadcn primitives (Select, ModelCombobox, Checkbox, RadioGroup), not native widgets",
    applies: file => !file.startsWith("web/components/ui/"),
  },
  "size-xs": {
    pattern: /\bsize=["']xs["']/g,
    why: "the xs control size is retired; use sm",
  },
};

/**
 * Files that still break a rule, with how many times. Redesigned pages leave this list; it must be empty before
 * the redesign ships. A count that drops below its allowance fails too, so the list only ever shrinks.
 */
const ALLOWED: Record<string, Record<string, number>> = {
};

const skipped = /^web\/pages\/(?:ops\/|admin-)|^web\/admin-main|^web\/components\/dither\//;
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });

function violations() {
  // jsdom rewrites import.meta.url, so find the console folder from this test's own path.
  const consoleDir = join(dirname(expect.getState().testPath!), "..");
  const found: Record<string, Record<string, number>> = {};
  for (const path of walk(join(consoleDir, "web"))) {
    const file = relative(consoleDir, path);
    if (!file.endsWith(".tsx") || skipped.test(file)) continue;
    const text = readFileSync(path, "utf8");
    for (const [rule, { pattern, applies }] of Object.entries(RULES)) {
      if (applies && !applies(file)) continue;
      const count = text.match(pattern)?.length ?? 0;
      if (count) (found[file] ??= {})[rule] = count;
    }
  }
  return found;
}

it("console source follows the design guardrails", () => {
  const found = violations();
  const problems: string[] = [];
  for (const file of new Set([...Object.keys(found), ...Object.keys(ALLOWED)])) {
    for (const rule of new Set([...Object.keys(found[file] ?? {}), ...Object.keys(ALLOWED[file] ?? {})])) {
      const count = found[file]?.[rule] ?? 0;
      const allowed = ALLOWED[file]?.[rule] ?? 0;
      if (count > allowed) problems.push(`${file}: ${count} × ${rule} (${RULES[rule].why})`);
      if (count < allowed) problems.push(`${file}: ${rule} is down to ${count}; lower its allowance in ALLOWED (it only shrinks)`);
    }
  }
  expect(problems).toEqual([]);
});
