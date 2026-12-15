import { evidenceUrl } from "../../../v2/shared/run-link.ts";
import { WorkBreakdown } from "./work-breakdown";
import { useState } from "react";
import { ListChecks } from "lucide-react";
import { ConfirmButton, EmptyState, ErrorAlert, PageHeader, TabIntro } from "@/components/common";
import { ReplayTurnPicker, type ReplayPoint } from "@/components/replay";
import { useSheetGuard } from "@/components/sheet-guard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api, ApiError, useApi } from "@/lib/api";
import { formatDateTime, formatDuration, plural } from "@/lib/format";
import { Link, navigate, usePath, useSearch } from "@/lib/router";
import { ImprovementSheet, type ChangeSummary, type Improvement } from "./improve";
import { EvalSets } from "./eval-sets";

interface Target { agent?: string; definitionSlug?: string }
interface Coverage {
  since: number;
  until: number;
  scanned: number;
  analyzed: number;
  truncated: boolean;
  issues: "available" | "unavailable";
  issuesTruncated?: boolean;
  admissionRefusals?: number;
  freshnessLagMs?: number | null;
  deliveryDrops?: number;
}
interface Summary {
  id: string;
  direction: "prevent" | "preserve";
  target: Target;
  reason: string;
  goal?: string;
  sampleSize: number;
  exampleRunId: string;
}
interface Draft extends Summary {
  revision: number;
  state: "draft" | "accepted" | "dismissed";
  case: {
    id: string; input: { prompt: string }; source: { agentId: string; runId: string; turn: number };
    graders: unknown[]; expected?: unknown; tags?: string[];
  };
  evidence: { runId: string; url: string; turn: number; responses: number | null; outputTokens: number | null }[];
  coverage: Coverage;
}

const direction = (s: Summary) => s.direction === "prevent" ? "Prevent" : "Preserve";
const coverage = (c: Coverage) => [
  `Analyzed ${c.analyzed} of ${plural(c.scanned, "run")}`,
  c.truncated && "Partial sample",
  c.issuesTruncated ? "Partial issue coverage" : `Issues ${c.issues}`,
  c.freshnessLagMs != null && `${formatDuration(c.freshnessLagMs)} lag`,
  !!c.deliveryDrops && plural(c.deliveryDrops, "dropped event"),
  !!c.admissionRefusals && `${plural(c.admissionRefusals, "refusal")} excluded`,
].filter(Boolean).join(" · ");

export function EvalsPage() {
  const query = new URLSearchParams(useSearch());
  const definitionSlug = query.get("definitionSlug") || undefined;
  return (
    <>
      <PageHeader title="Evals" description={query.has("set")
        ? "Review cases and compare variants on the same set version." : definitionSlug
        ? <>From agents using <code className="break-all">{definitionSlug}</code>.</>
        : <>Review draft cases and proposed changes from across your account.</>} />
      <SuggestedEvals key={definitionSlug} definitionSlug={definitionSlug} />
    </>
  );
}

export function SuggestedEvals(target: Target) {
  const path = usePath();
  const params = new URLSearchParams(useSearch());
  const improve = params.get("view") === "improve";
  const sets = !target.agent && params.has("set");
  function changeView(view: string) {
    if (view === "sets") return navigate("evals?set");
    if (sets) {
      params.delete("set");
      params.delete("run");
    }
    if (view === "improve") params.set("view", view);
    else params.delete("view");
    navigate(params.size ? `${path}?${params}` : path);
  }
  return (
    <>
      <ToggleGroup className="mb-4" aria-label="Evals view" value={[sets ? "sets" : improve ? "improve" : "cases"]} onValueChange={v => changeView(v[0])}>
        <ToggleGroupItem value="cases">Suggested evals</ToggleGroupItem>
        <ToggleGroupItem value="improve">Improve</ToggleGroupItem>
        {!target.agent && <ToggleGroupItem value="sets">Sets and runs</ToggleGroupItem>}
      </ToggleGroup>
      {sets ? <EvalSets query={params} /> : <Inbox key={improve ? "improve" : "cases"} {...target} improve={improve} />}
    </>
  );
}

