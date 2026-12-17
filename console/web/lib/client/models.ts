import { api } from "./api";
import { useRead } from "./request";
import type { ModelsQuery, Poll } from "./types";

export const { listModels } = api;
export const useModelCatalog = (query: Parameters<typeof api.modelCatalog>[0] = {}, enabled = true) =>
  useRead(api.modelCatalog, query, undefined, enabled);
export const useModels = (query: ModelsQuery = {}, options?: Poll, enabled = true) => useRead(listModels, query, options, enabled);
