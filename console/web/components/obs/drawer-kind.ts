import { createContext, useContext } from "react";
import type { DrawerKind } from "@/lib/drawers";

// Kept apart from drawer.tsx so the host and Copy as prompt can read it without pulling the sheet into their chunks.
export const DrawerKindContext = createContext<DrawerKind | undefined>(undefined);

/** The kind of the drawer this element renders in, or undefined outside a drawer. */
export const useDrawerKind = () => useContext(DrawerKindContext);

/** What the drawer's top bar says when there's no back link, as in mock F. */
export const drawerLabels: Record<DrawerKind, string> = {
  run: "Run", runs: "Runs", person: "Person", goal: "Goal", issue: "Issue", change: "What changed", replay: "Replay",
};