function Inbox({ agent, definitionSlug, improve }: Target & { improve: boolean }) {
  const target: Target = agent ? { agent } : definitionSlug ? { definitionSlug } : {};
  const [goal, setGoal] = useState("");
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | Improvement>();
  const [pages, setPages] = useState<string[]>([]);
  const query = new URLSearchParams({ ...target });
  if (pages.length) query.set("cursor", pages.at(-1)!);
  const list = useApi<{ suggestions?: Summary[]; improvements?: ChangeSummary[]; nextCursor: string | null }>(
    improve ? `/v2/improvements?${query}` : `/v2/evals/suggestions?${query}`,
  );
  const items = list.data?.improvements ?? list.data?.suggestions ?? [];
  const next = list.data?.nextCursor;

  function refresh(message: string) {
    setNotice(message);
    setDraft(undefined);
    if (pages.length) setPages([]);
    else void list.reload();
  }

  async function scan() {
    setError(undefined);
    setNotice(undefined);
    setBusy(true);
    try {
      const result = await api<{ coverage: Coverage; created: number }>(improve ? "/v2/improvements/generate" : "/v2/evals/suggestions", {
        method: "POST", body: { ...target, goal: goal.trim() || undefined },
      });
      refresh(`${plural(result.created, improve ? "new change" : "new draft")}. ${coverage(result.coverage)}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function inspect(id: string) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const detail = await api<Draft | Improvement>(improve ? `/v2/improvements/${encodeURIComponent(id)}` : `/v2/evals/suggestions/${encodeURIComponent(id)}`);
      if (detail.state === "draft" || detail.state === "applied") setDraft(detail);
      else refresh(`This ${improve ? "change" : "case"} was already ${detail.state}.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <WorkBreakdown agent={agent} definitionSlug={definitionSlug} />
      {agent || definitionSlug ? (
        <>
          <TabIntro action={<Link to={improve ? "evals?view=improve" : "evals"} className="text-[13px]/8 underline underline-offset-4">{improve ? "All changes" : "All suggested evals"}</Link>}>
            {improve ? "Suggest changes from recent problems and suggested evals." : "Look for problems to prevent and successes to preserve in up to 50 runs from the last 7 days."}{" "}
            Scanning makes no model calls and leaves agents unchanged.
          </TabIntro>
          <form className="mb-6 flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); void scan(); }}>
            <div className="grid min-w-0 flex-1 basis-60 gap-1.5">
              <Label htmlFor="eval-goal" optional>{improve ? "Filter saved cases by goal" : "Agent goal"}</Label>
              <Input id="eval-goal" placeholder="Confirm a refund only after a successful lookup" value={goal} disabled={busy} onChange={event => setGoal(event.target.value)} />
            </div>
            <Button disabled={busy}>{improve ? "Suggest changes" : "Suggest evals"}</Button>
          </form>
        </>
      ) : (
        <TabIntro>
          To scan recent runs, open an <Link to="agents" className="underline underline-offset-4">agent’s Evals tab</Link> or
          choose Suggested evals from a <Link to="definitions" className="underline underline-offset-4">definition’s menu</Link>{improve && ", then select Improve"}.
        </TabIntro>
      )}
      {notice && <p role="status" className="bg-card mb-4 border px-3.5 py-2.5 text-[13px]/5">{notice}</p>}
      <ErrorAlert error={error ?? list.error} />
      {list.loading ? <Skeleton className="h-36 w-full" /> : list.data && (
        items.length ? (
          <TableFrame>
            <Table>
              <TableHeader>
                <TableRow><TableHead>{improve ? "Proposed change" : "Draft case"}</TableHead><TableHead numeric>{improve ? "Status" : "Runs"}</TableHead><TableHead><span className="sr-only">Review</span></TableHead></TableRow>
              </TableHeader>
              <TableBody>
                {items.map(item => (
                  <TableRow key={item.id} lines={2} className="cursor-pointer" onClick={() => void inspect(item.id)}>
                    <TableCell className="w-full max-w-0">
                      <TableName>{item.reason}</TableName>
                      <TableMeta>
                        {"kind" in item
                          ? <>{item.kind} · <code>{item.id}</code> · {item.target.agent ?? item.target.definitionSlug}</>
                          : <>{direction(item)} · Replay <code>{item.exampleRunId}</code> · {item.target.agent ?? item.target.definitionSlug}{item.goal && ` · ${item.goal}`}</>}
                      </TableMeta>
                    </TableCell>
                    <TableCell numeric>{"kind" in item ? (item.state === "applied" ? "Applied" : item.evalRunId ? "View test" : "Draft") : item.sampleSize}</TableCell>
                    <TableCell>
                      <Button size="sm" variant="outline" disabled={busy} aria-label={`Review ${item.reason}`}>Review</Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableFrame>
        ) : <EmptyState title={improve ? "No changes to review" : "No drafts to review"} icon={<ListChecks />}>New suggestions will appear here. Dismissed suggestions stay dismissed.</EmptyState>
      )}
      {(pages.length > 0 || next) && (
        <div className="mt-3 flex justify-end gap-2">
          <Button variant="outline" disabled={!pages.length || busy || list.loading} onClick={() => setPages(pages.slice(0, -1))}>Previous</Button>
          <Button variant="outline" disabled={!next || busy || list.loading} onClick={() => next && setPages([...pages, next])}>Next</Button>
        </div>
      )}
      {draft && ("kind" in draft
        ? <ImprovementSheet draft={draft} candidates={list.data?.improvements ?? []} onTest={list.reload} onClose={() => { setDraft(undefined); void list.reload(); }} onDone={refresh} />
        : <Review draft={draft} onClose={() => setDraft(undefined)} onSaved={setDraft} onDone={refresh} />)}
    </>
  );
}

function checks({ graders, expected, tags }: Draft["case"]) {
  return JSON.stringify({ graders, expected, tags }, null, 2);
}

function Review({ draft, onClose, onSaved, onDone }: {
  draft: Draft;
  onClose: () => void;
  onSaved: (draft: Draft) => void;
  onDone: (message: string) => void;
}) {
  const sets = useApi<{ sets: { slug: string; version: number; caseCount: number }[] }>("/v2/evals/sets");
  const { source } = draft.case;
  const points = useApi<{ replayPoints: ReplayPoint[] }>(
    `/v2/agents/${encodeURIComponent(source.agentId)}/runs/${encodeURIComponent(source.runId)}?include=replayPoints`);
  const [turn, setTurn] = useState(String(source.turn));
  const [existing, setExisting] = useState("");
  const [slug, setSlug] = useState("");
  const [prompt, setPrompt] = useState(draft.case.input.prompt);
  const [grading, setGrading] = useState(() => checks(draft.case));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const dirty = Number(turn) !== source.turn || prompt !== draft.case.input.prompt || grading !== checks(draft.case);
  const guard = useSheetGuard(dirty, onClose, "Your edits to this case haven't been saved.", { busy });
  const id = encodeURIComponent(draft.id);
  const revision = draft.revision;

  async function update(action: "save" | "accept" | "dismiss") {
    setBusy(true);
    setError(undefined);
    try {
      if (action === "save") {
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(grading); } catch { throw new Error("Enter valid JSON for the graders."); }
        const result = await api<Draft>(`/v2/evals/suggestions/${id}`, {
          method: "PUT", body: { revision, case: { ...parsed, id: draft.case.id, input: { prompt }, source: { ...source, turn: Number(turn) } } },
        });
        setTurn(String(result.case.source.turn));
        setPrompt(result.case.input.prompt);
        setGrading(checks(result.case));
        onSaved(result);
        setSaved(true);
      } else if (action === "accept") {
        const set = sets.data?.sets.find(item => item.slug === existing);
        if (!set && !slug.trim()) throw new Error("Choose a set or enter a new set name.");
        const { accepted } = await api<{ accepted: { slug: string; version: number } }>(`/v2/evals/suggestions/${id}/accept`, {
          method: "POST", body: { revision, slug: set?.slug ?? slug.trim(), expectedVersion: set?.version ?? 0 },
        });
        onDone(`Added the case to ${accepted.slug} v${accepted.version}.`);
      } else {
        await api(`/v2/evals/suggestions/${id}/dismiss`, { method: "POST", body: { revision } });
        onDone("Draft dismissed.");
      }
    } catch (e) {
      setError((e as Error).message + (e instanceof ApiError && e.status === 409 ? " Close and reopen the draft to review the latest version." : ""));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onOpenChange={guard.onOpenChange}>
      <SheetContent>
        {guard.prompt}
        <SheetHeader>
          <SheetTitle>{direction(draft)} · {plural(draft.sampleSize, "run")}</SheetTitle>
          <SheetDescription className="break-words">{draft.reason}</SheetDescription>
        </SheetHeader>
        <SheetBody>
          <section className="grid gap-1">
            {draft.goal && <p className="mb-2 break-words">{draft.goal}</p>}
            <h3 className="font-medium">Example runs</h3>
            <p className="text-muted-foreground">{formatDateTime(draft.coverage.since)} – {formatDateTime(draft.coverage.until)}</p>
            <p className="text-muted-foreground">{coverage(draft.coverage)}</p>
            {draft.evidence.map(run => {
              const selected = run.runId === source.runId;
              const href = evidenceUrl(run, selected ? Number(turn) : run.turn);
              return (
                <div key={run.runId}>
                  <a href={href} target="_blank" rel="noreferrer" className="break-all underline underline-offset-4">
                    <code>{run.runId}</code> · {!href.includes("&turn=") ? "View failure" : selected ? `Replay from turn ${turn}` : `Turn ${run.turn}`}
                  </a>
                  {run.responses != null && <span className="text-muted-foreground"> · {plural(run.responses, "response")}</span>}
                  {run.outputTokens != null && <span className="text-muted-foreground"> · {plural(run.outputTokens, "output token")}</span>}
                </div>
              );
            })}
          </section>
          <div className="grid gap-1.5">
            {!!points.data?.replayPoints?.length &&
              <ReplayTurnPicker points={points.data.replayPoints} value={turn} onChange={setTurn} disabled={busy} />}
            {points.error ? <ErrorAlert title="Couldn’t load replay turns" error={points.error} /> :
              points.data && !points.data.replayPoints?.some(p => p.turn === Number(turn)) &&
                <p className="text-destructive">Turn {turn} is unavailable. Trials will report a run error.</p>}
            <p className="text-muted-foreground">
              Each variant continues the recorded conversation from turn {turn} and reuses recorded tool results.
              A call without a match ends the trial as diverged.
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="case-prompt">Prompt</Label>
            <Textarea id="case-prompt" value={prompt} disabled={busy} onChange={event => setPrompt(event.target.value)} />
            <p className="text-muted-foreground">Check for sensitive or misleading text. Editing this prompt leaves the recorded conversation unchanged.</p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="case-graders">Graders (JSON)</Label>
            <Textarea id="case-graders" className="font-mono" spellCheck={false} value={grading} disabled={busy} onChange={event => setGrading(event.target.value)} />
            <p className="text-muted-foreground">Check the expected answer. Code graders are unavailable. Model judges cost money when you run the eval.</p>
          </div>
          {!dirty && sets.data && (
            <div className="grid gap-2 border-t pt-4">
              <Label htmlFor="eval-set">Add to eval set</Label>
              <Select value={existing} onValueChange={setExisting} disabled={busy}>
                <SelectTrigger id="eval-set" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="">New set</SelectItem>
                  {sets.data.sets.map(set => <SelectItem key={set.slug} value={set.slug}>{set.slug} · v{set.version} · {plural(set.caseCount, "case")}</SelectItem>)}
                </SelectContent>
              </Select>
              {!existing && <Input aria-label="New set name" placeholder="support-regressions" value={slug} disabled={busy} onChange={event => setSlug(event.target.value)} />}
              <p className="text-muted-foreground">Accepting saves a new version and keeps existing cases. It doesn’t run the eval.</p>
            </div>
          )}
        </SheetBody>
        <ErrorAlert error={error ?? sets.error} className="mx-5 w-auto" />
        {saved && !dirty && <p role="status" className="px-5 pb-3">Draft saved.</p>}
        <SheetFooter>
          <Button variant="outline" disabled={busy} onClick={() => guard.confirm(onClose)}>Cancel</Button>
          {!busy && !dirty && <ConfirmButton size="default" label="Dismiss" title="Dismiss this draft?" description="It won’t appear again when you scan." confirm="Dismiss draft" onConfirm={() => update("dismiss")} />}
          {dirty
            ? <Button disabled={busy} onClick={() => void update("save")}>Save draft</Button>
            : <Button disabled={busy || !sets.data} onClick={() => void update("accept")}>Accept case</Button>}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
