import { api } from "./api";
import { useRead } from "./request";
import type { Poll } from "./types";

export const { listExperiments, getExperiment, getExperimentResults } = api;
export const useExperiments = (options?: Poll) => useRead(listExperiments, undefined, options);
export const useExperiment = (id: string, options?: Poll) => useRead(getExperiment, id, options);
export const useExperimentResults = (id: string, options?: Poll) => useRead(getExperimentResults, id, options);
