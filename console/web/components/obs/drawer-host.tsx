import { Suspense } from "react";
import { PageSpinner } from "@/components/page-spinner";
import { currentDrawer, drawers } from "@/lib/drawers";
import { useSearch } from "@/lib/router";
import { DrawerKindContext } from "./drawer-kind";

export function DrawerHost() {
  const current = currentDrawer(new URLSearchParams(useSearch()));
  if (!current) return null;
  const Body = drawers[current.kind];
  return (
    <Suspense fallback={<div className="fixed inset-0 z-50"><PageSpinner /></div>}>
      <DrawerKindContext value={current.kind}>
        <Body key={current.value} value={current.value} />
      </DrawerKindContext>
    </Suspense>
  );
}
