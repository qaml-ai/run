import { registerHooks } from "node:module";

export function workerHooks() {
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workflows") {
        return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
      }
      if (specifier === "cloudflare:workers") {
        return {
          shortCircuit: true,
          url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}",
        };
      }
      return nextResolve(specifier, context);
    },
  });
}

export function containerHooks() {
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") {
        return {
          url: `data:text/javascript,${encodeURIComponent(`
            export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
            export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
            export class RpcTarget {}
          `)}`,
          shortCircuit: true,
        };
      }
      if (specifier === "cloudflare:workflows") {
        return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
      }
      return nextResolve(specifier, context);
    },
  });
}

export function prewarmHooks() {
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") {
        return {
          url: `data:text/javascript,${encodeURIComponent(`
            export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
            export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
            export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
            export class RpcTarget {}
            export const env = {};
          `)}`,
          shortCircuit: true,
        };
      }
      if (specifier === "cloudflare:workflows") {
        return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
      }
      return nextResolve(specifier, context);
    },
  });
}
