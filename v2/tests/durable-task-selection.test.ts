/**
 * Which engine runs a durable task (worker/src/lib/durable-task.ts): only the one DURABLE_TASK_ENGINE names, with its
 * binding, and a named 503 for everything else; never a fallback.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DURABLE_TASKS, durableTask, durableTaskEngines, registerDurableWorkflow, type DurableTaskName } from "../worker/src/lib/durable-task.ts";

const workflow = { create: async () => ({}), get: async () => ({}) };
const namespace = { idFromName: () => ({}), get: () => ({}) };
class Flow {
  async run() { return null; }
}
const TASKS = Object.keys(DURABLE_TASKS) as DurableTaskName[];
for (const name of TASKS) registerDurableWorkflow(name, Flow as never);
const every = (value: string) => Object.fromEntries(TASKS.map((name) => [name, value]));

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "no error";
};

describe("durable task engine selection", () => {
  it("runs on the engine DURABLE_TASK_ENGINE names", () => {
    assert.equal(durableTask({ DURABLE_TASK_ENGINE: "cloudflare_workflows", AGENT_DELETION_WORKFLOW: workflow }, "agent_deletion").engine, "cloudflare_workflows");
    assert.equal(durableTask({ DURABLE_TASK_ENGINE: "durable_object", DURABLE_TASK_DO: namespace }, "agent_deletion").engine, "durable_object");
    assert.equal(durableTask({ DURABLE_TASK_ENGINE: " durable_object ", DURABLE_TASK_DO: namespace }, "agent_deletion").engine, "durable_object");
  });

  it("refuses an unset or unknown engine, even when a binding is there to fall back to", () => {
    assert.equal(codeOf(() => durableTask({ AGENT_DELETION_WORKFLOW: workflow, DURABLE_TASK_DO: namespace }, "agent_deletion")), "durable_task_engine_not_selected");
    assert.equal(codeOf(() => durableTask({ DURABLE_TASK_ENGINE: "", AGENT_DELETION_WORKFLOW: workflow }, "agent_deletion")), "durable_task_engine_not_selected");
    assert.equal(codeOf(() => durableTask({ DURABLE_TASK_ENGINE: "inline", AGENT_DELETION_WORKFLOW: workflow }, "agent_deletion")), "durable_task_engine_unknown");
  });

  it("refuses an engine without its binding, and a durable_object config that binds the Workflow too", () => {
    assert.equal(codeOf(() => durableTask({ DURABLE_TASK_ENGINE: "cloudflare_workflows", DURABLE_TASK_DO: namespace }, "agent_deletion")), "workflows_not_configured");
    assert.equal(codeOf(() => durableTask({ DURABLE_TASK_ENGINE: "durable_object", AGENT_DELETION_WORKFLOW: workflow }, "agent_deletion")), "durable_task_engine_mismatch");
    assert.equal(codeOf(() => durableTask({ DURABLE_TASK_ENGINE: "durable_object" }, "agent_deletion")), "durable_task_do_not_configured");
  });

  it("reports every task's engine, or why it has none, for /v2/health/deep", () => {
    const workflowsOnlyDeletion = durableTaskEngines({ DURABLE_TASK_ENGINE: "cloudflare_workflows", AGENT_DELETION_WORKFLOW: workflow });
    assert.deepEqual(workflowsOnlyDeletion, { ...every("not_configured"), agent_deletion: "cloudflare_workflows" });
    assert.deepEqual(durableTaskEngines({ DURABLE_TASK_ENGINE: "durable_object", DURABLE_TASK_DO: namespace }), every("durable_object"));
    assert.deepEqual(durableTaskEngines({}), every("engine_not_selected"));
    assert.deepEqual(durableTaskEngines({ DURABLE_TASK_ENGINE: "x" }), every("engine_unknown"));
    assert.deepEqual(
      durableTaskEngines({ DURABLE_TASK_ENGINE: "durable_object", DURABLE_TASK_DO: namespace, OPS_ROLLUP_WORKFLOW: workflow }),
      { ...every("durable_object"), ops_rollup: "engine_mismatch" },
    );
  });
});
