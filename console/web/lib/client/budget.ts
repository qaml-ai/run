import { api } from "./api";
import { useRead } from "./request";
import type { Poll } from "./types";

export const { getBudget } = api;
export const useBudget = (options?: Poll) => useRead(getBudget, undefined, options);
