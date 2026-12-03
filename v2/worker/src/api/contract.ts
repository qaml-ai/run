import { HttpApi, OpenApi } from "effect/http-api";
import { ApiErrorEnvelope } from "../effect/http-api.ts";
import { AccountGroup } from "./groups/account.ts";
import { BillingGroup } from "./groups/billing.ts";
import { DefinitionsGroup } from "./groups/definitions.ts";
import { HealthGroup } from "./groups/health.ts";
import { ModelsGroup } from "./groups/models.ts";
import { ProvidersGroup } from "./groups/providers.ts";
import { ReposGroup } from "./groups/repos.ts";
import { SchedulesGroup } from "./groups/schedules.ts";
import { SkillsGroup, skillsPath, skillWildcardPath } from "./groups/skills.ts";
import { TokensGroup } from "./groups/tokens.ts";
import { UsageGroup } from "./groups/usage.ts";
import { VoiceGroup } from "./groups/voice.ts";

export const CamelRunApi = HttpApi.make("camelrun")
  .add(HealthGroup, AccountGroup, TokensGroup, ProvidersGroup, ModelsGroup, UsageGroup, BillingGroup,
    DefinitionsGroup, SkillsGroup, ReposGroup, SchedulesGroup, VoiceGroup)
  .middleware(ApiErrorEnvelope)
  .annotate(OpenApi.Title, "CamelRun API")
  .annotate(OpenApi.Version, "2")
  .annotate(OpenApi.Transform, (spec) => {
    const paths: OpenApi.OpenAPISpecPaths = spec.paths;
    paths[`${skillsPath}/{slug}`] = {
      ...paths[skillWildcardPath],
      parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" },
        description: "Skill slug. May contain multiple path segments." }],
    };
    delete paths[skillWildcardPath];
    return spec;
  });
