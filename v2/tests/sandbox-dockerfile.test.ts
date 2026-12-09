import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeSandboxEnvironment, sandboxEnvKey } from "../worker/src/lib/sandbox-env.ts";
import { dockerfileToSandbox, parseDockerfile, sandboxFromTranslation, splitAnd, translateDockerfile } from "../worker/src/lib/sandbox-dockerfile.ts";
import { translateDockerfileRequest } from "../worker/src/lib/sandbox-dockerfile-api.ts";

/** Dockerfile to sandbox environment: what maps, what is reported as unsupported, and that the result is a valid `sandbox`. */

describe("parseDockerfile", () => {
  it("joins continuations, drops comments, keeps heredoc bodies", () => {
    const ins = parseDockerfile(
      ["# c", "FROM python:3.12-slim", "RUN apt-get update \\", "  # inline comment", "  && apt-get install -y curl", "", "RUN python - <<'PY'", "print(1)", "PY", "ENV A=b"].join("\n"),
    );
    assert.deepEqual(ins.map((i) => i.op), ["FROM", "RUN", "RUN", "ENV"]);
    assert.equal(ins[1]!.line, 3);
    assert.match(ins[1]!.args, /apt-get install -y curl/);
    assert.match(ins[2]!.args, /print\(1\)\nPY$/);
  });
  it("splits on && outside quotes", () => {
    assert.deepEqual(splitAnd(`echo "a && b" && ls && 'x&&y'`), [`echo "a && b"`, "ls", "'x&&y'"]);
  });
});

