import { api } from "./api";
import { useRead } from "./request";
import type { GoalsQuery, Poll } from "./types";

export const { listGoals, getGoal } = api;
export const useGoals = (query: GoalsQuery = {}, options?: Poll) => useRead(listGoals, query, options);
export const useGoal = (slug: string, options?: Poll) => useRead(getGoal, slug, options);
