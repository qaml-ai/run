/**
 * The deployment's public hostnames, from `PUBLIC_HOSTNAMES` (comma-separated, the first is the primary). There is no
 * built-in default: a deployment names its own (camelAI's production sets `run.camelai.com,agents.camelai.dev`).
 */
export interface PublicHostsEnv {
  PUBLIC_HOSTNAMES?: string;
}

/** Lowercased hostnames, primary first; empty when the setting is unset. */
export function publicHostnames(env: PublicHostsEnv): string[] {
  return (env.PUBLIC_HOSTNAMES ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** The primary public hostname (the first of `PUBLIC_HOSTNAMES`), or undefined when unset. */
export function primaryHostname(env: PublicHostsEnv): string | undefined {
  return publicHostnames(env)[0];
}

/** True for Cloudflare's `*.workers.dev` hostnames (which have no origin behind a Workers Route). */
export function isWorkersDevHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "workers.dev" || lower.endsWith(".workers.dev");
}

/** An origin, with any public hostname other than the primary (`PUBLIC_HOSTNAMES`) mapped to the primary. */
export function normalizeHostedOrigin(originOrUrl: string, env: PublicHostsEnv): string {
  try {
    const url = new URL(originOrUrl);
    const hosts = publicHostnames(env);
    const host = hosts.length > 1 && hosts.includes(url.hostname) ? hosts[0]! : url.hostname;
    return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
  } catch {
    return originOrUrl.replace(/\/+$/, "");
  }
}
