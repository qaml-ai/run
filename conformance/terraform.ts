/**
 * Anthropic's Terraform provider's own acceptance tests against a local camelRun Worker.
 *
 *   node --experimental-strip-types terraform.ts <terraform-provider-anthropic checkout at the pinned tag>
 *
 * The provider's acceptance tests (`internal/services/<resource>/*_acc_test.go`, `TF_ACC=1`) create, update, import and
 * destroy real resources through the provider, in process, and fail on any plan drift. They are written to run
 * against a scratch organization; here the organization is a camelRun tenant: `ANTHROPIC_BASE_URL` is the Worker's
 * `/anthropic`, `ANTHROPIC_API_KEY` the tenant's key and `TF_ACC_ORGANIZATION_ID` the tenant's Anthropic organization
 * id. Terraform itself is the pinned, checksummed binary `v2/tests/terraform/harness.ts` downloads. Each top-level test
 * is a case: passed, failed (its error), or skipped by the test itself (unsupported, with the test's reason).
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadVendors } from "./extract.ts";
import { why } from "./lib/gotest.ts";
import { startLocalWorker } from "./lib/worker.ts";
import { gapFor, totals, writeResults, type CaseResult, type Gaps, type VendorResults } from "./run.ts";

const HERE = new URL(".", import.meta.url).pathname;

interface GoEvent {
  Action: string;
  Package?: string;
  Test?: string;
  Output?: string;
  /** Build events (`build-output`, `build-fail`) name the package here. */
  ImportPath?: string;
}

