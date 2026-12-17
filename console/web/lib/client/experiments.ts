import { API, detail, experimentResults } from "./paths";
import { request, useRead } from "./request";
import type { Experiment, ExperimentDetail, ExperimentResults, Poll } from "./types";
import type * as Wire from "./wire";

export async function listExperiments(_query?: undefined, signal?: AbortSignal): Promise<Experiment[]> {
  const { experiments } = await request<Wire.Experiments>(API.experiments, signal);
  return experiments.map(({ agentId, agentKey, ...row }) => ({ ...row, sessionId: agentId, sessionKey: agentKey }));
}
export const useExperiments = (options?: Poll) => useRead(listExperiments, undefined, options);

export async function getExperiment(id: string, signal?: AbortSignal): Promise<ExperimentDetail> {
  const { agentId, agentKey, ...row } = await request<Wire.Experiment>(detail(API.experiments, id), signal);
  return { ...row, sessionId: agentId, sessionKey: agentKey };
}
export const useExperiment = (id: string, options?: Poll) => useRead(getExperiment, id, options);

export async function getExperimentResults(id: string, signal?: AbortSignal): Promise<ExperimentResults> {
  return request<Wire.ExperimentResults>(experimentResults(id), signal);
}
export const useExperimentResults = (id: string, options?: Poll) => useRead(getExperimentResults, id, options);
