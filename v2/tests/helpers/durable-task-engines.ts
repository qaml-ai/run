/**
 * Test config for each durable-task engine (worker/src/lib/durable-task.ts): what a Worker binds to run its durable
 * tasks on Cloudflare Workflows (Miniflare's engine) or on the durable_object engine (DurableTaskDO, no Workflows).
 */
export const DURABLE_TASK_ENGINES = ["cloudflare_workflows", "durable_object"] as const;
export type DurableTaskEngine = (typeof DURABLE_TASK_ENGINES)[number];

export interface WorkflowBinding { name: string; binding: string; class_name: string }

export function durableTaskConfig(engine: DurableTaskEngine, workflows: WorkflowBinding[]): {
  vars: { DURABLE_TASK_ENGINE: DurableTaskEngine };
  workflows: WorkflowBinding[];
  durableObjects: Array<{ name: string; class_name: string }>;
  sqliteClasses: string[];
} {
  return engine === "cloudflare_workflows"
    ? { vars: { DURABLE_TASK_ENGINE: engine }, workflows, durableObjects: [], sqliteClasses: [] }
    : {
        vars: { DURABLE_TASK_ENGINE: engine },
        workflows: [],
        durableObjects: [{ name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" }],
        sqliteClasses: ["DurableTaskDO"],
      };
}
