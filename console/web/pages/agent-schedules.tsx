import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { CalendarClock, Clock, Loader2, Plus, Trash2 } from "lucide-react";
import { ConfirmDialog } from "@/components/agent-dialogs";
import { EmptyState, ErrorAlert } from "@/components/common";
import { TabIntro } from "@/components/page-header";
import { RowMenu } from "@/components/row-menu";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, useApi, type ScheduleRecord } from "@/lib/api";
import { revealFirstInvalid, revealRefusal } from "@/lib/focus";
import { cn } from "@/lib/utils";
import { nextCronRun } from "./agent/cron";
import { describeCron, describeInterval, describeNext, friendlyZone, localTimeZone, sameClock, zoneLabel, zoneName } from "./agent/schedule-text";

/** A schedule's cadence in words, in its own zone; a cron expression nobody wrote words for shows as itself. */
function cadence(schedule: ScheduleRecord): ReactNode {
  if (schedule.intervalSeconds) return describeInterval(schedule.intervalSeconds);
  if (schedule.cronExpr) {
    const zone = zoneLabel(schedule.timeZone, schedule.nextDueAt);
    return describeCron(schedule.cronExpr, zone) ?? (
      <>
        <span className="font-mono text-[13px]">{schedule.cronExpr}</span>
        <span className="text-muted-foreground font-normal"> {zone}</span>
      </>
    );
  }
  return "Once";
}

function scheduleTarget({ prompt, workflow, id }: ScheduleRecord): string {
  return workflow ? `Workflow · ${workflow.codeRef ?? id}${workflow.budgetUsd ? ` · $${workflow.budgetUsd} per run` : ""}` : prompt;
}

