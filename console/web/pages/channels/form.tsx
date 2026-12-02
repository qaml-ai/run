import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupCard } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Advanced } from "@/components/advanced";
import { ErrorAlert } from "@/components/common";
import { InfoTip } from "@/components/info-tip";
import { SecretReveal } from "@/components/secret-reveal";
import { isDismissal, SheetEditsProvider, useSheetGuard } from "@/components/sheet-guard";
import {
  api, CHANNEL_ACCESS, CHANNEL_SCOPES, isLegacyChannel, type AgentSummary, type Channel, type ChannelScope,
  type Definition,
} from "@/lib/api";
import { revealFirstInvalid, revealSoon } from "@/lib/focus";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { agentSetup, ownAgents } from "@/pages/definitions";
import {
  type Kind, KINDS, KIND_ORDER, channelPath, kindLabel, NONE, AGENT, KindIcon, emailAddress, accountLine, isHttpUrl,
  slugPart, randomSecret, splitEntries, takenName, examplePlaceholder, ownerDomain, type AccessState, accessBody,
  accessProblem, limitFields, DEFAULT_LIMITS, type LimitInputs, limitInputs, badLimit, changedLimits, numericLimits,
  LIMITS, botFather, errorId, invalidProps, Field, sheetTitle, isPhone,
} from "./shared";
import { LimitsFieldset, AccessField, ScopeField } from "./fields";
import { type HeldCode, heldCode } from "./pairing";
import { ChannelView } from "./sheet";

/** Limits typed differently from the ones the form started with. */
const limitsEdited = (limits: LimitInputs, from: LimitInputs) =>
  (Object.keys(from) as (keyof LimitInputs)[]).some(key => limits[key].trim() !== from[key]);

// ---- edit a channel

