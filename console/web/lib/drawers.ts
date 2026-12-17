import { navigate } from "./router";
import { lazyNamed } from "./utils";

export const drawers = {
  run: lazyNamed(() => import("@/components/obs/drawers/run"), "RunDrawer"),
  issue: lazyNamed(() => import("@/components/obs/drawers/issue"), "IssueDrawer"),
  person: lazyNamed(() => import("@/components/obs/drawers/person"), "PersonDrawer"),
  goal: lazyNamed(() => import("@/components/obs/drawers/goal"), "GoalDrawer"),
  runs: lazyNamed(() => import("@/components/obs/drawers/runs"), "RunsDrawer"),
};
export type DrawerKind = keyof typeof drawers;
const kinds = Object.keys(drawers) as DrawerKind[];

export function currentDrawer(query: URLSearchParams) {
  for (const kind of kinds) {
    const value = query.get(kind);
    if (value) return { kind, value };
  }
}

function changeDrawer(next?: { kind: DrawerKind; value: string }) {
  const query = new URLSearchParams(location.search);
  const previous = currentDrawer(query);
  for (const kind of kinds) query.delete(kind);
  if (next) query.set(next.kind, next.value);
  const path = location.pathname.slice("/console/".length);
  const state = previous && next ? { previousDrawerTitle: history.state?.drawerTitle } : undefined;
  navigate(path + (query.size ? "?" + query : "") + location.hash, { state });
}

export const openDrawer = (kind: DrawerKind, value: string) => changeDrawer({ kind, value });
export const closeDrawer = () => changeDrawer();
