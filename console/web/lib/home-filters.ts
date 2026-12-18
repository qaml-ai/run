import { useEffect } from "react";

export function homeFilters(params: URLSearchParams) {
  const range = params.get("range");
  return {
    range: range === "30d" || range === "90d" || range === "today" ? range : "7d",
    agent: params.get("agent") || undefined,
  } as const;
}

function savedSearch(key: string) {
  try {
    return sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function filterSearch(source: string) {
  const { range, agent } = homeFilters(new URLSearchParams(source));
  const query = new URLSearchParams();
  if (range !== "7d") query.set("range", range);
  if (agent) query.set("agent", agent);
  return query.size ? "?" + query : "";
}

/** The URL wins on Home. Elsewhere the Home links remember this tab's last filters for this person and team. */
export function useHomeSearch(scope: string, preview: boolean, search?: string) {
  const key = `camelrun.home:${scope}`;
  const onHome = preview && search !== undefined;
  const suffix = preview ? filterSearch(search ?? savedSearch(key)) : "";
  useEffect(() => {
    if (!onHome) return;
    try {
      sessionStorage.setItem(key, suffix);
    } catch {
      // Private browsing can block writes.
    }
  }, [onHome, key, suffix]);
  return suffix;
}