export function EditChannelSheet({ channel, channels, definitions, onClose, onSaved }: {
  channel: Channel;
  channels?: Channel[];
  definitions?: Definition[];
  onClose: () => void;
  /** Saved: the channel as the API returned it (a new token turns it on, and the response can carry a pairing code). */
  onSaved: (updated?: Channel) => void;
}) {
  const legacy = isLegacyChannel(channel);
  const kind = (channel.adapter ?? "http") as Kind;
  const initialMode = channel.access?.mode ?? CHANNEL_ACCESS[kind][0] ?? "owner";
  const [name, setName] = useState(channel.name);
  const [definition, setDefinition] = useState(channel.definition ?? NONE);
  const [scope, setScope] = useState<ChannelScope>(channel.scope ?? CHANNEL_SCOPES[kind][0]!);
  const [access, setAccess] = useState<AccessState>({
    mode: initialMode, allow: (channel.access?.allow ?? []).join(", "), confirmed: initialMode === "anyone",
  });
  const [limits, setLimits] = useState<LimitInputs>(() => limitInputs(channel.limits));
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const hasAccess = !legacy && kind !== "http";
  const secrets = !legacy && (kind === "telegram" || kind === "slack");
  // Anything typed or picked is an edit, a pasted token included: every way out but Save asks first.
  const dirty = name.trim() !== channel.name || definition !== (channel.definition ?? NONE)
    || scope !== (channel.scope ?? CHANNEL_SCOPES[kind][0]) || access.mode !== initialMode
    || access.allow.trim() !== (channel.access?.allow ?? []).join(", ") || limitsEdited(limits, limitInputs(channel.limits))
    || !!botToken.trim() || !!signingSecret.trim();
  const guard = useSheetGuard(dirty, onClose, `Your edits to ${channel.name} haven't been saved.`, { busy });
  const clash = name.trim() ? takenName(name, channels, channel.id) : undefined;
  const nameError = !name.trim() ? "Give the channel a name." : clash ? `A channel named ${clash.name} already exists.` : undefined;
  const accessError = hasAccess ? accessProblem(access) : undefined;
  const limitError = limitFields(kind).some(field => badLimit(limits[field.key])) ? "Limits are whole numbers from 1." : undefined;
  const credentialError = kind === "slack" && !legacy && !!botToken.trim() !== !!signingSecret.trim()
    ? "Paste both the bot token and the signing secret." : undefined;
  const choices = [...(definitions ?? [])];
  if (channel.definition && !choices.some(def => def.slug === channel.definition)) {
    choices.unshift({ slug: channel.definition } as Definition);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setChecked(true);
    if (nameError || accessError || limitError || credentialError) {
      if (limitError || credentialError) setAdvanced(true);
      revealFirstInvalid(form);
      return;
    }
    const body: Record<string, unknown> = {};
    if (name.trim() !== channel.name) body.name = name.trim();
    const slug = definition === NONE ? null : definition;
    if (slug !== (channel.definition ?? null)) body.definition = slug;
    if (!legacy) {
      if (scope !== channel.scope) body.scope = scope;
      if (hasAccess) {
        const allow = splitEntries(access.allow);
        const was = channel.access;
        const leftOver = access.mode !== "allowlist" && (was?.allow.length ?? 0) > 0;
        if (access.mode !== was?.mode || leftOver || (access.mode === "allowlist" && allow.join("\n") !== (was?.allow ?? []).join("\n"))) {
          body.access = accessBody(access, access.mode !== "allowlist");
        }
      }
      const limitBody = changedLimits(kind, limits, channel.limits);
      if (Object.keys(limitBody).length) body.limits = limitBody;
      if (kind === "telegram" && botToken.trim()) body.credentials = { botToken: botToken.trim() };
      if (kind === "slack" && botToken.trim() && signingSecret.trim()) body.credentials = { botToken: botToken.trim(), signingSecret: signingSecret.trim() };
    }
    if (Object.keys(body).length === 0) {
      onClose();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      onSaved(await api<Channel>(channelPath(channel.id), { method: "PATCH", body }));
    } catch (caught) {
      setError((caught as Error).message);
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  const contents = [
    ...(!legacy ? ["conversations", "limits"] : []),
    ...(secrets ? [kind === "slack" ? "new bot token and signing secret" : "new bot token"] : []),
  ].join(", ");
  const masked = channel.credentials ?? {};

  return (
    <Sheet open onOpenChange={guard.onOpenChange}>
      <SheetContent>
        {guard.prompt}
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
          <SheetHeader>
            <SheetTitle>Edit {channel.name}</SheetTitle>
            <SheetDescription>{[kindLabel(channel), channel.adapter === "email" ? emailAddress(channel) : accountLine(channel)].filter(Boolean).join(" · ")}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <ErrorAlert error={error} title="Nothing was saved" className="mb-0" />
            <Field id="edit-channel-name" label="Name" error={checked ? nameError : clash ? nameError : undefined} help="Only you see it, to tell channels apart.">
              <Input
                id="edit-channel-name"
                autoComplete="off"
                spellCheck={false}
                value={name}
                {...invalidProps((checked && nameError) || clash, "edit-channel-name")}
                onChange={event => setName(event.target.value)}
              />
            </Field>
            <Field
              id="edit-channel-definition"
              label="Answers with"
              help={definition === NONE
                ? "Each conversation's agent uses the default model, with no instructions or tools, from its next message."
                : "Each conversation's agent uses it from its next message, including conversations already going."}
            >
              <Select value={definition} onValueChange={value => setDefinition(String(value))}>
                <SelectTrigger id="edit-channel-definition" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>No definition: default model, no instructions</SelectItem>
                  {choices.length > 0 && (
                    <>
                      <SelectSeparator />
                      <SelectGroup>
                        <SelectLabel>Definitions</SelectLabel>
                        {choices.map(def => <SelectItem key={def.slug} value={def.slug}><span className="font-mono">{def.slug}</span></SelectItem>)}
                      </SelectGroup>
                    </>
                  )}
                </SelectContent>
              </Select>
            </Field>
            {hasAccess && (
              <AccessField
                kind={kind}
                value={access}
                onChange={setAccess}
                error={checked ? accessError : undefined}
                idPrefix="edit-channel"
                created={false}
                domain={ownerDomain(channel.access?.owner)}
                team={channel.account?.team}
                limits={channel.limits}
                listed={channel.access?.allow}
              />
            )}
            {contents && (
              <Advanced contents={contents} open={advanced} onOpenChange={setAdvanced} className="border-t pt-4">
                {!legacy && <ScopeField kind={kind} value={scope} onChange={setScope} id="edit-channel-scope" />}
                {!legacy && <LimitsFieldset kind={kind} value={limits} onChange={setLimits} checked={checked} idPrefix="edit-channel" />}
                {secrets && (
                  <Field
                    id="edit-channel-token"
                    label="New bot token"
                    optional
                    help={masked.botToken ? <>Replaces <code className="font-mono">{masked.botToken}</code>. Saving checks it with {kind === "slack" ? "Slack" : "Telegram"} and turns the channel on.</> : undefined}
                  >
                    <Input
                      id="edit-channel-token"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      placeholder={kind === "slack" ? "xoxb-…" : "123456789:AA…"}
                      value={botToken}
                      {...invalidProps(checked && credentialError && !botToken.trim(), "edit-channel-secret")}
                      onChange={event => setBotToken(event.target.value)}
                    />
                  </Field>
                )}
                {secrets && kind === "slack" && (
                  <Field id="edit-channel-secret" label="New signing secret" optional error={checked ? credentialError : undefined} help="Send both together.">
                    <Input
                      id="edit-channel-secret"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      value={signingSecret}
                      {...invalidProps(checked && credentialError && !signingSecret.trim(), "edit-channel-secret")}
                      onChange={event => setSigningSecret(event.target.value)}
                    />
                  </Field>
                )}
              </Advanced>
            )}
          </SheetBody>
          <SheetFooter>
            <Button type="button" variant="outline" onClick={() => guard.confirm(onClose)}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}Save changes
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

// ---- add a channel

/** What Add channel can start with: a kind (the empty state's buttons), or a replacement for an older Slack channel. */
export interface Starting {
  kind?: Kind;
  name?: string;
  definition?: string;
  replaces?: Channel;
}

/** Props the channel's own sheet needs once Add channel has made it. */
export type ViewHandlers = Pick<Parameters<typeof ChannelView>[0], "onEdit" | "onDelete" | "onNewSlack" | "onChanged">;

export function NewChannelSheet({ starting, channels, definitions, agents, pairings, onPairing, onClose, onCreated, handlers }: {
  starting: Starting;
  channels?: Channel[];
  definitions?: Definition[];
  agents?: AgentSummary[];
  pairings: Record<string, HeldCode>;
  onPairing: (id: string, pairing: HeldCode | undefined) => void;
  onClose: () => void;
  onCreated: (channel: Channel) => void;
  handlers: ViewHandlers;
}) {
  const initialKind = starting.kind;
  const [kind, setKind] = useState<Kind | undefined>(initialKind);
  // The four cards fold into one line once a kind is picked; Change opens them again.
  const [picking, setPicking] = useState(!initialKind);
  const [name, setName] = useState(starting.name ?? "");
  // Nothing is picked until the person picks: a definition, an agent's setup to copy, or no definition.
  const [definition, setDefinition] = useState(starting.definition ?? "");
  const [access, setAccess] = useState<AccessState>({ mode: initialKind === "email" ? "allowlist" : "owner", allow: "", confirmed: false });
  const [scope, setScope] = useState<ChannelScope>("thread");
  const [limits, setLimits] = useState<LimitInputs>(() => limitInputs(initialKind ? DEFAULT_LIMITS[initialKind] : undefined));
  const [botToken, setBotToken] = useState("");
  const [address, setAddress] = useState("");
  const [fromName, setFromName] = useState("");
  const [replyUrl, setReplyUrl] = useState("");
  // HTTP channels start with a signing secret of ours, so their URL alone can't start runs; people can clear it.
  const [startSecret] = useState(randomSecret);
  const [secret, setSecret] = useState(startSecret);
  const [advanced, setAdvanced] = useState(false);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [created, setCreated] = useState<Channel>();
  // The secret made with an HTTP channel: its own step, until Continue.
  const [secretStep, setSecretStep] = useState<string>();
  const [sentSecret, setSentSecret] = useState(false);
  // Set when the channel answers with an agent's setup: the definition made from it, and what couldn't be copied.
  const [copied, setCopied] = useState<{ slug: string; skipped: string[] }>();
  const startable = ownAgents(agents);
  // Definition → the agents of yours that run on it ("support-agent · support-triage runs on it").
  const runsOn = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const agent of startable) if (agent.definition) out.set(agent.definition, [...(out.get(agent.definition) ?? []), agent.key]);
    return out;
  }, [startable]);
  // What the closed Select shows for each choice: the name alone.
  const answerItems = [
    { value: NONE, label: "No definition: default model, no instructions" },
    ...(definitions ?? []).map(def => ({ value: def.slug, label: <span className="font-mono">{def.slug}</span> })),
    ...startable.map(agent => ({ value: `${AGENT}${agent.id}`, label: <span><span className="font-mono">{agent.key}</span><span className="text-muted-foreground"> · a copy</span></span> })),
  ];
  // Nothing to choose from but "No definition" (a new account): it's chosen.
  useEffect(() => {
    if (definition === "" && definitions?.length === 0 && agents && startable.length === 0) setDefinition(NONE);
  }, [definition, definitions, agents, startable.length]);
  const pickedAgent = definition.startsWith(AGENT) ? startable.find(agent => agent.id === definition.slice(AGENT.length)) : undefined;
  // The definition the picked agent runs on, when it still exists: copying would freeze what using it keeps in step.
  const agentDefinition = pickedAgent?.definition && definitions?.some(def => def.slug === pickedAgent.definition) ? pickedAgent.definition : undefined;

  const http = kind === "http";
  // A copied setup is saved as `<agent>-<channel>`, so each channel gets its own and none is overwritten.
  const namePart = slugPart(name);
  const copySlug = pickedAgent && namePart ? `${pickedAgent.key}-${namePart}` : undefined;
  const takenSlug = copySlug && definitions?.some(def => def.slug === copySlug) ? copySlug : undefined;
  // The domain new addresses get, when an email channel already shows it.
  const mailDomain = useMemo(() => {
    const known = channels?.map(emailAddress).find(value => value?.includes("@"));
    return known ? known.slice(known.lastIndexOf("@") + 1) : undefined;
  }, [channels]);

  const clash = name.trim() ? takenName(name, channels) : undefined;
  const nameError = !name.trim() ? "Give the channel a name." : clash ? `A channel named ${clash.name} already exists.` : undefined;
  const answerError = !definition ? "Pick what answers its messages: a definition, an agent's setup, or no definition." : undefined;
  const tokenError = kind === "telegram" && !botToken.trim() ? "Paste the bot token from @BotFather." : undefined;
  const accessError = kind && !http ? accessProblem(access) : undefined;
  const replyError = http && replyUrl.trim() && !isHttpUrl(replyUrl) ? "Use a URL that starts with https://." : undefined;
  const limitError = kind && limitFields(kind).some(field => badLimit(limits[field.key])) ? "Limits are whole numbers from 1." : undefined;
  const invalid = !!(nameError || answerError || tokenError || accessError || replyError || limitError);

  // Anything typed or picked is an edit, a pasted token included, until the channel is made. Picking a kind alone isn't,
  // nor "No definition" when it's the only choice (it's picked for you). Once made, the Slack keys step reports its own.
  const choosable = !!definitions?.length || startable.length > 0;
  const dirty = !created && (
    name.trim() !== (starting.name ?? "").trim() || (choosable && definition !== (starting.definition ?? ""))
    || !!botToken.trim() || !!address.trim() || !!fromName.trim() || !!replyUrl.trim() || secret !== startSecret || !!access.allow.trim()
    || (!!kind && (access.mode !== (kind === "email" ? "allowlist" : "owner") || scope !== CHANNEL_SCOPES[kind][0]
      || limitsEdited(limits, limitInputs(DEFAULT_LIMITS[kind]))))
  );
  const guard = useSheetGuard(dirty, onClose, "Your new channel hasn't been added.", { busy });

  function choose(next: Kind) {
    setKind(next);
    setPicking(false);
    setScope(CHANNEL_SCOPES[next][0]!);
    setLimits(limitInputs(DEFAULT_LIMITS[next]));
    // Email is a public source: it starts on an allowlist. The others start with "only me".
    setAccess({ mode: next === "email" ? "allowlist" : "owner", allow: "", confirmed: false });
    setChecked(false);
    setError(undefined);
    // The fields start where the cards were: take the person to the first one (on phones, without the keyboard).
    revealSoon(() => document.getElementById("channel-name"), "start", element => {
      if (!isPhone()) element.focus({ preventScroll: true });
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!kind) return;
    setChecked(true);
    if (invalid || takenSlug) {
      if (replyError || limitError) setAdvanced(true);
      revealFirstInvalid(form);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      // Answering with an agent's setup: save it as a definition of its own, then use that.
      let slug = definition !== NONE && !pickedAgent ? definition : undefined;
      if (pickedAgent && copySlug) {
        // Read the list again (not the slug, which 404s by design): one made since this sheet opened is never overwritten.
        const { definitions: now } = await api<{ definitions: Definition[] }>("/v2/definitions");
        if (now.some(def => def.slug === copySlug)) {
          throw new Error(`A definition named ${copySlug} already exists. Give the channel another name, or pick that definition instead.`);
        }
        const setup = await agentSetup(pickedAgent.id);
        await api(`/v2/definitions/${encodeURIComponent(copySlug)}`, { method: "PUT", body: setup.config });
        slug = copySlug;
        setCopied({ slug, skipped: setup.skipped });
        setDefinition(slug);
      }
      const settings = {
        ...(address.trim() ? { address: address.trim() } : {}),
        ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
      };
      const sent = http ? secret.trim() : "";
      const limitBody = changedLimits(kind, limits, DEFAULT_LIMITS[kind]);
      const channel = await api<Channel>("/v2/channels", {
        method: "POST",
        body: {
          kind,
          name: name.trim(),
          ...(slug ? { definition: slug } : {}),
          scope,
          ...(!http ? { access: accessBody(access) } : {}),
          ...(kind === "telegram" ? { credentials: { botToken: botToken.trim() } } : {}),
          ...(kind === "email" && Object.keys(settings).length ? { settings } : {}),
          ...(Object.keys(limitBody).length ? { limits: limitBody } : {}),
          ...(http && replyUrl.trim() ? { outboundUrl: replyUrl.trim() } : {}),
          ...(sent ? { secret: sent } : {}),
        },
      });
      const code = heldCode(channel);
      if (code) onPairing(channel.id, code);
      // Our secret is shown once, in a step of its own.
      if (sent) {
        setSecretStep(sent);
        setSentSecret(true);
      }
      setCreated(channel);
      // The form becomes the channel's view (or the secret step): focus goes to its first thing, not to the page.
      revealSoon(
        () => (sent ? document.querySelector<HTMLElement>('[data-slot="sheet-content"] [data-slot="secret-reveal"] button') : sheetTitle()),
        "start",
        element => element.focus({ preventScroll: true }),
      );
      onCreated(channel);
    } catch (caught) {
      setError((caught as Error).message);
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  // Only Continue leaves the secret: Escape, a click outside and the close button don't.
  const dismissable = !secretStep;

  const secretView = created && secretStep && (
    <>
      <SheetHeader>
        <SheetTitle>Copy your signing secret now</SheetTitle>
        <SheetDescription>You won't see it again. If you lose it, add a new channel: a channel's secret can't be changed.</SheetDescription>
      </SheetHeader>
      <SheetBody>
        <SecretReveal value={secretStep} docs="channels" docsLabel="Channels docs">
          Keep it on the server that posts to {created.name}. Sign each request with it, or send your API key instead.
        </SecretReveal>
      </SheetBody>
      <SheetFooter>
        <Button variant="outline" onClick={() => {
          setSecretStep(undefined);
          revealSoon(() => sheetTitle(), "start", element => element.focus({ preventScroll: true }));
        }}>
          Continue
        </Button>
      </SheetFooter>
    </>
  );

  const definitionField = (
    <div className="grid gap-2">
      <Label htmlFor="channel-definition">Answers with</Label>
      <p className="text-muted-foreground -mt-1 text-xs/4 text-pretty">
        Each conversation gets its own agent, made from a definition. A channel can't answer as an agent you already have.
      </p>
      <Select value={definition} onValueChange={value => setDefinition(String(value))} items={answerItems}>
        <SelectTrigger id="channel-definition" className="w-full" {...invalidProps((checked && answerError) || takenSlug, "channel-definition")}>
          <SelectValue placeholder="Pick one" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>No definition: default model, no instructions</SelectItem>
          {(definitions ?? []).length > 0 && (
            <>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel>Definitions</SelectLabel>
                {(definitions ?? []).map(def => {
                  // Which of your agents run on it: the option that stays in step with them.
                  const users = runsOn.get(def.slug);
                  return (
                    <SelectItem key={def.slug} value={def.slug}>
                      <span>
                        <span className="font-mono">{def.slug}</span>
                        {users && <span className="text-muted-foreground"> · {users[0]}{users.length > 1 ? ` and ${users.length - 1} more` : ""} {users.length > 1 ? "run" : "runs"} on it</span>}
                      </span>
                    </SelectItem>
                  );
                })}
              </SelectGroup>
            </>
          )}
          {startable.length > 0 && (
            <>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel>Copy an agent's setup</SelectLabel>
                {startable.map(agent => (
                  <SelectItem key={agent.id} value={`${AGENT}${agent.id}`}>
                    <span><span className="font-mono">{agent.key}</span><span className="text-muted-foreground"> · a copy that won't follow its changes</span></span>
                  </SelectItem>
                ))}
              </SelectGroup>
            </>
          )}
        </SelectContent>
      </Select>
      {checked && answerError ? (
        <p id={errorId("channel-definition")} role="alert" className="text-destructive text-xs/4">{answerError}</p>
      ) : takenSlug ? (
        <p id={errorId("channel-definition")} role="alert" className="text-destructive text-xs/4">
          A definition named {takenSlug} already exists. Give the channel another name, or pick that definition instead.
        </p>
      ) : pickedAgent ? (
        <div className="grid gap-2">
          {agentDefinition && (
            <div className="bg-card flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border px-3 py-2.5">
              <p className="min-w-0 flex-1 text-[13px]/5 text-pretty">
                <span className="font-mono text-xs whitespace-nowrap">{pickedAgent.key}</span> runs on the definition{" "}
                <span className="font-mono text-xs whitespace-nowrap">{agentDefinition}</span>. Use it, and later edits reach this channel too.
              </p>
              <Button type="button" size="sm" onClick={() => setDefinition(agentDefinition)}>
                Use {agentDefinition}
              </Button>
            </div>
          )}
          <p className="text-muted-foreground text-xs/4 text-pretty">
            Saves a copy of <span className="text-foreground font-mono">{pickedAgent.key}</span>'s setup as the definition <span className="text-foreground font-mono">{copySlug ?? `${pickedAgent.key}-…`}</span>. Later changes to the agent won't apply to this channel.
          </p>
        </div>
      ) : definition === NONE ? (
        <p className="text-muted-foreground text-xs/4">
          Its agents use the default model, with no instructions or tools.
          {definitions?.length === 0 && <> To give them instructions and tools, <Link to="definitions" className="text-foreground underline underline-offset-4">make a definition</Link> first.</>}
        </p>
      ) : definition ? (
        <p className="text-muted-foreground text-xs/4">Edits to the definition reach its conversations from their next message.</p>
      ) : null}
    </div>
  );

  const picked = kind ? KINDS[kind] : undefined;
  const kindInfo = kind && (
    <InfoTip label={`What ${kind === "email" ? "an" : "a"} ${KINDS[kind].label} channel can't do yet`} docs="channels">
      {(LIMITS[kind] ?? []).join(" ")}
    </InfoTip>
  );

  const form = (
    <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
      <SheetHeader>
        <SheetTitle>Add channel</SheetTitle>
        <SheetDescription>Each message that arrives starts a run.</SheetDescription>
      </SheetHeader>
      <SheetBody>
        <ErrorAlert error={error} title="The channel wasn't added" className="mb-0" />
        <div className="grid gap-2">
          <div className="flex items-center gap-1">
            <span id="channel-kind-label" className="text-[13px]/5 font-medium">Where do messages come from?</span>
            <InfoTip label="What each kind needs" docs="channels">
              Telegram needs a bot token from @BotFather, and Slack an app you create from our link. Email needs nothing: it
              gets an address of its own. HTTP is for your own server.
            </InfoTip>
          </div>
          <Collapsible open={picking}>
            <CollapsibleContent>
              <RadioGroup
                id="channel-kind"
                aria-labelledby="channel-kind-label"
                value={kind ?? null}
                onValueChange={value => choose(value as Kind)}
                className="grid-cols-1 sm:grid-cols-2"
              >
                {KIND_ORDER.map(value => {
                  const Icon = KINDS[value].icon;
                  return <RadioGroupCard key={value} value={value} icon={<Icon />} title={KINDS[value].label} description={KINDS[value].card} />;
                })}
              </RadioGroup>
            </CollapsibleContent>
          </Collapsible>
          <Collapsible open={!picking && !!picked}>
            <CollapsibleContent>
              {picked && kind && (
                <div className="bg-card flex min-w-0 items-center gap-3 border px-3 py-2.5">
                  <KindIcon kind={kind} className="text-foreground" />
                  <p className="min-w-0 flex-1 text-[13px]/5">
                    <span className="font-medium">{picked.label}</span>
                    <span className="text-muted-foreground"> · {picked.card}</span>
                  </p>
                  {kindInfo}
                  <Button type="button" size="sm" variant="outline" onClick={() => setPicking(true)}>Change</Button>
                </div>
              )}
              {/* What comes after adding it, said with the kind it belongs to. */}
              {kind === "slack" && (
                <p className="text-muted-foreground pt-2 text-xs/4 text-pretty">
                  {access.mode === "owner"
                    ? "Four steps after you add it: create the Slack app from our link, paste its bot token and signing secret, pair with it from Slack, then invite it to a channel."
                    : "Three steps after you add it: create the Slack app from our link, paste its bot token and signing secret, then invite it to a channel."}
                </p>
              )}
            </CollapsibleContent>
          </Collapsible>
        </div>
        {kind && (
          <>
            <Field id="channel-name" label="Name" error={checked ? nameError : clash ? nameError : undefined} help="Only you see it, to tell channels apart.">
              <Input
                id="channel-name"
                autoComplete="off"
                spellCheck={false}
                placeholder={examplePlaceholder(kind, channels)}
                className="scroll-mt-4"
                value={name}
                {...invalidProps((checked && nameError) || clash, "channel-name")}
                onChange={event => setName(event.target.value)}
              />
            </Field>
            {kind === "telegram" && (
              <Field
                id="channel-bot-token"
                label="Bot token"
                error={checked ? tokenError : undefined}
                help={<>Message {botFather} on Telegram, send <code className="text-foreground font-mono">/newbot</code>, and paste the token it gives you.</>}
              >
                <Input
                  id="channel-bot-token"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="123456789:AA…"
                  className="font-mono"
                  value={botToken}
                  {...invalidProps(checked && tokenError, "channel-bot-token")}
                  onChange={event => setBotToken(event.target.value)}
                />
              </Field>
            )}
            {kind === "email" && (
              <div className="grid gap-5">
                <Field id="channel-address" label="Address" optional help="Leave it empty and we pick one.">
                  <div className="flex min-w-0 items-stretch">
                    <Input
                      id="channel-address"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="support"
                      className={cn("min-w-0 font-mono", mailDomain && "border-r-0")}
                      value={address}
                      onChange={event => setAddress(event.target.value)}
                    />
                    {mailDomain && (
                      <span className="bg-muted text-muted-foreground flex shrink-0 items-center border px-2 font-mono text-xs">@{mailDomain}</span>
                    )}
                  </div>
                </Field>
                <Field id="channel-from-name" label="Sender name" optional help="Shown on its replies.">
                  <Input id="channel-from-name" autoComplete="off" placeholder="Support" value={fromName} onChange={event => setFromName(event.target.value)} />
                </Field>
                <p className="text-muted-foreground text-[13px]/5 text-pretty">
                  To answer mail sent to your own address (like support@yourcompany.com), forward it here. Forwarded mail keeps
                  the customer as its sender, so choose Anyone below to answer your customers.
                </p>
              </div>
            )}
            {definitionField}
            {!http && (
              <AccessField kind={kind} value={access} onChange={setAccess} error={checked ? accessError : undefined} idPrefix="channel" created limits={numericLimits(limits)} />
            )}
            <Advanced
              contents={http ? "conversations, limits, reply URL, signing secret" : "conversations, limits"}
              open={advanced}
              onOpenChange={setAdvanced}
              className="border-t pt-4"
            >
              <ScopeField kind={kind} value={scope} onChange={setScope} id="channel-scope" />
              <LimitsFieldset kind={kind} value={limits} onChange={setLimits} checked={checked} idPrefix="channel" />
              {http && (
                <>
                  <Field
                    id="channel-reply"
                    label="Reply URL"
                    optional
                    error={checked ? replyError : undefined}
                    help="We also POST each reply here as JSON, signed. Without one, read the reply from the response."
                  >
                    <Input
                      id="channel-reply"
                      type="url"
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      placeholder="https://example.com/replies"
                      value={replyUrl}
                      {...invalidProps(checked && replyError, "channel-reply")}
                      onChange={event => setReplyUrl(event.target.value)}
                    />
                  </Field>
                  <Field
                    id="channel-secret"
                    label="Signing secret"
                    optional
                    warning={!secret.trim() ? "Without a secret, anyone who has this channel's URL can start runs on your account." : undefined}
                    help="Locks the URL: only requests with your API key or a valid signature get in. You'll see it once more after you add the channel."
                  >
                    <div className="flex gap-2">
                      <Input
                        id="channel-secret"
                        autoComplete="off"
                        spellCheck={false}
                        className="font-mono"
                        placeholder="No secret"
                        value={secret}
                        onChange={event => setSecret(event.target.value)}
                      />
                      <Button type="button" variant="outline" onClick={() => setSecret(randomSecret())}>Generate</Button>
                    </div>
                  </Field>
                </>
              )}
            </Advanced>
          </>
        )}
      </SheetBody>
      <SheetFooter>
        <Button type="button" variant="outline" onClick={() => guard.confirm(onClose)}>Cancel</Button>
        <Button type="submit" disabled={busy || !kind}>
          {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}Add channel
        </Button>
      </SheetFooter>
    </form>
  );

  const content = secretView || (created ? (
    <ChannelView
      listed={created}
      pairing={pairings[created.id]}
      onPairing={pairing => onPairing(created.id, pairing)}
      created={{ copied, replaces: starting.replaces, secret: http ? sentSecret : undefined }}
      {...handlers}
      // Done, Edit and New Slack channel leave the view: keys pasted in it ask first.
      onClose={() => guard.confirm(onClose)}
      onEdit={channel => guard.confirm(() => handlers.onEdit(channel))}
      onNewSlack={from => guard.confirm(() => handlers.onNewSlack(from))}
    />
  ) : form);

  return (
    <Sheet open onOpenChange={(open, details) => {
      if (!open && !dismissable && isDismissal(details)) return;
      guard.onOpenChange(open, details);
    }}>
      <SheetContent
        showCloseButton={dismissable}
        // A kind given (the empty state's buttons, a replacement): its first field. Otherwise the first kind.
        initialFocus={() => (starting.kind ? document.getElementById("channel-name") : document.querySelector<HTMLElement>("#channel-kind [role=radio]")) ?? true}
      >
        {guard.prompt}
        <SheetEditsProvider value={guard.report}>{content}</SheetEditsProvider>
      </SheetContent>
    </Sheet>
  );
}
