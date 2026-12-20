import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { getUsage } from "@/lib/client/usage";
import type { HomeState } from "@/lib/home-state";
import { inWindow, sessionUsageCsv, usageCsv, usageDays, utcSpan } from "@/lib/usage-export";

type By = "day" | "model" | "session";

const CHOICES: { by: By; label: string; description: string }[] = [
  { by: "day", label: "By day", description: "One line for each day and model." },
  { by: "model", label: "By model", description: "Calls, tokens and spend for each model." },
  { by: "session", label: "By session", description: "Spend for each session, with its models." },
];

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Usage as a spreadsheet: a quiet text button that opens the three cuts. Spend covers the whole account, in UTC days. */
export function ExportCsv({ state }: { state: HomeState }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function save(by: By) {
    const { window: range } = state;
    setBusy(true);
    setFailed(false);
    window.clearTimeout(timer.current);
    try {
      const days = usageDays(range);
      const text = by === "session"
        ? sessionUsageCsv(await getUsage({ days, by: "session" }))
        : usageCsv((await getUsage({ days })).days.filter(row => inWindow(row, range)), by);
      const { first, last } = utcSpan(range);
      download(`camelrun-usage-${first}-to-${last}-by-${by}.csv`, text);
    } catch {
      setFailed(true);
      timer.current = window.setTimeout(() => setFailed(false), 5000);
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="flex items-center gap-3">
      {failed && <span role="status" className="text-muted-foreground text-[13px]/5">Couldn't export. Try again.</span>}
      <DropdownMenu>
        <DropdownMenuTrigger disabled={busy}
          render={<Button variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground data-popup-open:bg-muted data-popup-open:text-foreground" />}>
          <Download data-icon="inline-start" />{busy ? "Exporting…" : "Export CSV"}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72">
          {CHOICES.map(({ by, label, description }) => (
            <DropdownMenuItem key={by} onClick={() => void save(by)} className="items-start py-2">
              <span className="flex min-w-0 flex-col">
                <span>{label}</span>
                <span className="text-muted-foreground mt-0.5 text-xs/4 whitespace-normal">{description}</span>
              </span>
            </DropdownMenuItem>
          ))}
          <p className="text-muted-foreground border-t px-2.5 pt-2 pb-1.5 text-xs/4">
            {state.agent ? "Covers all agents, not only this one. " : ""}Days are UTC, so the file covers the UTC days this range touches.
          </p>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
