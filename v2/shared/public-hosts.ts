import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * The deployment's public hostnames, from `PUBLIC_HOSTNAMES` (comma-separated, the first is the primary). There is no
 * built-in default: a deployment names its own (camelAI's production sets `run.camelai.com,agents.camelai.dev`).
 */
export interface PublicHostsEnv {
  PUBLIC_HOSTNAMES?: string;
}

const decodeUrl = Schema.decodeUnknownOption(Schema.URLFromString);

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

/** An origin, with any public hostname other than the primary (`PUBLIC_HOSTNAMES`) mapped to the primary. */
export function normalizeHostedOrigin(originOrUrl: string, env: PublicHostsEnv): string {
  const url = Option.getOrUndefined(decodeUrl(originOrUrl));
  if (!url) return originOrUrl.replace(/\/+$/, "");
  const hosts = publicHostnames(env);
  const host = hosts.length > 1 && hosts.includes(url.hostname) ? hosts[0]! : url.hostname;
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
}
