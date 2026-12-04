import { useRef, type ReactNode, type Ref } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { InfoTip } from "@/components/info-tip";
import { CHANNEL_ACCESS, CHANNEL_SCOPES, type ChannelAccessMode, type ChannelLimits, type ChannelScope } from "@/lib/api";
import { revealSoon } from "@/lib/focus";
import {
  type Kind, type CredentialField, thingOf, splitEntries, accessLabel, accessHelp, ALLOW_HELP, ALLOW_PLACEHOLDER, type AccessState,
  scopeLabel, scopeLine, limitFields, type LimitInputs, badLimit, errorId, invalidProps, Field, SecretInput, WarningAlert,
} from "./shared";

const TOKEN_PLACEHOLDER = { slack: "xoxb-…", telegram: "123456789:AA…" };

export function SecretField({ id, kind, field, optional, help, error, invalid = !!error, describedBy = id, value, onChange, inputRef }: {
  id: string;
  kind: "slack" | "telegram";
  field: CredentialField;
  optional?: boolean;
  help?: ReactNode;
  error?: string;
  invalid?: boolean;
  describedBy?: string;
  value: string;
  onChange: (value: string) => void;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const token = field === "botToken";
  const title = token ? "Bot token" : "Signing secret";
  return (
    <Field id={id} label={optional ? `New ${title.toLowerCase()}` : title} optional={optional} help={help} error={error}>
      <SecretInput ref={inputRef} id={id} label={title.toLowerCase()} value={value}
        placeholder={token ? TOKEN_PLACEHOLDER[kind] : undefined}
        {...invalidProps(invalid, describedBy)} onChange={event => onChange(event.target.value)} />
    </Field>
  );
}

/** The four limits (three for HTTP), each with what it caps in an InfoTip. */
export function LimitsFieldset({ kind, value, onChange, checked, idPrefix }: {
  kind: Kind;
  value: LimitInputs;
  onChange: (next: LimitInputs) => void;
  checked: boolean;
  idPrefix: string;
}) {
  const fields = limitFields(kind);
  const invalid = checked && fields.some(field => badLimit(value[field.key]));
  return (
    <fieldset className="grid gap-3">
      <legend className="mb-2 text-[13px]/5 font-medium">Limits</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map(({ key, label, tip }) => {
          const id = `${idPrefix}-limit-${key}`;
          return <div key={key} className="grid content-end gap-1.5">
            <div className="flex items-center gap-1">
              <Label htmlFor={id} className="font-normal">{label}</Label>
              <InfoTip label={`About ${label.toLowerCase()}`}>{tip}</InfoTip>
            </div>
            <Input id={id} inputMode="numeric" className="font-mono" value={value[key]}
              {...invalidProps(checked && badLimit(value[key]), `${idPrefix}-limits`)}
              onChange={event => onChange({ ...value, [key]: event.target.value })} />
          </div>;
        })}
      </div>
      {invalid
        ? <p id={errorId(`${idPrefix}-limits`)} role="alert" className="text-destructive text-xs/4">Limits are whole numbers from 1.</p>
        : <p className="text-muted-foreground text-xs/4">Past a limit per sender, that sender is told once, then ignored until it resets. Past the daily total, only the first sender over it is told.</p>}
    </fieldset>
  );
}