describe("translateDockerfile", () => {
  const text = [
    "FROM python:3.11-slim@sha256:abc",
    "ARG V=2",
    "ENV LANG_X=en PATH=/opt/venv/bin:$PATH TOOL_DIR=/opt/tool-$V",
    "WORKDIR /app",
    "RUN apt-get update && apt-get install -y --no-install-recommends git=1:2.47.2-1 jq && rm -rf /var/lib/apt/lists/*",
    "RUN pip install --no-cache-dir numpy==2.0.0 requests",
    "RUN npm install -g typescript@5.4.0",
    "COPY --from=ghcr.io/astral-sh/uv:0.9.7 /uv /tmp/uv",
    "COPY data/ /app/data/",
    "COPY pyproject.toml uv.lock /tmp/deps/",
    "RUN cd /tmp/deps && /tmp/uv sync --locked && mkdir -p /app/out",
    "RUN make -C /opt/src install",
    "EXPOSE 8080",
    "CMD [\"bash\"]",
  ].join("\n");
  const t = translateDockerfile(text);

  it("records the base and judges its family", () => {
    assert.equal(t.base.image, "python");
    assert.equal(t.base.tag, "3.11-slim");
    assert.equal(t.base.digest, "sha256:abc");
    assert.equal(t.base.family, "debian");
    assert.equal(translateDockerfile("FROM ubuntu:24.04").base.family, "ubuntu");
    assert.equal(translateDockerfile("FROM fedora:42").base.family, "fedora");
    assert.equal(translateDockerfile("FROM nvidia/cuda:12.6.3-cudnn-runtime-ubuntu24.04").base.family, "cuda");
    assert.equal(translateDockerfile("FROM mambaorg/micromamba:1.5").base.family, "conda");
  });
  it("maps apt, pip and npm installs to packages", () => {
    assert.deepEqual(t.packages.system, ["git=1:2.47.2-1", "jq"]);
    assert.deepEqual(t.packages.pip, ["numpy==2.0.0", "requests"]);
    assert.deepEqual(t.packages.npm, ["typescript@5.4.0"]);
  });
  it("keeps what it cannot map as ordered setup steps with their WORKDIR", () => {
    assert.deepEqual(t.setup.map((s) => s.command), [
      "cd /tmp/deps && /tmp/uv sync --locked && mkdir -p /app/out",
      "make -C /opt/src install",
    ]);
    assert.ok(t.setup.every((s) => s.cwd === "/app"));
  });
  it("resolves ENV with ARG defaults and records copies with their destinations", () => {
    assert.equal(t.env.TOOL_DIR, "/opt/tool-2");
    assert.equal(t.workdir, "/app");
    assert.deepEqual(t.copies.map((c) => [c.srcs, c.destAbs]), [[["data/"], "/app/data/"], [["pyproject.toml", "uv.lock"], "/tmp/deps/"]]);
    assert.ok(t.dirs.includes("/app") && t.dirs.includes("/app/data") && t.dirs.includes("/app/out"));
    assert.ok(!t.dirs.includes("/tmp/deps"));
  });
  it("treats the uv image copy as satisfied and ignores service instructions", () => {
    assert.ok(t.ignored.some((i) => i.instruction === "COPY" && /uv/.test(i.args)));
    assert.deepEqual(t.ignored.map((i) => i.instruction).filter((i) => i !== "COPY"), ["EXPOSE", "CMD"]);
    assert.deepEqual(t.unsupported, []);
  });
  it("reports what does not map, with the line", () => {
    const u = translateDockerfile(
      ["FROM debian:12-slim", "USER agent", "COPY --from=builder /x /y", "ADD https://example.com/a.tar /a", "RUN --mount=type=cache,target=/c make", "ONBUILD RUN x", "FROM scratch", "RUN apt-get install -y later"].join("\n"),
    );
    assert.deepEqual(u.unsupported.map((x) => [x.line, x.instruction]), [[2, "USER"], [3, "COPY"], [4, "ADD"], [5, "RUN"], [6, "ONBUILD"], [7, "FROM"]]);
    assert.deepEqual(u.packages.system, [], "a second stage is not translated");
    assert.equal(translateDockerfile("FROM debian:12\nUSER root").unsupported.length, 0);
  });
  it("leaves quoted or option-bearing pip installs as setup steps", () => {
    const u = translateDockerfile("FROM python:3.12\nRUN pip install 'pandas>=2'\nRUN pip install -r requirements.txt\nRUN pip install --index-url https://x/simple foo");
    assert.deepEqual(u.packages.pip, []);
    assert.equal(u.setup.length, 3);
  });
  it("leaves apt forms it cannot express as setup steps", () => {
    const u = translateDockerfile("FROM debian:12\nRUN apt-get install -y libfoo:amd64 && echo ok");
    assert.deepEqual(u.packages.system, []);
    assert.equal(u.setup[0]!.command, "apt-get install -y libfoo:amd64 && echo ok");
  });
});

describe("sandboxFromTranslation", () => {
  it("produces a definition the sandbox accepts", () => {
    const t = translateDockerfile(
      ["FROM python:3.12-slim", "ENV HOME=/root PATH=/x:$PATH KEEP=1", "RUN apt-get update && apt-get install -y jq", "RUN pip install requests", "WORKDIR /workspace/sub", "RUN echo hi"].join("\n"),
    );
    const sb = sandboxFromTranslation(t);
    assert.deepEqual(sb.env, { KEEP: "1" }, "reserved names are dropped");
    assert.deepEqual(sb.setup, [{ command: "echo hi", cwd: "/workspace/sub" }]);
    const n = normalizeSandboxEnvironment(sb);
    assert.ok(n);
    assert.deepEqual(n.packages?.pip, ["requests"]);
  });
});

const DOCKERFILE = [
  "FROM python:3.12-slim",
  "ARG VERSION=1.2",
  "ENV APP_MODE=test PATH=/opt/venv/bin:$PATH",
  "RUN apt-get update && apt-get install -y --no-install-recommends graphviz && rm -rf /var/lib/apt/lists/*",
  "RUN pip install --no-cache-dir requests==2.32.3",
  "WORKDIR /app",
  "COPY requirements.txt main.py /app/",
  "COPY conf/ /app/conf/",
  "RUN echo $VERSION > version.txt",
  "CMD [\"python\", \"main.py\"]",
].join("\n");
const CONTEXT = { "requirements.txt": "numpy\n", "main.py": "print('hi')\n", "conf/a.ini": "[a]\n", "conf/sub/b.ini": "[b]\n" };
const LAYOUT = { paths: { "/app": { source: "workspace" } }, workdir: "/app" };