export function AgentSchedules({ agentId }: { agentId: string }) {
  const base = `/v2/agents/${encodeURIComponent(agentId)}/schedules`;
  const res = useApi<{ schedules: ScheduleRecord[] }>(base, 30_000);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ScheduleRecord>();
  const schedules = res.data?.schedules;
  const newSchedule = <Button onClick={() => setCreating(true)}><Plus data-icon="inline-start" />New schedule</Button>;

  return (
    <>
      <TabIntro action={schedules?.length ? newSchedule : undefined}>
        A schedule sends this agent a prompt or starts a workflow on a timer.
      </TabIntro>
      {res.error && !schedules ? (
        <ErrorAlert error={res.error} />
      ) : !schedules ? (
        <Skeleton className="h-40 w-full" />
      ) : schedules.length === 0 ? (
        <EmptyState icon={<CalendarClock />} title="No schedules yet" action={newSchedule}>
          Have it check the inbox every 15 minutes, or write a report every Monday morning.
        </EmptyState>
      ) : (
        <TableFrame>
          <Table className="max-sm:block">
            <TableHeader className="max-sm:hidden">
              <TableRow className="hover:bg-transparent">
                <TableHead>Schedule</TableHead>
                <TableHead numeric>Next run</TableHead>
                <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="max-sm:block">
              {schedules.map(schedule => (
                <TableRow
                  key={schedule.id}
                  lines={2}
                  className="max-sm:grid max-sm:h-auto max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-start max-sm:gap-x-2 max-sm:px-3 max-sm:py-3"
                >
                  <TableCell className="w-full max-w-0 max-sm:col-start-1 max-sm:block max-sm:max-w-none max-sm:p-0">
                    <TableName className={cn(!schedule.enabled && "text-muted-foreground")}>
                      {cadence(schedule)}
                      {!schedule.enabled && <span className="font-normal"> · Paused</span>}
                    </TableName>
                    <TableMeta>{scheduleTarget(schedule)}</TableMeta>
                  </TableCell>
                  <TableCell numeric className="max-sm:col-start-1 max-sm:row-start-2 max-sm:mt-1.5 max-sm:block max-sm:p-0 max-sm:text-left">
                    {schedule.enabled ? <NextRun schedule={schedule} /> : <EmptyCell label="Paused" className="max-sm:hidden" />}
                  </TableCell>
                  <TableCell className="text-right max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1 max-sm:-my-1 max-sm:block max-sm:p-0">
                    <RowMenu
                      label="Actions for this schedule"
                      items={[{ label: "Delete schedule", icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(schedule) }]}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      )}
      <NewScheduleDialog
        open={creating}
        onOpenChange={setCreating}
        onCreate={async body => {
          await api(base, { method: "POST", body });
          await res.reload();
        }}
      />
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={open => { if (!open) setDeleting(undefined); }}
        title="Delete this schedule?"
        description={deleting ? `“${truncate(scheduleTarget(deleting), 80)}” won't run again on this schedule. A run it already started carries on.` : null}
        confirm="Delete schedule"
        destructive
        onConfirm={async () => {
          if (!deleting) return;
          await api(`${base}/${encodeURIComponent(deleting.id)}`, { method: "DELETE" });
          await res.reload();
        }}
      />
    </>
  );
}

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * The next run with its date, in the reader's own time and zone: "Mon, Dec 7 · 3:00 AM CST". A schedule that runs on
 * another zone's clock says so under it ("Runs on UTC"), and the tooltip gives the time there.
 */
function NextRun({ schedule }: { schedule: ScheduleRecord }) {
  const local = localTimeZone();
  // Interval schedules follow no clock; cron schedules run on their zone's (UTC when they name none).
  const own = schedule.cronExpr ? schedule.timeZone || "UTC" : local;
  const elsewhere = !sameClock(own, local, schedule.nextDueAt);
  // The column says "Next run"; stacked rows on phones have no header, so they say it.
  const text = <><span className="sm:hidden">Next run: </span>{describeNext(schedule.nextDueAt, local)}</>;
  return (
    <div className="grid justify-items-end max-sm:justify-items-start">
      {elsewhere ? (
        <Tooltip>
          <TooltipTrigger delay={300} render={<span />} className="cursor-default whitespace-nowrap">{text}</TooltipTrigger>
          <TooltipContent side="top">{describeNext(schedule.nextDueAt, own)} in the schedule's time zone</TooltipContent>
        </Tooltip>
      ) : <span className="whitespace-nowrap">{text}</span>}
      {elsewhere && <span className="text-muted-foreground text-[13px]/[18px] whitespace-nowrap">Runs on {zoneName(own)}</span>}
    </div>
  );
}

type When = "interval" | "daily" | "weekdays" | "custom";

/** How a schedule repeats: four short choices, so a segmented control; only the chosen one's setting shows. */
const WHEN: { value: When; label: string }[] = [
  { value: "interval", label: "Interval" },
  { value: "daily", label: "Daily" },
  { value: "weekdays", label: "Weekdays" },
  { value: "custom", label: "Custom" },
];

const INTERVALS = [
  { value: "300", label: "5 minutes" },
  { value: "900", label: "15 minutes" },
  { value: "1800", label: "30 minutes" },
  { value: "3600", label: "hour" },
  { value: "21600", label: "6 hours" },
  { value: "43200", label: "12 hours" },
];

/** Every half hour of the day, as minutes after midnight. */
const TIMES = Array.from({ length: 48 }, (_, at) => {
  const minutes = at * 30;
  const label = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" })
    .format(Date.UTC(2000, 0, 1, Math.floor(minutes / 60), minutes % 60))
    .replace(/[  ]/g, " ");
  return { value: String(minutes), label };
});

interface ScheduleTiming {
  intervalSeconds?: number;
  cronExpr?: string;
  timeZone?: string;
}

type ScheduleBody = ScheduleTiming & (
  { prompt: string } | { workflow: ({ code: string } | { codeRef: string }) & { input?: unknown; budgetUsd: number } }
);
type Target = "prompt" | "code" | "codeRef";
const EMPTY_DRAFT = { prompt: "", code: "", codeRef: "", input: "", budget: "" };

function NewScheduleDialog({ open, onOpenChange, onCreate }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (body: ScheduleBody) => Promise<void>;
}) {
  const [target, setTarget] = useState<Target>("prompt");
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [when, setWhen] = useState<When>("daily");
  const [interval, setIntervalValue] = useState("900");
  const [time, setTime] = useState("540");
  const [cron, setCron] = useState("0 9 * * 1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [submitted, setSubmitted] = useState(false);
  const [invalidInput, setInvalidInput] = useState(false);
  const [now, setNow] = useState(Date.now);
  const zone = useMemo(localTimeZone, []);

  useEffect(() => {
    if (!open) return;
    setTarget("prompt");
    setDraft(EMPTY_DRAFT);
    setWhen("daily");
    setIntervalValue("900");
    setTime("540");
    setCron("0 9 * * 1");
    setError(undefined);
    setSubmitted(false);
    setInvalidInput(false);
    setNow(Date.now());
    // Keep "next" honest while the dialog stays open.
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [open]);

  const hour = Math.floor(Number(time) / 60);
  const minute = Number(time) % 60;
  const body: ScheduleTiming =
    when === "interval" ? { intervalSeconds: Number(interval) }
    : when === "daily" ? { cronExpr: `${minute} ${hour} * * *`, timeZone: zone }
    : when === "weekdays" ? { cronExpr: `${minute} ${hour} * * 1-5`, timeZone: zone }
    : { cronExpr: cron.trim().replace(/\s+/g, " "), timeZone: zone };

  const next = body.intervalSeconds ? now + body.intervalSeconds * 1000 : body.cronExpr ? nextCronRun(body.cronExpr, now, zone) : null;
  const label = zoneLabel(zone, next ?? now);
  const words = body.intervalSeconds ? describeInterval(body.intervalSeconds) : body.cronExpr ? describeCron(body.cronExpr, label) : undefined;

  const budgetUsd = Number(draft.budget);
  const missingTarget = !draft[target].trim();
  const invalidBudget = target !== "prompt" && (!Number.isFinite(budgetUsd) || budgetUsd <= 0);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setSubmitted(true);
    let input: unknown;
    try {
      if (target !== "prompt" && draft.input.trim()) input = JSON.parse(draft.input);
    } catch {
      setInvalidInput(true);
      revealFirstInvalid(form);
      return;
    }
    if (missingTarget || invalidBudget || next === null) return revealFirstInvalid(form);
    setBusy(true);
    setError(undefined);
    try {
      if (target === "prompt") {
        await onCreate({ prompt: draft.prompt.trim(), ...body });
      } else {
        const source = target === "code" ? { code: draft.code } : { codeRef: draft.codeRef.trim() };
        await onCreate({ workflow: { ...source, input, budgetUsd }, ...body });
      }
      onOpenChange(false);
    } catch (caught) {
      revealRefusal(form, () => setError((caught as Error).message));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next); }}>
      <DialogContent mobile="sheet" className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form onSubmit={submit} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>New schedule</DialogTitle>
            <DialogDescription>Send a prompt or run a workflow directly on this agent.</DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} className="mb-0" />
          <div className="grid gap-2">
            <ToggleGroup aria-label="What to run" value={[target]} className="w-full" onValueChange={value => {
              setTarget(value[0] as Target);
              setSubmitted(false);
              setError(undefined);
            }}>
              <ToggleGroupItem value="prompt" className="flex-1 px-2">Prompt</ToggleGroupItem>
              <ToggleGroupItem value="code" className="flex-1 px-2">Workflow code</ToggleGroupItem>
              <ToggleGroupItem value="codeRef" className="flex-1 px-2">Repo file</ToggleGroupItem>
            </ToggleGroup>
            {target === "codeRef" ? (
              <>
                <Label htmlFor="schedule-path">Workflow file in this agent’s repository</Label>
                <Input id="schedule-path" placeholder="workflows/report.js" spellCheck={false} className="font-mono"
                  value={draft.codeRef} onChange={event => setDraft({ ...draft, codeRef: event.target.value })}
                  aria-invalid={submitted && missingTarget} />
                <p className="text-muted-foreground text-xs/4">Each run uses the file as it was when you created this schedule.</p>
              </>
            ) : (
              <>
                <Label htmlFor="schedule-source">{target === "prompt" ? "Prompt" : "Workflow code"}</Label>
                <Textarea id="schedule-source" rows={3} autoFocus className={cn("max-h-40", target === "code" && "font-mono")}
                  placeholder={target === "prompt" ? "Check the inbox for new tickets and triage them." : "return input.items.length;"}
                  spellCheck={target === "prompt"} value={draft[target]} aria-invalid={submitted && missingTarget}
                  onChange={event => setDraft({ ...draft, [target]: event.target.value })} />
              </>
            )}
            {submitted && missingTarget && <p role="alert" className="text-destructive text-xs/4">
              {target === "prompt" ? "Write the prompt the agent should get." : target === "code" ? "Enter workflow code." : "Enter the workflow file path."}
            </p>}
          </div>

          {target !== "prompt" && (
            <div className="grid gap-2">
              <Label htmlFor="schedule-input" optional>Input (JSON)</Label>
              <Textarea id="schedule-input" rows={2} placeholder='{"items": [1, 2]}' spellCheck={false} className="max-h-28 font-mono"
                value={draft.input} aria-invalid={invalidInput}
                onChange={event => { setDraft({ ...draft, input: event.target.value }); setInvalidInput(false); }} />
              {invalidInput && <p role="alert" className="text-destructive text-xs/4">Enter valid JSON or leave input empty.</p>}
              <Label htmlFor="schedule-budget">Budget per run (USD)</Label>
              <Input id="schedule-budget" type="number" step="any" value={draft.budget} aria-invalid={submitted && invalidBudget}
                onChange={event => setDraft({ ...draft, budget: event.target.value })} />
              {submitted && invalidBudget && <p role="alert" className="text-destructive text-xs/4">Enter a budget greater than zero.</p>}
            </div>
          )}

          <div className="grid gap-3">
            <span id="schedule-when" className="text-[13px]/5 font-medium">When</span>
            <ToggleGroup value={[when]} onValueChange={value => setWhen(value[0] as When)} aria-labelledby="schedule-when" className="w-full">
              {WHEN.map(option => <ToggleGroupItem key={option.value} value={option.value} className="flex-1 px-2">{option.label}</ToggleGroupItem>)}
            </ToggleGroup>
            <div className="flex min-h-8 flex-wrap items-center gap-x-2.5 gap-y-2 text-[13px]/5">
              {when === "interval" ? (
                <>
                  <span>Every</span>
                  <Select value={interval} onValueChange={value => setIntervalValue(String(value))} items={INTERVALS}>
                    <SelectTrigger aria-label="How often" className="w-36"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {INTERVALS.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </>
              ) : when === "custom" ? (
                <>
                  <Input
                    aria-label="Cron expression"
                    className="w-40 font-mono"
                    spellCheck={false}
                    autoComplete="off"
                    value={cron}
                    aria-invalid={next === null ? true : undefined}
                    onChange={event => setCron(event.target.value)}
                  />
                  <span className="text-muted-foreground">Minute, hour, day, month, weekday</span>
                </>
              ) : (
                <>
                  <span>{when === "weekdays" ? "Monday to Friday at" : "Every day at"}</span>
                  <TimeSelect value={time} onChange={setTime} />
                </>
              )}
            </div>
            <p className="text-muted-foreground text-xs/4">
              {when === "interval" ? "Counted from when you create it." : `Times are in your time zone: ${friendlyZone(zone)}.`}
            </p>
          </div>

          <p
            role="status"
            className={cn("bg-card flex items-start gap-2.5 border px-3.5 py-3 text-[13px]/5", next === null && "border-destructive/50")}
          >
            <Clock className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
            {next === null ? (
              <span>That isn't a schedule yet. Try five fields, like <code className="font-mono">0 9 * * 1</code> for Mondays at 9:00 AM.</span>
            ) : (
              <span className="grid">
                <span>{words ?? <>Runs on <code className="font-mono">{body.cronExpr}</code> ({label})</>}</span>
                <span className="text-muted-foreground">Next run: {describeNext(next, zone, now)}</span>
              </span>
            )}
          </p>

          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={busy || next === null}>
              {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}
              Create schedule
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TimeSelect({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <Select value={value} onValueChange={next => onChange(String(next))} items={TIMES}>
      <SelectTrigger aria-label="Time" className="w-36"><SelectValue /></SelectTrigger>
      <SelectContent className="max-h-72">
        {TIMES.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}
