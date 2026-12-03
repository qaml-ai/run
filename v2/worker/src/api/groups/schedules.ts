import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { WorkerEnv } from "../../effect/config.ts";
import { getAgentTarget } from "../agent-target.ts";
import type { CamelRunApi } from "../contract.ts";
import { apiErrors, json, legacy, readJson, webRequest } from "../support.ts";

const { Struct, optionalKey } = Schema;
const params = { idOrKey: Schema.String };
const policyErrors = apiErrors(400, 401, 403, 404, 500, 503);
const bearerSecurity = { security: [{ bearer: [] }] };
const schedule = Struct({
  id: Schema.String, intervalSeconds: Schema.NullOr(Schema.Number), cronExpr: Schema.NullOr(Schema.String),
  timeZone: optionalKey(Schema.String), prompt: Schema.String, nextDueAt: Schema.Number, enabled: Schema.Boolean,
});
const payload = Struct({
  id: optionalKey(Schema.String), intervalSeconds: optionalKey(Schema.Number), cron: optionalKey(Schema.String),
  cronExpr: optionalKey(Schema.String), timeZone: optionalKey(Schema.String),
  runAt: optionalKey(Schema.Union([Schema.String, Schema.Number])), enabled: optionalKey(Schema.Boolean), prompt: Schema.String,
});

export const SchedulesGroup = HttpApiGroup.make("schedules").add(
  HttpApiEndpoint.post("createSchedule", "/v2/agents/:idOrKey/schedules", {
    params, payload, success: schedule.pipe(HttpApiSchema.status(201)), error: apiErrors(400, 401, 403, 404, 409, 500, 503),
    headers: { "x-tenant-id": optionalKey(Schema.String) },
  }).annotate(OpenApi.Description, "Requires a camelRun token with agent:admin. Operators can use X-Admin-Key with X-Tenant-Id.")
    .annotate(OpenApi.Override, { security: [{ bearer: [] }, { adminKey: [] }] }),
  HttpApiEndpoint.get("listSchedules", "/v2/agents/:idOrKey/schedules", {
    params, success: Struct({ schedules: Schema.Array(schedule) }), error: policyErrors,
  }).annotate(OpenApi.Description, "Requires a camelRun token with agent:read.").annotate(OpenApi.Override, bearerSecurity),
  HttpApiEndpoint.delete("deleteSchedule", "/v2/agents/:idOrKey/schedules/:scheduleId", {
    params: { ...params, scheduleId: Schema.String }, success: Struct({ deleted: Schema.Literal(true) }), error: policyErrors,
  }).annotate(OpenApi.Description, "Requires a camelRun token with agent:admin.").annotate(OpenApi.Override, bearerSecurity),
);

type AgentStub = Awaited<ReturnType<typeof getAgentTarget>>["stub"];

const scheduleRoute = Effect.fn("Schedules.route")(function*<A>(
  request: Request, idOrKey: string, operation: "read" | "admin", run: (stub: AgentStub) => Promise<A>, allowAdmin = false,
) {
  const env = yield* WorkerEnv;
  return yield* legacy(async () => {
    const { stub } = await getAgentTarget(env, request, idOrKey, operation, false, allowAdmin);
    return run(stub);
  });
});

export const schedulesHandlers = (api: typeof CamelRunApi) => HttpApiBuilder.group(api, "schedules", (handlers) => handlers
  .handleRaw("createSchedule", ({ params: { idOrKey }, request }) => {
    const raw = webRequest(request);
    return scheduleRoute(raw, idOrKey, "admin", async (stub) => {
      const body = await readJson<typeof payload.Type>(request);
      return json(await stub.createSchedule(body), 201);
    }, true);
  })
  .handle("listSchedules", ({ params: { idOrKey }, request }) =>
    scheduleRoute(webRequest(request), idOrKey, "read", async (stub) => json(await stub.listSchedules())))
  .handle("deleteSchedule", ({ params: { idOrKey, scheduleId }, request }) => {
    return scheduleRoute(webRequest(request), idOrKey, "admin", async (stub) => json(await stub.deleteSchedule(scheduleId)));
  })
);