describe("dockerfileToSandbox", () => {
  it("orders RUN and COPY steps, carries ARG values, and puts the build context in files", () => {
    const t = dockerfileToSandbox(DOCKERFILE, { buildContext: CONTEXT, layoutPaths: ["/app"] });
    assert.deepEqual(t.unmapped.map((u) => [u.line, u.instruction]), [[3, "ENV"]], JSON.stringify(t.unmapped));
    assert.deepEqual(t.sandbox.packages, { system: ["graphviz"], pip: ["requests==2.32.3"] });
    assert.deepEqual(t.sandbox.env, { APP_MODE: "test" });
    assert.deepEqual(t.sandbox.setup, [
      { command: "mkdir -p '/app' && cp -a '.dockerfile-context/requirements.txt' '/app/' && mkdir -p '/app' && cp -a '.dockerfile-context/main.py' '/app/'" },
      { command: "mkdir -p '/app/conf' && cp -a '.dockerfile-context/conf/.' '/app/conf/'" },
      { command: "export VERSION='1.2'; echo $VERSION > version.txt", cwd: "/app" },
    ]);
    assert.deepEqual(t.sandbox.files.map((f) => f.path).sort(), [".dockerfile-context/conf/a.ini", ".dockerfile-context/conf/sub/b.ini", ".dockerfile-context/main.py", ".dockerfile-context/requirements.txt"]);
    assert.equal(atob(t.sandbox.files.find((f) => f.path.endsWith("main.py"))!.data), "print('hi')\n");
    assert.deepEqual(t.suggestedLayout, { paths: { "/app": { source: "workspace" } }, workdir: "/app" });
  });
  it("reports with line numbers what it cannot reproduce", () => {
    const t = dockerfileToSandbox(DOCKERFILE);
    assert.deepEqual(t.unmapped.map((u) => [u.line, u.instruction]), [[3, "ENV"], [7, "COPY"], [8, "COPY"], [9, "RUN"]]);
    assert.match(t.unmapped[1]!.reason, /requirements\.txt: not in `buildContext`/);
    assert.match(t.unmapped[3]!.reason, /WORKDIR \/app.*not a sandbox layout path/);
    const root = dockerfileToSandbox("FROM alpine:3.20\nRUN apk add curl\nRUN useradd -m bob\nCOPY *.py /srv/");
    assert.deepEqual(root.unmapped.map((u) => [u.line, u.instruction]), [[1, "FROM"], [2, "RUN"], [3, "RUN"], [4, "COPY"]]);
    assert.match(root.unmapped[1]!.reason, /apk, which needs root/);
    assert.deepEqual(dockerfileToSandbox("RUN echo hi").unmapped.map((u) => u.reason), ["no FROM line: not a Dockerfile"]);
  });
  it("expands wildcard COPY/ADD sources against buildContext (Docker segment semantics)", () => {
    const df = ["FROM node:20-slim", "WORKDIR /app", "COPY app/package*.json ./", "RUN npm ci", "COPY app/ ."].join("\n");
    const ctx = {
      "app/package.json": "{\"name\":\"x\"}\n",
      "app/package-lock.json": "{\"lockfileVersion\":3}\n",
      "app/sub/package.json": "{\"nested\":true}\n",
      "app/index.html": "<html/>\n",
    };
    const t = dockerfileToSandbox(df, { buildContext: ctx, layoutPaths: ["/app"] });
    assert.deepEqual(t.unmapped, []);
    assert.equal(
      t.sandbox.setup[0]!.command,
      "mkdir -p '/app' && cp -a '.dockerfile-context/app/package-lock.json' '/app/' && mkdir -p '/app' && cp -a '.dockerfile-context/app/package.json' '/app/'",
    );
    assert.equal(t.sandbox.setup[1]!.command, "npm ci");
    assert.equal(t.sandbox.files.length, 4, "duplicate COPYs of the same file are deduplicated in files");

    // Mixed literal + unmatched wildcard succeeds (Docker idiom: optional lockfile)
    const mixed = dockerfileToSandbox("FROM node:20-slim\nWORKDIR /app\nCOPY package.json package-lock*.json ./", {
      buildContext: { "package.json": "{}" },
      layoutPaths: ["/app"],
    });
    assert.deepEqual(mixed.unmapped, []);
    assert.equal(mixed.sandbox.setup[0]!.command, "mkdir -p '/app' && cp -a '.dockerfile-context/package.json' '/app/'");

    // Wildcard matching nothing reports unmapped
    const none = dockerfileToSandbox("FROM node:20-slim\nWORKDIR /app\nCOPY nope*.json ./", {
      buildContext: { "package.json": "{}" },
      layoutPaths: ["/app"],
    });
    assert.equal(none.unmapped.length, 1);
    assert.match(none.unmapped[0]!.reason, /wildcard source matched no files/);

    // Directory glob copies each matched directory's contents
    const dirGlob = dockerfileToSandbox("FROM debian:12\nCOPY dir* /app/", {
      buildContext: { "dir1/a.txt": "1", "dir2/b.txt": "2", "other/c.txt": "3" },
      layoutPaths: ["/app"],
    });
    assert.deepEqual(dirGlob.unmapped, []);
    assert.equal(dirGlob.sandbox.files.length, 2);
  });

  it("enforces trailing-slash directory destinations for multiple COPY/ADD sources and treats '.' as a directory", () => {
    const ctx = { "a.json": "1", "b.json": "2", "only.txt": "3" };

    // Multiple literal sources without trailing slash -> unmapped
    const multiLit = dockerfileToSandbox("FROM debian:12\nCOPY a.json b.json /app/out", {
      buildContext: ctx,
      layoutPaths: ["/app"],
    });
    assert.equal(multiLit.unmapped.length, 1);
    assert.match(multiLit.unmapped[0]!.reason, /directory destination ending with '\/'/);
    assert.equal(multiLit.sandbox.setup.length, 0);

    // Single wildcard expanding to >1 matches without trailing slash -> unmapped
    const multiGlob = dockerfileToSandbox("FROM debian:12\nCOPY *.json /app/out", {
      buildContext: ctx,
      layoutPaths: ["/app"],
    });
    assert.equal(multiGlob.unmapped.length, 1);
    assert.match(multiGlob.unmapped[0]!.reason, /directory destination ending with '\/'/);
    assert.equal(multiGlob.sandbox.setup.length, 0);

    // Multiple source tokens (literal + unmatched wildcard) without trailing slash -> unmapped (Docker parse rule)
    const mixedNoSlash = dockerfileToSandbox("FROM debian:12\nCOPY a.json nope*.json /app/out", {
      buildContext: ctx,
      layoutPaths: ["/app"],
    });
    assert.equal(mixedNoSlash.unmapped.length, 1);
    assert.match(mixedNoSlash.unmapped[0]!.reason, /directory destination ending with '\/'/);

    // Single wildcard expanding to exactly 1 file without trailing slash -> renames file to dest
    const singleGlob = dockerfileToSandbox("FROM debian:12\nCOPY *.txt /app/renamed.txt", {
      buildContext: ctx,
      layoutPaths: ["/app"],
    });
    assert.deepEqual(singleGlob.unmapped, []);
    assert.equal(
      singleGlob.sandbox.setup[0]!.command,
      `mkdir -p "$(dirname '/app/renamed.txt')" && cp -a '.dockerfile-context/only.txt' '/app/renamed.txt'`,
    );

    // Implicit directory destinations '.' and '..' accept single and multiple sources as directory copies
    const dotDest = dockerfileToSandbox("FROM debian:12\nWORKDIR /app\nCOPY *.json .\nCOPY only.txt .", {
      buildContext: ctx,
      layoutPaths: ["/app"],
    });
    assert.deepEqual(dotDest.unmapped, []);
    assert.equal(
      dotDest.sandbox.setup[0]!.command,
      "mkdir -p '/app' && cp -a '.dockerfile-context/a.json' '/app/' && mkdir -p '/app' && cp -a '.dockerfile-context/b.json' '/app/'",
    );
    assert.equal(
      dotDest.sandbox.setup[1]!.command,
      "mkdir -p '/app' && cp -a '.dockerfile-context/only.txt' '/app/'",
    );
  });

  it("rejects build-context path traversal, unsafe buildContext keys, malformed globs, and ReDoS patterns", () => {
    const ctx = { "app/a.txt": "1", "root.txt": "2" };

    // Literal and wildcard traversal escaping build context
    for (const src of ["../etc/passwd", "app/../../etc/passwd", "/../etc/passwd", "../*.txt", "app/../../etc/*", "*/../root.txt"]) {
      const r = dockerfileToSandbox(`FROM debian:12\nCOPY ${src} /app/`, { buildContext: ctx, layoutPaths: ["/app"] });
      assert.equal(r.unmapped.length, 1, `expected unmapped for ${src}`);
      assert.match(r.unmapped[0]!.reason, /escapes the build context/, `expected escape reason for ${src}, got: ${r.unmapped[0]!.reason}`);
      assert.equal(r.sandbox.setup.length, 0);
    }

    // Defense-in-depth: direct call with malicious buildContext keys cannot leak them via * or . or literal
    const evilCtx = { "../escape.txt": "pwn", "/etc/passwd": "pwn", "app/ok.txt": "ok" };
    const star = dockerfileToSandbox("FROM debian:12\nCOPY . /app/", { buildContext: evilCtx, layoutPaths: ["/app"] });
    assert.deepEqual(star.unmapped, []);
    assert.deepEqual(star.sandbox.files.map((f) => f.path), [".dockerfile-context/app/ok.txt"]);
    const directEscape = dockerfileToSandbox("FROM debian:12\nCOPY ../escape.txt /app/", { buildContext: evilCtx, layoutPaths: ["/app"] });
    assert.equal(directEscape.unmapped.length, 1);
    assert.match(directEscape.unmapped[0]!.reason, /escapes the build context/);

    // Normalized in-context paths work consistently for literals and globs
    const norm = dockerfileToSandbox("FROM debian:12\nCOPY /app/a.txt ./app/../root*.txt /app/", { buildContext: ctx, layoutPaths: ["/app"] });
    assert.deepEqual(norm.unmapped, []);
    assert.deepEqual(norm.sandbox.files.map((f) => f.path).sort(), [".dockerfile-context/app/a.txt", ".dockerfile-context/root.txt"]);

    // Trailing slash on a literal source only matches directories, not regular files
    const fileAsDir = dockerfileToSandbox("FROM debian:12\nCOPY root.txt/ /app/", { buildContext: ctx, layoutPaths: ["/app"] });
    assert.equal(fileAsDir.unmapped.length, 1);
    assert.match(fileAsDir.unmapped[0]!.reason, /not in `buildContext`/);

    // Destination traversal resolves outside layout paths and is reported unmapped
    const destEscape = dockerfileToSandbox("FROM debian:12\nWORKDIR /app\nCOPY root.txt ../../etc/passwd", { buildContext: ctx, layoutPaths: ["/app"] });
    assert.equal(destEscape.unmapped.length, 1);
    assert.match(destEscape.unmapped[0]!.reason, /COPY to \/etc\/passwd: not a sandbox layout path/);

    // Malformed bracket globs (reversed range, unclosed '[') report unmapped cleanly without throwing SyntaxError,
    // while valid leading-'[' globs work and JSON-form COPY stays rejected.
    const leadingBracket = dockerfileToSandbox("FROM debian:12\nCOPY [a-z]*.txt /app/", {
      buildContext: { "alpha.txt": "1", "9.txt": "2" },
      layoutPaths: ["/app"],
    });
    assert.deepEqual(leadingBracket.unmapped, []);
    assert.deepEqual(leadingBracket.sandbox.files.map((f) => f.path), [".dockerfile-context/alpha.txt"]);
    const jsonForm = dockerfileToSandbox('FROM debian:12\nCOPY ["alpha.txt", "/app/"]', {
      buildContext: { "alpha.txt": "1" },
      layoutPaths: ["/app"],
    });
    assert.equal(jsonForm.unmapped.length, 1);
    assert.match(jsonForm.unmapped[0]!.reason, /JSON form/);
    const badRange = dockerfileToSandbox("FROM debian:12\nCOPY [z-a]*.txt /app/", { buildContext: ctx, layoutPaths: ["/app"] });
    assert.equal(badRange.unmapped.length, 1);
    assert.match(badRange.unmapped[0]!.reason, /invalid wildcard pattern/);
    const unclosed = dockerfileToSandbox("FROM debian:12\nCOPY [abc /app/", { buildContext: ctx, layoutPaths: ["/app"] });
    assert.equal(unclosed.unmapped.length, 1);
    assert.match(unclosed.unmapped[0]!.reason, /invalid wildcard pattern/);

    // Escaped glob metacharacters match literal characters (e.g. Next.js [id].tsx)
    const escaped = dockerfileToSandbox("FROM debian:12\nCOPY pages/\\[id\\].tsx /app/", {
      buildContext: { "pages/[id].tsx": "export default 1;", "pages/i.tsx": "nope" },
      layoutPaths: ["/app"],
    });
    assert.deepEqual(escaped.unmapped, []);
    assert.deepEqual(escaped.sandbox.files.map((f) => f.path), [".dockerfile-context/pages/[id].tsx"]);

    // Shell-special filenames are single-quoted and copied with cp -a (no symlink dereferencing)
    const special = dockerfileToSandbox("FROM debian:12\nCOPY 'a$(id) b.txt' /app/", {
      buildContext: { "a$(id) b.txt": "safe" },
      layoutPaths: ["/app"],
    });
    assert.deepEqual(special.unmapped, []);
    assert.equal(special.sandbox.setup[0]!.command, "mkdir -p '/app' && cp -a '.dockerfile-context/a$(id) b.txt' '/app/'");

    // ReDoS / exponential-backtracking patterns finish in linear/polynomial time
    const t0 = performance.now();
    const redos = dockerfileToSandbox(
      "FROM debian:12\nCOPY *a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b /app/\nCOPY **/**/**/**/**/**/**/**/**/**/**/**/**/**/nope /app/",
      {
        buildContext: {
          ["a".repeat(40) + "c"]: "x",
          "a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t": "y",
        },
        layoutPaths: ["/app"],
      },
    );
    assert.ok(performance.now() - t0 < 500, "glob matching must not suffer exponential backtracking");
    assert.equal(redos.unmapped.length, 2);
  });

  it("honors .dockerignore in buildContext for COPY/ADD globs, directories, and literals", () => {
    const ctx = {
      ".dockerignore": [
        "# Ignore logs at root, keep important.log",
        "*.log",
        "!important.log",
        "",
        "secrets/",
        "!secrets/public.txt",
        ".dockerignore",
      ].join("\n"),
      "app.py": "print(1)\n",
      "debug.log": "secret\n",
      "important.log": "keep\n",
      "sub/nested.log": "nested stays (root-anchored *.log)\n",
      "secrets/private.key": "PRIVATE\n",
      "secrets/public.txt": "PUBLIC\n",
    };

    // COPY . excludes ignored files and .dockerignore itself, keeps negated files and non-root matches
    const copyAll = dockerfileToSandbox("FROM python:3.12-slim\nWORKDIR /app\nCOPY . /app/", {
      buildContext: ctx,
      layoutPaths: ["/app"],
    });
    assert.deepEqual(copyAll.unmapped, []);
    assert.deepEqual(copyAll.sandbox.files.map((f) => f.path).sort(), [
      ".dockerfile-context/app.py",
      ".dockerfile-context/important.log",
      ".dockerfile-context/secrets/public.txt",
      ".dockerfile-context/sub/nested.log",
    ]);

    // Wildcard COPY only sees non-ignored matches
    const copyLogs = dockerfileToSandbox("FROM python:3.12-slim\nCOPY *.log /app/", {
      buildContext: ctx,
      layoutPaths: ["/app"],
    });
    assert.deepEqual(copyLogs.unmapped, []);
    assert.deepEqual(copyLogs.sandbox.files.map((f) => f.path), [".dockerfile-context/important.log"]);

    // Explicit COPY of an ignored file reports unmapped (excluded by .dockerignore)
    const copyIgnored = dockerfileToSandbox("FROM python:3.12-slim\nCOPY secrets/private.key /app/", {
      buildContext: ctx,
      layoutPaths: ["/app"],
    });
    assert.equal(copyIgnored.unmapped.length, 1);
    assert.match(copyIgnored.unmapped[0]!.reason, /\.dockerignore/);

    // Wildcard matching only ignored files reports unmapped
    const copyOnlyIgnored = dockerfileToSandbox("FROM python:3.12-slim\nCOPY secrets/*.key /app/", {
      buildContext: ctx,
      layoutPaths: ["/app"],
    });
    assert.equal(copyOnlyIgnored.unmapped.length, 1);
    assert.match(copyOnlyIgnored.unmapped[0]!.reason, /wildcard source matched no files/);

    // Exclude-all + allowlist pattern (** + !app/**)
    const allowlist = dockerfileToSandbox("FROM debian:12\nCOPY . /app/", {
      buildContext: {
        ".dockerignore": "**\n!package.json\n!src/**\n",
        "package.json": "{}",
        "src/index.ts": "export {};",
        "README.md": "ignore",
      },
      layoutPaths: ["/app"],
    });
    assert.deepEqual(allowlist.unmapped, []);
    assert.deepEqual(allowlist.sandbox.files.map((f) => f.path).sort(), [
      ".dockerfile-context/package.json",
      ".dockerfile-context/src/index.ts",
    ]);

    // Round-trip through normalizeSandboxEnvironment stays identical
    const stored = normalizeSandboxEnvironment({
      dockerfile: "FROM python:3.12-slim\nWORKDIR /app\nCOPY . /app/",
      buildContext: ctx,
      layout: LAYOUT,
    })!;
    assert.deepEqual(normalizeSandboxEnvironment(JSON.parse(JSON.stringify(stored))), stored);
  });
});

