import { API, detail, withQuery } from "./paths";
import { request, useRead } from "./request";
import type { Goal, GoalsQuery, Poll } from "./types";
import type * as Wire from "./wire";

const goal = ({ agent, ...row }: Wire.GoalRow): Goal => ({ ...row, session: agent });

export async function listGoals({ session, enabled }: GoalsQuery = {}, signal?: AbortSignal) {
  const query: Wire.GoalsQuery = { agent: session, enabled };
  const { goals } = await request<Wire.Goals>(withQuery(API.goals, query), signal);
  return goals.map(goal);
}
export const useGoals = (query: GoalsQuery = {}, options?: Poll) => useRead(listGoals, query, options);
export async function getGoal(slug: string, signal?: AbortSignal) {
  return goal(await request<Wire.GoalRow>(detail(API.goals, slug), signal));
}
export const useGoal = (slug: string, options?: Poll) => useRead(getGoal, slug, options);