async function main() {
  const repo = process.argv[2];
  if (!repo) {
    console.error("usage: terraform.ts <terraform-provider-anthropic checkout>");
    process.exit(2);
  }
  const vendor = loadVendors().terraform!;
  const harness = (await import(pathToFileURL(join(HERE, "../v2/tests/terraform/harness.ts")).href)) as {
    terraformTools: () => Promise<{ terraform: string }>;
  };
  const { terraform } = await harness.terraformTools();
  const w = await startLocalWorker();
  const events: GoEvent[] = [];
  try {
    const pkgs = vendor.include.map((p) => `./${vendor.testsDir}/${p}/`);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      GOPATH: process.env.GOPATH ?? "",
      GOMODCACHE: process.env.GOMODCACHE ?? "",
      GOCACHE: process.env.GOCACHE ?? "",
      GOFLAGS: process.env.GOFLAGS ?? "",
      GOTOOLCHAIN: process.env.GOTOOLCHAIN ?? "auto",
      GOPROXY: process.env.GOPROXY ?? "",
      // Where go links each package's test binary (the whole provider, ~200 MB): scripts/sprite-test points it at the
      // run's directory on a pool sprite's local disk.
      GOTMPDIR: process.env.GOTMPDIR ?? "",
      TF_ACC: "1",
      // The organization is a throwaway tenant: the organization-level tests (webhooks) may archive what they make.
      TF_ACC_ADMIN: "1",
      TF_ACC_TERRAFORM_PATH: terraform,
      TF_IN_AUTOMATION: "1",
      CHECKPOINT_DISABLE: "1",
      ANTHROPIC_BASE_URL: `${w.origin}/anthropic`,
      ANTHROPIC_API_KEY: w.tenantKey,
      TF_ACC_ORGANIZATION_ID: w.organizationId,
    };
    // CONFORMANCE_GOTMPDIR overrides it, for a machine whose default temp directory is too small for those binaries.
    if (process.env.CONFORMANCE_GOTMPDIR) {
      mkdirSync(process.env.CONFORMANCE_GOTMPDIR, { recursive: true });
      env.GOTMPDIR = process.env.CONFORMANCE_GOTMPDIR;
    }
    for (const k of Object.keys(env)) if (env[k] === "") delete env[k];
    // One `go test` per package: a single one keeps every package's linked test binary (~200 MB each, 2.4 GB for
    // the twelve) in its work directory until it exits, which filled a pool sprite's /tmp. The build cache makes the
    // later packages' builds incremental.
    for (const pkg of pkgs) await new Promise<void>((resolve, reject) => {
      const go = spawn("go", ["test", "-json", "-count=1", "-p", "1", "-timeout", "30m", "-run", "^TestAcc", pkg], { cwd: repo, env, stdio: ["ignore", "pipe", "inherit"] });
      let buf = "";
      go.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          try {
            const ev = JSON.parse(line) as GoEvent;
            events.push(ev);
            if (!ev.Test && (ev.Action === "build-output" || ev.Action === "output") && ev.Output && !/^(ok|PASS|FAIL)\b/.test(ev.Output)) process.stdout.write(ev.Output);
            if (ev.Test && !ev.Test.includes("/") && ["run", "pass", "fail", "skip"].includes(ev.Action)) {
              process.stdout.write(`terraform ${ev.Action.padEnd(4)} ${ev.Package?.split("/").at(-1)}/${ev.Test}\n`);
            }
          } catch {
            process.stdout.write(line + "\n");
          }
        }
      });
      go.on("error", reject);
      // go test exits 1 when a test fails: the results say which.
      go.on("close", () => resolve());
    });
  } finally {
    await w.dispose();
  }

  const output = new Map<string, string[]>();
  const cases: CaseResult[] = [];
  const pkgOutput = new Map<string, string[]>();
  for (const ev of events) {
    if (ev.Action === "output" && ev.Package && !ev.Test) pkgOutput.set(ev.Package, [...(pkgOutput.get(ev.Package) ?? []), ev.Output ?? ""]);
    if (ev.Action === "build-output" && ev.ImportPath) {
      const pkg = ev.ImportPath.split(" ")[0]!.replace(/\.test$/, "");
      pkgOutput.set(pkg, [...(pkgOutput.get(pkg) ?? []), ev.Output ?? ""]);
    }
    if (!ev.Test || !ev.Package) continue;
    const pkg = ev.Package.split("/").at(-1)!;
    const top = ev.Test.split("/")[0]!;
    const key = `${pkg}/${top}`;
    if (ev.Action === "output") output.set(key, [...(output.get(key) ?? []), ev.Output ?? ""]);
    if (ev.Test.includes("/") || !["pass", "fail", "skip"].includes(ev.Action)) continue;
    const r: CaseResult = { id: key, method: ev.Test, resource: pkg, file: `${vendor.testsDir}/${pkg}`, test: ev.Test, status: "pass" };
    if (ev.Action === "fail") {
      r.status = "fail";
      r.reason = why(output.get(key) ?? []);
    } else if (ev.Action === "skip") {
      r.status = "unsupported";
      r.reason = `skipped by the test: ${why(output.get(key) ?? []).replace(/^[a-z_]+_test\.go:\d+: /, "")}`;
    }
    cases.push(r);
  }
  // Packages that failed to build or run report no test: one failing case says so.
  for (const ev of events) {
    if (ev.Action === "fail" && ev.Package && !ev.Test && !cases.some((c) => c.resource === ev.Package!.split("/").at(-1))) {
      const pkg = ev.Package.split("/").at(-1)!;
      cases.push({ id: `${pkg}/(package)`, method: "(package)", resource: pkg, file: `${vendor.testsDir}/${pkg}`, test: "(package)", status: "fail", reason: `the package did not build or run: ${why(pkgOutput.get(ev.Package) ?? [])}` });
    }
  }
  cases.sort((a, b) => a.id.localeCompare(b.id));
  const gaps = (JSON.parse(readFileSync(join(HERE, "gaps.json"), "utf8")) as Gaps).terraform ?? [];
  for (const c of cases) {
    const gap = c.status === "fail" ? gapFor(gaps, c) : undefined;
    if (gap && gap.kind !== "vendor-rejects") {
      c.status = "unsupported";
      c.reason = `${gap.kind === "harness" ? "not testable here: " : ""}${gap.reason} (${c.reason})`;
    }
  }
  // The full output of each failed test, for reading (not committed).
  const failed = cases.filter((c) => c.status === "fail").map((c) => `===== ${c.id}\n${(output.get(c.id) ?? []).join("")}`);
  writeFileSync(join(HERE, ".vendor", "terraform-failures.log"), failed.join("\n"));
  if (!cases.length) throw new Error("go test reported no acceptance tests");
  const byResource: Record<string, CaseResult[]> = {};
  for (const c of cases) (byResource[c.resource] ??= []).push(c);
  const result: VendorResults = {
    label: vendor.label,
    sdk: vendor.sdk,
    version: vendor.version,
    tag: vendor.tag,
    commit: vendor.commit,
    totals: totals(cases),
    resources: Object.fromEntries(Object.entries(byResource).sort(([x], [y]) => x.localeCompare(y)).map(([k, rs]) => [k, totals(rs)])),
    cases,
  };
  const t = result.totals;
  console.log(`${vendor.label} (${vendor.sdk} ${vendor.version}): ${t.pass}/${t.total} pass (${t.percent}%), ${t.fail} fail, ${t.unsupported} unsupported`);
  writeResults({ terraform: result });
  console.log("wrote conformance/results.json (terraform)");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
