import { DRAWER_PARAMS, ownsDrawers, routeFor } from "./nav";
import { navigate } from "./router";
import { lazyNamed } from "./utils";

export const drawers = {
  run: lazyNamed(() => import("@/components/obs/drawers/run"), "RunDrawer"),
  issue: lazyNamed(() => import("@/components/obs/drawers/issue"), "IssueDrawer"),
  person: lazyNamed(() => import("@/components/obs/drawers/person"), "PersonDrawer"),
  goal: lazyNamed(() => import("@/components/obs/drawers/goal"), "GoalDrawer"),
  runs: lazyNamed(() => import("@/components/obs/drawers/runs"), "RunsDrawer"),
  change: lazyNamed(() => import("@/components/obs/drawers/change"), "ChangeDrawer"),
  replay: lazyNamed(() => import("@/components/obs/drawers/replay"), "ReplayDrawer"),
};
export type DrawerKind = typeof DRAWER_PARAMS[number];

function drawerPath() {
  const path = location.pathname.slice("/console/".length).replace(/\/+$/, "");
  return ownsDrawers(routeFor(path, { preview: true })) ? path : undefined;
}

export function currentDrawer(query: URLSearchParams) {
  if (drawerPath() === undefined) return;
  for (const kind of DRAWER_PARAMS) {
    const value = query.get(kind);
    if (value) return { kind, value };
  }
}

function changeDrawer(next?: { kind: DrawerKind; value: string }) {
  const path = drawerPath();
  if (path === undefined) return;
  if (!next && history.state?.openedDrawer) {
    history.back();
    return;
  }
  const query = new URLSearchParams(location.search);
  const previous = currentDrawer(query);
  for (const kind of DRAWER_PARAMS) query.delete(kind);
  if (next) query.set(next.kind, next.value);
  const state = next ? { openedDrawer: true, previousDrawerTitle: previous && history.state?.drawerTitle } : undefined;
  navigate(path + (query.size ? "?" + query : "") + location.hash, { state, replace: !next });
}

export const openDrawer = (kind: DrawerKind, value: string) => changeDrawer({ kind, value });
export const closeDrawer = () => changeDrawer();
