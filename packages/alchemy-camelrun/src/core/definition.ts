// A definition: an agent configuration sessions, channels and delegated children are made from
// (`PUT /v2/definitions/:slug`). Like `camelrun_definition`: the definition is exactly the fields set (the PUT
// replaces it), a new slug replaces it, and create never adopts.

import type { AgentDefinition, DefinitionConfig } from "@camelai/run";
import { type Change, type Client, deleteIgnoringNotFound } from "./api.ts";

export interface DefinitionInput extends DefinitionConfig {
  /** Changing it replaces the definition. */
  slug: string;
  network?: { allowedHosts: string[]; packageManagers?: boolean } | null;
  approvalRequired?: string[];
}

export interface DefinitionState {
  slug: string;
  createdAt: number | undefined;
  updatedAt: number | undefined;
}

export function definitionChange(olds: DefinitionInput | undefined, news: DefinitionInput): Change {
  return olds !== undefined && olds.slug !== news.slug ? "replace" : "update";
}

// The SDK has no `GET /v2/definitions/:slug`; the list has every definition.
async function findDefinition(client: Client, slug: string): Promise<AgentDefinition | undefined> {
  return (await client.definitions.list()).find((d) => d.slug === slug);
}

function toState(d: AgentDefinition): DefinitionState {
  return { slug: d.slug, createdAt: d.createdAt, updatedAt: d.updatedAt };
}

export async function reconcileDefinition(client: Client, input: DefinitionInput, output: DefinitionState | undefined): Promise<DefinitionState> {
  const observed = output ? await findDefinition(client, output.slug) : undefined;
  const { slug, ...config } = input;
  const saved = await client.definitions.upsert(slug, config, { createOnly: output === undefined || observed === undefined });
  return toState({ ...saved, slug: saved.slug ?? slug });
}

export async function readDefinition(
  client: Client,
  slug: string,
  output: DefinitionState | undefined,
): Promise<{ state: DefinitionState; owned: boolean } | undefined> {
  const found = await findDefinition(client, output?.slug ?? slug);
  return found ? { state: toState(found), owned: output !== undefined } : undefined;
}

export async function deleteDefinition(client: Client, state: DefinitionState): Promise<void> {
  await deleteIgnoringNotFound(() => client.definitions.delete(state.slug));
}
