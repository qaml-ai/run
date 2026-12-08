import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeSandboxEnvironment } from "../worker/src/lib/sandbox-env.ts";
import { parseDockerfile, sandboxFromTranslation, splitAnd, translateDockerfile } from "../worker/src/lib/sandbox-dockerfile.ts";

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
