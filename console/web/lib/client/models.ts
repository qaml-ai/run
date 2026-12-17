import { api } from "./api";
import { useRead } from "./request";
import type { ModelsQuery, Poll } from "./types";

export const { listModels } = api;
export const useModels = (query: ModelsQuery = {}, options?: Poll, enabled = true) => useRead(listModels, query, options, enabled);
