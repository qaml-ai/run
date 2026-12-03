import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, type HttpServerRequest } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { WorkerEnv } from "../../effect/config.ts";
import { NotFoundError } from "../../effect/errors.ts";
import { getSkillStore, type SkillUpsertInput } from "../../skills.ts";
import { ApiError } from "../../types.ts";
import type { CamelRunApi } from "../contract.ts";
import { CamelRunAuthMiddleware, CurrentAuth } from "../middleware.ts";
import { apiErrors, json, legacy, optionalQuery, query, readJson } from "../support.ts";

export const skillsPath = "/v2/skills";
export const skillWildcardPath = "/v2/skills/*";
const fields = {
  slug: Schema.String, name: Schema.String, description: Schema.String, tags: Schema.Array(Schema.String),
  version: Schema.Number, contentHash: Schema.String, createdAt: Schema.Number, updatedAt: Schema.Number,
};
const summary = Schema.Struct({ ...fields, files: Schema.Array(Schema.String) });
const record = Schema.Struct({ ...fields, markdown: Schema.String, files: Schema.Record(Schema.String, Schema.String) });
const payload = Schema.Struct({
  markdown: Schema.String,
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

export const SkillsGroup = HttpApiGroup.make("skills").add(
  HttpApiEndpoint.get("listSkills", skillsPath, {
    query: optionalQuery("prefix", "tag"), success: Schema.Struct({ skills: Schema.Array(summary) }), error: apiErrors(500),
  }),
  HttpApiEndpoint.put("putSkill", skillWildcardPath, { payload, success: summary, error: apiErrors(400, 413, 500, 503) }),
  HttpApiEndpoint.get("getSkill", skillWildcardPath, { success: record, error: apiErrors(400, 404, 500) }),
  HttpApiEndpoint.delete("deleteSkill", skillWildcardPath, {
    success: Schema.Struct({ ok: Schema.Literal(true), deleted: Schema.Boolean }), error: apiErrors(400, 500, 503),
  }),
).middleware(CamelRunAuthMiddleware);

const skillSlug = Effect.map(HttpRouter.RouteContext, ({ params }) => {
  // FindMyWay captures the full suffix and decodes it once. Legacy skills decode that value once more.
  const raw = params["*"] ?? "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
});

export function skillsHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "skills", (group) => group
    .handle("listSkills", Effect.fn("Skills.list")(function* ({ request }: { request: HttpServerRequest.HttpServerRequest }) {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      const skills = yield* legacy(() => getSkillStore(env).listSkills(tenantId, {
        prefix: query(request, "prefix") || undefined,
        tag: query(request, "tag") || undefined,
      }));
      return json({ skills });
    }))
    .handleRaw("putSkill", Effect.fn("Skills.put")(function* ({ request }: { request: HttpServerRequest.HttpServerRequest }) {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      const slug = yield* skillSlug;
      return yield* legacy(async () => {
        const body = await readJson(request).catch(() => null) as SkillUpsertInput | null;
        if (!body || typeof body !== "object") {
          throw new ApiError(400, "invalid_request", "JSON request body is required");
        }
        return json(await getSkillStore(env).upsertSkill(tenantId, slug, body));
      });
    }))
    .handle("getSkill", Effect.fn("Skills.get")(function* () {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      const slug = yield* skillSlug;
      const skill = yield* legacy(() => getSkillStore(env).getSkill(tenantId, slug));
      if (!skill) return yield* new NotFoundError({ code: "skill_not_found", message: `Skill '${slug}' not found` });
      return json(skill);
    }))
    .handle("deleteSkill", Effect.fn("Skills.delete")(function* () {
      const env = yield* WorkerEnv;
      const { tenantId } = yield* CurrentAuth;
      const slug = yield* skillSlug;
      const { deleted } = yield* legacy(() => getSkillStore(env).deleteSkill(tenantId, slug));
      return json({ ok: true, deleted });
    })));
}
