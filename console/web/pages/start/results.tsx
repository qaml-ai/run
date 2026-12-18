import { useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Download, FileText } from "lucide-react";
import { AgentMarkdown } from "@/components/agent-markdown";
import { Tag } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { formatElapsed } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { stepWords, type WorkStep, type WrittenFile } from "@/lib/work-steps";
import type { LiveRun } from "./live";
import { MONO } from "./parts";

// ---- What an agent is doing, in plain words

function StepMark({ status }: { status: WorkStep["status"] | "waiting" }) {
  return (
    <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
      {status === "done"
        ? <Check className="text-foreground size-3.5" strokeWidth={2.5} />
        : <span className={cn("size-1.5", status === "error" ? "bg-destructive" : "bg-chart-1 motion-safe:animate-pulse")} />}
    </span>
  );
}

const pretty = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));
function prettyResult(result?: string) {
  if (result === undefined) return undefined;
  try {
    return JSON.stringify(JSON.parse(result), null, 2);
  } catch {
    return result;
  }
}

/** A step as a sentence, with what it worked on in mono. Open it for the tool's own name, what went in and came back. */
function StepRow({ step, site }: { step: WorkStep; site?: string }) {
  const { text, target } = stepWords(step, site);
  const { content, ...args } = step.args ?? {};
  return (
    <li className="animate-in fade-in slide-in-from-bottom-1 duration-300 motion-reduce:animate-none">
      <Collapsible>
        <CollapsibleTrigger className="group/step hover:bg-muted/60 focus-visible:ring-ring -mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-center gap-2.5 px-2 py-1 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset">
          <StepMark status={step.status} />
          <span className="min-w-0 shrink-0 text-[13px]/5">{text}</span>
          {target ? <span className={cn(MONO, "text-muted-foreground min-w-0 flex-1 truncate")}>{target}</span> : <span className="flex-1" />}
          <ChevronRight
            aria-hidden="true"
            className="text-muted-foreground size-3.5 shrink-0 opacity-0 transition-[transform,opacity] duration-150 group-hover/step:opacity-100 group-focus-visible/step:opacity-100 group-data-panel-open/step:rotate-90 group-data-panel-open/step:opacity-100 motion-reduce:transition-none"
          />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="grid gap-2 pt-1 pb-3 pl-6.5">
            <p className="text-muted-foreground flex items-center gap-2 text-xs">Tool <Tag>{step.tool}</Tag></p>
            {Object.keys(args).length > 0 && <pre className="bg-muted max-h-40 overflow-auto border px-2.5 py-2 font-mono text-xs/5">{pretty(args)}</pre>}
            {content !== undefined && <pre className="bg-muted max-h-40 overflow-auto border px-2.5 py-2 font-mono text-xs/5 whitespace-pre-wrap">{pretty(content)}</pre>}
            {step.result !== undefined && (
              <pre className="bg-muted max-h-48 overflow-auto border px-2.5 py-2 font-mono text-xs/5 whitespace-pre-wrap">{prettyResult(step.result)?.slice(0, 4000) || "(empty)"}</pre>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

/**
 * A run's steps as they happen. Past `limit`, the earlier ones fold into one line you can open. Before the first step
 * and after the last, one line says what it's doing.
 */
export function StepList({ run, site, starting = "Starting its computer…", limit, className }: {
  run?: LiveRun;
  site?: string;
  starting?: string;
  limit?: number;
  className?: string;
}) {
  const [all, setAll] = useState(false);
  const steps = run?.steps ?? [];
  const busy = !run || run.status === "running";
  const allDone = steps.length > 0 && steps.every(step => step.status !== "running");
  // Folding a single step saves nothing: fold two or more.
  const over = limit && !all ? steps.length - limit : 0;
  const hidden = over >= 2 ? over : 0;
  return (
    <ol className={cn("flex flex-col", className)} aria-live="polite">
      {hidden > 0 && (
        <li>
          <button
            type="button"
            onClick={() => setAll(true)}
            className="text-muted-foreground hover:text-foreground hover:bg-muted/60 focus-visible:ring-ring -mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-center gap-2.5 px-2 py-1 text-left text-[13px]/5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset"
          >
            <StepMark status="done" />
            {hidden} earlier {hidden === 1 ? "step" : "steps"}
          </button>
        </li>
      )}
      {steps.slice(hidden).map(step => <StepRow key={step.id} step={step} site={site} />)}
      {busy && (steps.length === 0 || allDone) && (
        <li className="flex items-center gap-2.5 py-1 text-[13px]/5">
          <StepMark status="waiting" />
          <span className="text-muted-foreground">{steps.length === 0 ? starting : "Writing it up…"}</span>
        </li>
      )}
    </ol>
  );
}

// ---- The files it writes

function csvRows(text: string): string[][] {
  return text.trim().split("\n").map(line => {
    const cells: string[] = [];
    let cell = "", quoted = false;
    for (const char of line) {
      if (char === "\"") quoted = !quoted;
      else if (char === "," && !quoted) { cells.push(cell); cell = ""; }
      else cell += char;
    }
    cells.push(cell);
    return cells;
  });
}

const COLUMNS = 4;
const ROWS = 6;

/** A file's first lines: a CSV as a small table (its first columns and rows), anything else as text. */
function FilePreview({ file }: { file: WrittenFile }) {
  if (!file.text) return <p className="text-muted-foreground text-[13px]/5">Open it in the agent's Files tab.</p>;
  if (file.path.endsWith(".csv")) {
    const [head = [], ...rows] = csvRows(file.text);
    const more = head.length - COLUMNS;
    return (
      <div className="flex flex-col gap-1.5">
        <div className="bg-background overflow-hidden border">
          <table className="w-full table-fixed border-collapse text-xs/4">
            <thead>
              <tr className="border-b">
                {head.slice(0, COLUMNS).map(cell => (
                  <th key={cell} className="text-muted-foreground truncate px-2.5 py-1.5 text-left font-medium">{cell.replace(/_/g, " ")}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, ROWS).map((row, at) => (
                <tr key={at} className="border-b last:border-b-0">
                  {row.slice(0, COLUMNS).map((cell, index) => <td key={index} className="truncate px-2.5 py-1.5">{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-muted-foreground text-xs/4">
          {rows.length > ROWS ? `First ${ROWS} of ${rows.length} rows` : `${rows.length} ${rows.length === 1 ? "row" : "rows"}`}
          {more > 0 && `, ${more} more ${more === 1 ? "column" : "columns"}`}
        </p>
      </div>
    );
  }
  return (
    <pre className="bg-background max-h-48 overflow-hidden border px-3 py-2 font-mono text-xs/5 whitespace-pre-wrap [mask-image:linear-gradient(to_bottom,black_75%,transparent)]">
      {file.text.slice(0, 1600)}
    </pre>
  );
}

const fileMeta = (file: WrittenFile) => {
  if (file.status === "running") return "Saving…";
  if (!file.text) return undefined;
  if (file.path.endsWith(".csv")) {
    const rows = file.text.trim().split("\n").length - 1;
    return `${rows} ${rows === 1 ? "row" : "rows"}`;
  }
  const lines = file.text.trim().split("\n").length;
  return `${lines} ${lines === 1 ? "line" : "lines"}`;
};

/** Saves a file it wrote, from the text the run wrote into it. */
function download(file: WrittenFile) {
  if (!file.text) return;
  const type = file.path.endsWith(".csv") ? "text/csv" : file.path.endsWith(".md") ? "text/markdown" : "text/plain";
  const url = URL.createObjectURL(new Blob([file.text], { type: `${type};charset=utf-8` }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.path.split("/").pop() ?? file.path;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** One file with a preview on request and a download once written. */
function FileRow({ file }: { file: WrittenFile }) {
  return (
    <li className="animate-in fade-in slide-in-from-bottom-1 duration-300 motion-reduce:animate-none">
      <Collapsible>
        <div className="-mx-2 flex items-center gap-1">
          <CollapsibleTrigger className="group/file hover:bg-muted/60 focus-visible:ring-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 px-2 py-1 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset">
            <FileText aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
            <span className={cn(MONO, "text-foreground min-w-0 truncate")}>{file.path}</span>
            <span className={cn("text-muted-foreground flex-1 text-[13px]/5", file.status === "running" && "motion-safe:animate-pulse")}>{fileMeta(file)}</span>
            <ChevronRight
              aria-hidden="true"
              className="text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/file:rotate-90 motion-reduce:transition-none"
            />
          </CollapsibleTrigger>
          {file.status === "done" && file.text && (
            <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground shrink-0" onClick={() => download(file)}>
              <Download aria-hidden="true" />
              Download
              <span className="sr-only"> {file.path}</span>
            </Button>
          )}
        </div>
        <CollapsibleContent>
          <div className="pt-1.5 pb-2.5 pl-6.5">
            <FilePreview file={file} />
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

/** The files a run wrote, each as it appears. */
export function FileList({ files }: { files: WrittenFile[] }) {
  return (
    <ul className="flex flex-col" aria-label="Its files">
      {files.map(file => <FileRow key={file.path} file={file} />)}
    </ul>
  );
}

/** A section label inside a card: 12px, muted. */
export function Label({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mb-1.5 text-xs/4 font-medium">{children}</p>;
}

/** How long a run took, or has run so far: "12 sec", "2 min". */
export function elapsed(run: LiveRun | undefined, now: number) {
  if (!run?.startedAt) return undefined;
  return formatElapsed((run.endedAt ?? now) - run.startedAt);
}

/** The reply, as the agent wrote it. */
export function Reply({ text, streaming }: { text: string; streaming?: boolean }) {
  return <AgentMarkdown text={text} streaming={streaming} className="[&_table]:text-[13px] [&_td]:py-1.5 [&_th]:py-1.5" />;
}
