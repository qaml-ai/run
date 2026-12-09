/**
 * Bindings: which credentials an agent's sandbox gets, as `EgressSecretBinding`s (`lib/egress-secrets.ts`). Every
 * surface (the facades' session vaults, the native `credentials` attachments) turns its own rules into a list of
 * `{name, credentialId}` entries of one source and calls `bindingsFor`; placeholders stay stable here.
 */
import { newEgressPlaceholder, type EgressSecretBinding } from "../lib/egress-secrets.ts";
import type { CredentialRecord } from "./store.ts";

/** One variable to bind: the sandbox name and the record id of its source (`credentialId`). */
export interface BindingEntry {
  name: string;
  credentialId: string;
}

/**
 * The bindings of `source` for `entries`: an entry bound before (in `previous`, same source, name and credential)
 * keeps its placeholder, so a process that read it keeps working; a new one gets a new placeholder.
 */
export function bindingsFor(source: "cma" | "oai", entries: Iterable<BindingEntry>, previous: readonly EgressSecretBinding[] = []): EgressSecretBinding[] {
  const prev = new Map(previous.filter((b) => b.facade === source && b.kind === undefined).map((b) => [`${b.name}\n${b.credentialId}`, b.placeholder]));
  return [...entries]
    .map(({ name, credentialId }) => ({ name, placeholder: prev.get(`${name}\n${credentialId}`) ?? newEgressPlaceholder(), facade: source, credentialId }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The agent's `egressSecrets` for a facade's `bound` credentials (name → record): `bindingsFor` over them.
 */
export function egressBindingsFor(s: { prefix: "cma" | "oai" }, bound: Map<string, CredentialRecord>, previous: readonly EgressSecretBinding[] = []): EgressSecretBinding[] {
  return bindingsFor(s.prefix, [...bound].map(([name, c]) => ({ name, credentialId: c.id })), previous);
}

/** What a session records of its environment variable binding (no secret, no placeholder): name → credential id. */
export function envBindingFingerprint(bound: Map<string, CredentialRecord>): Record<string, string> {
  return Object.fromEntries([...bound].map(([name, c]) => [name, c.id]).sort(([a], [b]) => a.localeCompare(b)));
}
