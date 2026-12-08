/**
 * `POST /v2/sandbox/dockerfile`: a Dockerfile's translation into a sandbox environment, with no side effects. The
 * answer's `sandbox` is what `sandbox: { dockerfile, buildContext?, layout? }` on an agent stores (less the Dockerfile
 * itself); `unmapped` lists the lines it does not reproduce, which an agent upsert refuses unless
 * `dockerfileStrict: false`.
 */
import { ApiError } from "../types.ts";
import { dockerfileToSandbox, type DockerfileSandbox, type DockerfileUnmapped } from "./sandbox-dockerfile.ts";
import { normalizeBuildContext, normalizeSandboxEnvironment, type SandboxEnvironment } from "./sandbox-env.ts";
import { normalizeSandboxLayout } from "./sandbox-layout.ts";

export interface DockerfileTranslateResponse {
  sandbox: SandboxEnvironment | null;
  unmapped: DockerfileUnmapped[];
  /** Instructions recorded with no effect (CMD, EXPOSE, ...): the sandbox starts no service from an image. */
  ignored: DockerfileSandbox["ignored"];
  base: DockerfileSandbox["base"];
  /** Workspace-backed layout paths for the directories the Dockerfile makes (WORKDIR, COPY, mkdir), if any. */
  suggestedLayout: DockerfileSandbox["suggestedLayout"];
}

export function translateDockerfileRequest(body: unknown): DockerfileTranslateResponse {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "invalid_request", "The body must be { dockerfile, buildContext?, layout? }");
  const { dockerfile, buildContext, layout, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length) throw new ApiError(400, "invalid_request", `\`${Object.keys(rest)[0]}\` is not a field (dockerfile, buildContext, layout)`);
  if (typeof dockerfile !== "string" || !dockerfile.trim()) throw new ApiError(400, "invalid_request", "`dockerfile` must be the Dockerfile's text");
  const ctx = normalizeBuildContext(buildContext, "buildContext");
  const l = normalizeSandboxLayout(layout, "layout");
  const t = dockerfileToSandbox(dockerfile, { buildContext: ctx, layoutPaths: l ? Object.keys(l.paths) : [] });
  // The same validation an agent upsert runs (limits, package names), unmapped lines accepted.
  const stored = normalizeSandboxEnvironment({ dockerfile, buildContext: ctx, ...(l ? { layout: l } : {}), dockerfileStrict: false });
  let sandbox: SandboxEnvironment | null = null;
  if (stored) {
    const { dockerfile: _d, dockerfileStrict: _s, dockerfileUnmapped: _u, ...rest } = stored;
    sandbox = Object.keys(rest).length ? rest : null;
  }
  return { sandbox, unmapped: t.unmapped, ignored: t.ignored, base: t.base, suggestedLayout: t.suggestedLayout };
}
