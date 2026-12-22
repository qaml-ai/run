import { useId, useRef, useState, type ReactNode } from "react";
import { InlineLink } from "@/components/obs/inline-link";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label, OptionalMark } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { PendingInput } from "@/lib/client/types";
import { revealSoon } from "@/lib/focus";
import { cn } from "@/lib/utils";
import { CONTROL, type Answering } from "./answer";
import { hintFor, initialValues, parseForm, readAnswers, readBack, readDate, readTime, type DateTime, type FieldValue, type FormField } from "./form-fields";
import { agentObject } from "./live";
import { AnswerProblem, heldLook, HoldRow, holdsRow, Mono, off, Section, type Ref } from "./panel-parts";

const sentence = (text: string) => /[.!?…:]$/.test(text) ? text : `${text}.`;
const YES_NO = [{ value: "true", label: "Yes" }, { value: "false", label: "No" }];
/** Whether choices sit side by side on a phone; more or longer ones go in a list that opens. */
const inARow = (options: { label: string }[]) => options.length <= 4
  && options.reduce((width, { label }) => width + 26 + label.length * 7, 0) <= 300;

type Marks = { id: string; "aria-invalid"?: true; "aria-describedby"?: string };

/** The control for one field. `marks` names it, marks it invalid and ties it to the line under it. */
function Control({ field, value, marks, labelId, onChange }: {
  field: FormField; value: FieldValue; marks: Marks; labelId: string; onChange: (value: FieldValue) => void;
}) {
  const typed = { ...marks, autoComplete: "off", "aria-required": field.required || undefined };
  switch (field.kind) {
    case "text":
      return field.long
        ? <Textarea {...typed} value={String(value)} className="bg-background max-h-60 min-h-16 overflow-y-auto" onChange={event => onChange(event.target.value)} />
        : (
          <Input
            {...typed}
            value={String(value)}
            className="bg-background"
            inputMode={field.format === "email" ? "email" : field.format === "uri" ? "url" : undefined}
            autoCapitalize={field.format ? "none" : undefined}
            spellCheck={field.format ? false : undefined}
            onChange={event => onChange(event.target.value)}
          />
        );
    case "number":
      return (
        <Input
          {...typed}
          value={String(value)}
          // Phones' number keys have no minus, so only a field that can't be negative asks for them.
          inputMode={(field.min ?? field.above ?? -1) >= 0 ? field.integer ? "numeric" : "decimal" : undefined}
          className="bg-background max-w-44 tabular-nums"
          onChange={event => onChange(event.target.value)}
        />
      );
    case "date":
      return <Input {...typed} value={String(value)} placeholder="2026-12-28" className="bg-background max-w-44 tabular-nums" onChange={event => onChange(event.target.value)} />;
    case "date-time": {
      const at = value as DateTime;
      const { id, "aria-invalid": wrong, ...rest } = typed;
      return (
        <div role="group" aria-labelledby={labelId} className="flex gap-2">
          <Input {...rest} id={id} aria-invalid={(wrong && !readDate(at.date)) || undefined} aria-label={`${field.label}: date`} value={at.date} placeholder="2026-12-28" className="bg-background max-w-44 tabular-nums" onChange={event => onChange({ ...at, date: event.target.value })} />
          <Input {...rest} aria-invalid={(wrong && !readTime(at.time)) || undefined} aria-label={`${field.label}: time`} value={at.time} placeholder="3:30 PM" className="bg-background max-w-32 tabular-nums" onChange={event => onChange({ ...at, time: event.target.value })} />
        </div>
      );
    }
    case "boolean": case "choice": {
      const options = field.kind === "boolean" ? YES_NO : field.options.map(({ label }, at) => ({ value: String(at), label }));
      if (inARow(options)) {
        return (
          <ToggleGroup aria-labelledby={labelId} aria-describedby={marks["aria-describedby"]} value={value === "" ? [] : [String(value)]} onValueChange={([next]) => onChange(String(next))}>
            {options.map(option => (
              <ToggleGroupItem key={option.value} value={option.value} className={cn("bg-background", marks["aria-invalid"] && "border-destructive")}>
                {option.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        );
      }
      return (
        <Select value={String(value)} items={options} onValueChange={onChange}>
          <SelectTrigger {...marks} aria-labelledby={`${labelId} ${marks.id}`} className="bg-background w-full max-w-sm"><SelectValue placeholder="Choose one" /></SelectTrigger>
          <SelectContent>
            {options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>
      );
    }
    case "choices": {
      const picked = value as string[];
      return (
        <div role="group" aria-labelledby={labelId} aria-describedby={marks["aria-describedby"]} className={cn("grid gap-x-6", field.options.length > 6 && "sm:grid-cols-2")}>
          {field.options.map(({ label }, at) => (
            <label key={at} className="flex cursor-pointer items-start gap-2 py-1 text-[13px]/5">
              <Checkbox
                aria-invalid={marks["aria-invalid"]}
                checked={picked.includes(String(at))}
                onCheckedChange={on => onChange(on ? [...picked, String(at)] : picked.filter(one => one !== String(at)))}
                className="mt-0.5"
              />
              <span className="min-w-0 break-words">{label}</span>
            </label>
          ))}
        </div>
      );
    }
  }
}

function FieldRow({ field, value, problem, onChange }: { field: FormField; value: FieldValue; problem?: string; onChange: (value: FieldValue) => void }) {
  const id = useId();
  const row = useRef<HTMLDivElement>(null);
  const labelId = `${id}-label`;
  const lineId = `${id}-line`;
  const readable = readBack(field, value);
  const hint = hintFor(field);
  const said = [field.description && sentence(field.description), hint && sentence(hint)].filter(Boolean).join(" ");
  // A typed date is read back in words, so a slip shows before it's sent.
  const line = problem ?? ([said, readable && sentence(readable)].filter(Boolean).join(" ") || undefined);
  const named = field.kind === "text" || field.kind === "number" || field.kind === "date" || field.kind === "date-time";
  // A choice in a row can't be switched off, so one that may be left out has a way back to nothing.
  const clearable = !field.required && (field.kind === "boolean" || field.kind === "choice") && value !== "";
  const label = <>{field.label}{!field.required && <>{" "}<OptionalMark /></>}</>;
  return (
    <div ref={row} data-problem={problem ? "" : undefined} className="grid gap-2">
      <div className="flex items-baseline gap-3">
        {named
          ? <Label id={labelId} htmlFor={id} className="block break-words">{label}</Label>
          : <span id={labelId} className="text-[13px]/5 font-medium break-words">{label}</span>}
        {clearable && (
          <span className="shrink-0 text-xs/4">
            <InlineLink onClick={() => {
              onChange("");
              // The link goes with the choice: focus stays in the field.
              row.current?.querySelector<HTMLElement>('[data-slot="toggle-group-item"], [data-slot="select-trigger"]')?.focus();
            }}
            >
              Clear
            </InlineLink>
          </span>
        )}
      </div>
      <Control
        field={field}
        value={value}
        labelId={labelId}
        marks={{ id, ...(problem && { "aria-invalid": true as const }), ...(line && { "aria-describedby": lineId }) }}
        onChange={onChange}
      />
      {line && <p id={lineId} className={cn("text-xs/4 text-pretty break-words", problem ? "text-destructive" : "text-muted-foreground")}>{line}</p>}
    </div>
  );
}

/**
 * An MCP server's form, to fill in and send, or to decline. What you typed lives here, and stays through the hold, Undo
 * and a send that didn't arrive. `otherwise` is shown in its place for a form that can't be drawn exactly as asked.
 */
export function RequestForm({ input, schema, server, asWho, answer, agent, actionsRef, otherwise }: {
  input: PendingInput; schema: Record<string, unknown>; server?: string;
  /** The person the answers go as, when it isn't you. */
  asWho?: string;
  answer: Answering; agent: string | null; actionsRef?: Ref; otherwise: ReactNode;
}) {
  const [fields] = useState(() => parseForm(schema));
  const [values, setValues] = useState(() => initialValues(fields ?? []));
  const [problems, setProblems] = useState<(string | undefined)[]>([]);
  const form = useRef<HTMLFormElement>(null);
  if (!fields) return otherwise;
  const busy = answer.phase !== "ready";
  const change = (at: number, value: FieldValue) => {
    setValues(old => old.with(at, value));
    // The message goes once you change what it's about; Send checks again.
    setProblems(old => old[at] ? old.with(at, undefined) : old);
  };
  const send = () => {
    if (busy) return;
    const { answer: given, problems: found } = readAnswers(fields, values);
    setProblems(found);
    if (!found.some(Boolean)) return answer.decide({ kind: "form", input, fields: given, pressed: "send" });
    revealSoon(() => {
      const row = form.current?.querySelector("[data-problem]");
      return row?.querySelector<HTMLElement>('[aria-invalid="true"], [data-slot="toggle-group-item"]');
    }, "center", element => element.focus({ preventScroll: true }));
  };
  const to = server ? <>the <Mono>{server}</Mono> MCP server</> : "the MCP server that asked";
  return (
    <form
      ref={form}
      noValidate
      onSubmit={event => {
        event.preventDefault();
        send();
      }}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          send();
        }
      }}
    >
      {fields.length > 0 && (
        <Section title="Your answers">
          <div inert={busy} className={cn("mt-3 grid max-w-xl gap-5", busy && off)}>
            {fields.map((field, at) => <FieldRow key={at} field={field} value={values[at]} problem={problems[at]} onChange={value => change(at, value)} />)}
          </div>
        </Section>
      )}
      <p className="text-muted-foreground mt-5 text-[13px]/[18px]">
        {fields.length ? "Your answers go" : "Your answer goes"} to {to}{asWho ? ` as ${asWho}'s` : ""}. If you decline, {agentObject(agent)} carries on without {fields.length ? "them" : "it"}.
      </p>
      {holdsRow(answer) ? (
        <HoldRow answer={answer} agent={agent} actionsRef={actionsRef} className="mt-3.5" />
      ) : (
        <div ref={actionsRef} className="mt-3.5 flex flex-wrap gap-2">
          <Button type="submit" {...{ [CONTROL]: "send" }} aria-disabled={busy || undefined} className={heldLook(answer, "send")}>{fields.length ? "Send" : "Accept"}</Button>
          <Button
            type="button"
            variant="outline"
            {...{ [CONTROL]: "decline" }}
            aria-disabled={busy || undefined}
            className={heldLook(answer, "decline")}
            onClick={() => { if (!busy) answer.decide({ kind: "decline", input, pressed: "decline" }); }}
          >
            Decline
          </Button>
        </div>
      )}
      <AnswerProblem answer={answer} />
    </form>
  );
}