export function AccessField({ kind, value, onChange, error, idPrefix, created, domain, team, limits, listed }: {
  kind: Kind;
  value: AccessState;
  onChange: (next: AccessState) => void;
  /** Shown after a submit that it stopped. */
  error?: string;
  idPrefix: string;
  /** Adding a channel (pairing comes after), rather than editing one. */
  created: boolean;
  /** Email: the domain "My domain" lets in, once someone has paired. */
  domain?: string;
  /** Slack: the workspace the app is in. */
  team?: string;
  /** The per-sender limits, for Anyone's warning. */
  limits?: Partial<ChannelLimits>;
  /** Edit: the list the channel has now (saving a mode other than Allowlist empties it). */
  listed?: string[];
}) {
  const modes = CHANNEL_ACCESS[kind];
  const labelId = `${idPrefix}-access-label`;
  const blockRef = useRef<HTMLDivElement>(null);
  const allowId = `${idPrefix}-allow`;
  const allowError = error && splitEntries(value.allow).length === 0 ? error : undefined;

  function choose(mode: ChannelAccessMode) {
    onChange({ ...value, mode });
    // What the choice adds (the allowlist, Anyone's consent) can open below the fold: bring it into view.
    if (mode === "allowlist" || mode === "anyone") revealSoon(() => blockRef.current, "nearest");
  }

  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-1">
        <span id={labelId} className="text-[13px]/5 font-medium">Who can use it</span>
        {kind === "email" && (
          <InfoTip label="About who can email it" docs="channels">
            We answer only mail we can confirm came from its sender. Unless anyone can use it, mail we can't confirm (some
            forwarding breaks that proof) never reaches the agent, and forwarded mail is answered only when Who can use it
            lets its original sender in.
          </InfoTip>
        )}
      </div>
      <ToggleGroup value={[value.mode]} onValueChange={next => { if (next[0]) choose(next[0] as ChannelAccessMode); }} aria-labelledby={labelId} className="w-full">
        {modes.map(mode => <ToggleGroupItem key={mode} value={mode} className="flex-1 px-2">{accessLabel(kind, mode)}</ToggleGroupItem>)}
      </ToggleGroup>
      {/* "Anyone" says it in its warning, below. */}
      {value.mode !== "anyone" && (
        <p className="text-muted-foreground text-xs/4 text-pretty">
          {accessHelp(kind, value.mode, { created, domain, team })}
          {value.mode !== "allowlist" && listed && listed.length > 0 && ` Saving removes the ${listed.length === 1 ? "person" : `${listed.length} people`} on its list (${listed.join(", ")}).`}
        </p>
      )}
      <div ref={blockRef} className="mt-1 grid scroll-mb-4 gap-2 empty:hidden">
        {value.mode === "allowlist" && (
          <Field id={allowId} label="Allowlist" error={allowError} help={ALLOW_HELP[kind]}>
            <Textarea id={allowId} rows={2} className="font-mono" spellCheck={false}
              placeholder={ALLOW_PLACEHOLDER[kind]} value={value.allow} {...invalidProps(allowError, allowId)}
              onChange={event => onChange({ ...value, allow: event.target.value })} />
          </Field>
        )}
        {value.mode === "anyone" && (
          <WarningAlert title={`Anyone can message this ${thingOf(kind)}`} className="mt-1">
            <p>
              {kind === "slack"
                ? "Anyone who can reach the app can message it, including people from other workspaces in shared channels, and every message spends your credit."
                : kind === "email"
                  ? "Anyone who finds the address can write to it, including the customers whose mail you forward, and every message spends your credit."
                  : "Anyone who finds the bot can message it, and every message spends your credit."}
              {limits?.perSenderPerMinute && limits.perSenderPerDay
                ? ` Each sender can send ${limits.perSenderPerMinute} a minute and ${limits.perSenderPerDay} a day; change that under Advanced.`
                : " The channel's limits still apply."}
            </p>
            <label className="text-foreground mt-2.5 flex items-start gap-2">
              <Checkbox
                className="mt-0.5"
                checked={value.confirmed}
                onCheckedChange={checked => onChange({ ...value, confirmed: checked === true })}
                {...invalidProps(error && !value.confirmed, `${idPrefix}-confirm`)}
              />
              I understand anyone can use it and spend my credit
            </label>
            {error && !value.confirmed && <p id={errorId(`${idPrefix}-confirm`)} role="alert" className="text-destructive mt-1.5 text-xs/4">{error}</p>}
          </WarningAlert>
        )}
      </div>
    </div>
  );
}

export function ScopeField({ kind, value, onChange, id }: { kind: Kind; value: ChannelScope; onChange: (scope: ChannelScope) => void; id: string }) {
  const scopes = CHANNEL_SCOPES[kind].includes(value) ? CHANNEL_SCOPES[kind] : [...CHANNEL_SCOPES[kind], value];
  const items = scopes.map(scope => ({ value: scope, label: scopeLabel(scope, kind) }));
  return (
    <Field
      id={id}
      label="Conversations"
      info={
        <InfoTip label="About conversations" docs="channels">
          {kind === "http"
            ? "Send a threadId with each message to keep a conversation together, or an endUser for one agent per person. Each conversation is an agent of its own, listed in Agents."
            : "Each conversation gets an agent of its own, so it remembers what was said there. They're listed in Agents, with names that start with ch_."}
        </InfoTip>
      }
      help={scopeLine(kind, value)}
    >
      <Select value={value} onValueChange={next => onChange(next as ChannelScope)} items={items}>
        <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {items.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </Field>
  );
}