describe("sandbox.dockerfile", () => {
  const bad = (fn: () => unknown, code: string, re: RegExp) =>
    assert.throws(fn, (e: Error & { status?: number; code?: string }) => e.status === 400 && e.code === code && re.test(e.message));
  const DF = DOCKERFILE.replace("ENV APP_MODE=test PATH=/opt/venv/bin:$PATH", "ENV APP_MODE=test");

  it("stores the translation and the Dockerfile; refuses unmapped lines unless dockerfileStrict is false", async () => {
    bad(() => normalizeSandboxEnvironment({ dockerfile: DF, layout: LAYOUT }), "dockerfile_unmapped", /line 7 COPY.*line 8 COPY/);
    const env = normalizeSandboxEnvironment({ dockerfile: DF, buildContext: CONTEXT, layout: LAYOUT })!;
    assert.equal(env.dockerfile, DF);
    assert.deepEqual(env.packages, { system: ["graphviz"], pip: ["requests==2.32.3"] });
    assert.equal(env.setup!.length, 3);
    assert.equal(env.files!.length, 4);
    assert.deepEqual(env.layout, LAYOUT);
    assert.equal(env.dockerfileUnmapped, undefined);
    assert.equal(env.dockerfileStrict, undefined);
    // Accepting the unmapped lines keeps them on the stored environment.
    const loose = normalizeSandboxEnvironment({ dockerfile: DF, dockerfileStrict: false })!;
    assert.equal(loose.dockerfileStrict, false);
    assert.deepEqual(loose.dockerfileUnmapped!.map((u) => u.line), [7, 8, 9]);

    // A GET's sandbox sent back unchanged is the same environment (the build context comes back from `files`).
    assert.deepEqual(normalizeSandboxEnvironment(JSON.parse(JSON.stringify(env))), env);
    assert.deepEqual(normalizeSandboxEnvironment(JSON.parse(JSON.stringify(loose))), loose);
    // env beside the Dockerfile wins over its ENV; packages or setup that are not its translation are refused.
    assert.deepEqual(normalizeSandboxEnvironment({ dockerfile: DF, buildContext: CONTEXT, layout: LAYOUT, env: { APP_MODE: "prod", EXTRA: "1" } })!.env, { APP_MODE: "prod", EXTRA: "1" });
    bad(() => normalizeSandboxEnvironment({ dockerfile: DF, buildContext: CONTEXT, layout: LAYOUT, packages: { pip: ["flask"] } }), "invalid_request", /set it in the Dockerfile/);
    bad(() => normalizeSandboxEnvironment({ dockerfile: DF, buildContext: CONTEXT, layout: LAYOUT, setup: ["echo extra"] }), "invalid_request", /set it in the Dockerfile/);
    bad(() => normalizeSandboxEnvironment({ dockerfile: "" }), "invalid_request", /dockerfile/);
    bad(() => normalizeSandboxEnvironment({ buildContext: CONTEXT }), "invalid_request", /goes with/);
    bad(() => normalizeSandboxEnvironment({ dockerfile: DF, buildContext: { "../x": "y" } }), "invalid_request", /buildContext/);

    // The environment's identity follows the Dockerfile: a changed line (even one that translates the same) is a new
    // environment, and so is a changed context file.
    const key = await sandboxEnvKey(env, null);
    const comment = normalizeSandboxEnvironment({ dockerfile: DF + "\n# rebuilt", buildContext: CONTEXT, layout: LAYOUT })!;
    const ctx2 = normalizeSandboxEnvironment({ dockerfile: DF, buildContext: { ...CONTEXT, "main.py": "print(2)\n" }, layout: LAYOUT })!;
    assert.notEqual(await sandboxEnvKey(comment, null), key);
    assert.notEqual(await sandboxEnvKey(ctx2, null), key);
    assert.equal(await sandboxEnvKey(normalizeSandboxEnvironment(JSON.parse(JSON.stringify(env)))!, null), key);
  });

  it("POST /v2/sandbox/dockerfile answers the translation with nothing stored", () => {
    const res = translateDockerfileRequest({ dockerfile: DF, buildContext: CONTEXT, layout: LAYOUT });
    assert.deepEqual(res.unmapped, []);
    assert.equal(res.sandbox!.dockerfile, undefined);
    assert.deepEqual(res.sandbox!.packages, { system: ["graphviz"], pip: ["requests==2.32.3"] });
    assert.equal(res.base.image, "python");
    assert.deepEqual(res.ignored.map((i) => i.instruction), ["CMD"]);
    const bare = translateDockerfileRequest({ dockerfile: DF });
    assert.deepEqual(bare.unmapped.map((u) => u.line), [7, 8, 9]);
    assert.ok(bare.sandbox?.packages);
    assert.throws(() => translateDockerfileRequest({ dockerfile: DF, image: "x" }), /not a field/);
    assert.throws(() => translateDockerfileRequest({}), /dockerfile/);
  });
});
