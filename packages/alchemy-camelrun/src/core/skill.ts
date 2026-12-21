// A skill: a `SKILL.md` and reference files agents read on demand (`PUT /v2/skills/:slug`). Like `camelrun_skill`:
// a new slug replaces it, everything else is an in-place upsert.

import type { SkillRecord, SkillSummary, SkillUpsertInput } from "@camelai/run";
import { type Change, type Client, deleteIgnoringNotFound, orNotFound } from "./api.ts";

export interface SkillInput extends SkillUpsertInput {
  /** `^[a-z0-9][a-z0-9/_-]{0,127}$`, flat (`sql-storage`) or namespaced (`camel-bots/sql-storage`). */
  slug: string;
}

export interface SkillState {
  slug: string;
  name: string;
  description: string;
  tags: string[];
  /** Increments when the content changes. */
  version: number;
  contentHash: string;
  createdAt: number;
  updatedAt: number;
}

export function skillChange(olds: SkillInput | undefined, news: SkillInput): Change {
  return olds !== undefined && olds.slug !== news.slug ? "replace" : "update";
}

function toState(s: SkillSummary | SkillRecord): SkillState {
  return {
    slug: s.slug,
    name: s.name,
    description: s.description,
    tags: s.tags,
    version: s.version,
    contentHash: s.contentHash,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export async function reconcileSkill(client: Client, input: SkillInput, _output: SkillState | undefined): Promise<SkillState> {
  const { slug, ...content } = input;
  return toState(await client.skills.upsert(slug, content));
}

export async function readSkill(
  client: Client,
  slug: string,
  output: SkillState | undefined,
): Promise<{ state: SkillState; owned: boolean } | undefined> {
  const found = await orNotFound(client.skills.get(output?.slug ?? slug));
  return found ? { state: toState(found), owned: output !== undefined } : undefined;
}

export async function deleteSkill(client: Client, state: SkillState): Promise<void> {
  await deleteIgnoringNotFound(() => client.skills.delete(state.slug));
}
