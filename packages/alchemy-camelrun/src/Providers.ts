import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { type CamelRunClient, fromEnv } from "./Client.ts";
import { Definition, DefinitionProvider } from "./Definition.ts";
import { Repo, RepoProvider } from "./Repo.ts";
import { Schedule, ScheduleProvider } from "./Schedule.ts";
import { Session, SessionProvider } from "./Session.ts";
import { Skill, SkillProvider } from "./Skill.ts";
import { Token, TokenProvider } from "./Token.ts";
import { Webhook, WebhookProvider } from "./Webhook.ts";

/** Every camelRun provider, as one collection. Build it with {@link providers}. */
export class Providers extends Provider.ProviderCollection<Providers>()("CamelRun") {}

/**
 * The camelRun providers layer for a Stack's `providers`. Credentials come from `CAMELRUN_API_KEY` (and
 * `CAMELRUN_BASE_URL`) unless you pass a client layer (`CamelRun.fromClient(new CamelRun({ ... }))`).
 *
 * ```typescript
 * Alchemy.Stack("Support", { providers: CamelRun.providers(), state: Alchemy.localState() }, ...)
 * ```
 */
export const providers = (client: Layer.Layer<CamelRunClient> = fromEnv()) =>
  Layer.effect(Providers, Provider.collection([Session, Definition, Skill, Token, Webhook, Repo, Schedule])).pipe(
    Layer.provide(
      Layer.mergeAll(
        SessionProvider(),
        DefinitionProvider(),
        SkillProvider(),
        TokenProvider(),
        WebhookProvider(),
        RepoProvider(),
        ScheduleProvider(),
      ),
    ),
    Layer.provideMerge(client),
  );
