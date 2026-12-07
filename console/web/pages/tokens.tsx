import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Check, Loader2, Plus, RotateCw, Trash2 } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PixelButton } from "@/components/ui/pixel-button";
import { RadioGroup, RadioGroupCard } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableName, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { FirstRunPanel } from "@/components/brand";
import { ErrorAlert, PageHeader } from "@/components/common";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu } from "@/components/row-menu";
import { SecretReveal } from "@/components/secret-reveal";
import { SettingsSection, SettingsSections } from "@/components/settings-section";
import { Tag } from "@/components/status";
import { api, useApi, type ApiToken } from "@/lib/api";
import { revealFirstInvalid } from "@/lib/focus";
import { formatDate } from "@/lib/format";
import { userTokens } from "@/lib/onboarding";

/** What a limited key can be allowed to do. The API takes any of these in `scopes` (POST /v2/tokens). */
const SCOPES: { scope: string; label: string; description: string }[] = [
  { scope: "agent:admin", label: "Manage agents", description: "Create, change and delete agents." },
  { scope: "agent:run", label: "Send runs", description: "Start runs and send messages." },
  { scope: "agent:read", label: "Read agents", description: "See agents, their runs and replies." },
  { scope: "agent:input", label: "Answer agents", description: "Reply when an agent asks for input or approval." },
  { scope: "repo:read", label: "Read repositories", description: "Read the files agents keep." },
  { scope: "repo:write", label: "Change repositories", description: "Write and delete those files." },
  { scope: "billing:read", label: "See usage", description: "Read credit, usage and spend." },
];

/** Every key the API makes is `cr_live_`: there are no test keys. */
const NO_TEST_MODE = "Every key is live: there's no test mode.";

/** A server that starts agents and sends them runs needs these three. */
const DEFAULT_SCOPES: string[] = ["agent:admin", "agent:run", "agent:read"];

/** Everything its holder can do: `*`, or `member` for a key a team member made with full access. */
const fullAccess = (scopes: string[] | undefined) => !scopes?.length || scopes.includes("*") || scopes.includes("member");

/**
 * The key's short form for the table: "cr_live_…8f3a…". The API keeps only the key's beginning (account, key id and
 * the first four characters of its secret), so those four tell keys apart, and the closing "…" says the key goes on:
 * they aren't its last four.
 */
function keyHint(prefix: string) {
  const open = /(\.\.\.|…)$/.test(prefix);
  const bare = prefix.replace(/(\.\.\.|…)$/, "");
  return `cr_live_…${bare.slice(-4)}${open ? "…" : ""}`;
}

/** "a", "a and b", "a, b and c". */
const joined = (items: string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** What a new key can do, as the end of a sentence. */
function accessSentence(scopes: string[], member = false) {
  // A member's key can do what the member can: never manage people or billing.
  if (fullAccess(scopes)) return member ? "It can do everything you can as a member." : "It can do everything your account can.";
  const known = SCOPES.filter(entry => scopes.includes(entry.scope)).map(entry => entry.label.toLowerCase());
  const other = scopes.filter(scope => !SCOPES.some(entry => entry.scope === scope));
  return `It can only ${joined([...known, ...other])}.`;
}

/** Opening New key: blank, or to rotate a key (prefilled with its access and "<name> (new)"). */
interface Creating { rotating?: ApiToken }

/**
 * The one confirm for revoking a key, from a row or from a rotation's reveal. It names the key by its hint and says when
 * it was last used, so two keys with one name can't be mixed up and a key still in use is plain to see.
 */
function RevokeDialog({ token, open, onOpenChange, onConfirm }: {
  token?: ApiToken;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const hint = token && <code className="text-foreground font-mono text-xs whitespace-nowrap">{keyHint(token.prefix)}</code>;
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Revoke “{token?.name}”?</AlertDialogTitle>
          <AlertDialogDescription>
            {token?.lastUsedAt
              ? <>This key, {hint}, was last used <RelativeTime value={token.lastUsedAt} className="text-foreground" />. Anything still using it stops working right away. This can't be undone.</>
              : <>This key, {hint}, has never been used. This can't be undone.</>}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>Revoke key</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function CreateKeyDialog({ rotating, onClose, onCreated, onRevoke, member = false }: {
  rotating?: ApiToken;
  onClose: () => void;
  onCreated: () => void;
  /** Revokes a key and reloads the list; throws when the API refuses. */
  onRevoke: (token: ApiToken) => Promise<void>;
  /** A team member makes keys that can do what they can, which leaves out people and billing. */
  member?: boolean;
}) {
  const limitedBefore = !!rotating && !fullAccess(rotating.scopes);
  const [name, setName] = useState(rotating ? `${rotating.name} (new)` : "");
  const [access, setAccess] = useState<"full" | "limited">(limitedBefore ? "limited" : "full");
  const [scopes, setScopes] = useState<string[]>(limitedBefore ? rotating.scopes : DEFAULT_SCOPES);
  const [created, setCreated] = useState<{ token: string; scopes: string[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [revokeError, setRevokeError] = useState<string>();
  // Checked on Create, like every other form: what's missing says so beside its field, and the first takes focus.
  const [checked, setChecked] = useState(false);
  const done = useRef<HTMLButtonElement>(null);
  const limited = access === "limited";
  const nameError = checked && !name.trim() ? "Give the key a name." : undefined;
  const scopesError = checked && limited && scopes.length === 0;

  // A rotated key keeps every scope it had, including ones set through the API that this list doesn't name.
  const options = [
    ...SCOPES,
    ...(limitedBefore ? rotating.scopes : [])
      .filter(scope => !SCOPES.some(entry => entry.scope === scope))
      .map(scope => ({ scope, label: scope, description: `Kept from ${rotating?.name}.` })),
  ];

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setChecked(true);
    if (!name.trim() || (limited && scopes.length === 0)) {
      revealFirstInvalid(event.currentTarget);
      return;
    }
    setBusy(true);
    setError(undefined);
    // Scopes in the order the list shows them, so the table reads the same way.
    const chosen = options.map(entry => entry.scope).filter(scope => scopes.includes(scope));
    try {
      const result = await api<{ token: string; scopes?: string[] }>("/v2/tokens", {
        method: "POST",
        body: limited ? { name: name.trim(), scopes: chosen } : { name: name.trim() },
      });
      setCreated({ token: result.token, scopes: result.scopes ?? (limited ? chosen : ["*"]) });
      onCreated();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revokeOld() {
    if (!rotating) return;
    setRevokeError(undefined);
    try {
      await onRevoke(rotating);
      setRevoked(true);
      // The button that opened the confirm is gone now; Done is what's left to do.
      requestAnimationFrame(() => done.current?.focus());
    } catch (caught) {
      setRevokeError((caught as Error).message);
    }
  }

  const toggle = (scope: string, on: boolean) =>
    setScopes(current => (on ? [...new Set([...current, scope])] : current.filter(entry => entry !== scope)));

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet">
        {created ? (
          <>
            <DialogHeader>
              <DialogTitle>Copy your key now</DialogTitle>
              <DialogDescription>You won't see it again. {accessSentence(created.scopes, member)}</DialogDescription>
            </DialogHeader>
            <SecretReveal value={created.token} docs="authentication" docsLabel="API keys docs">
              Keep it on your server, for example as <code className="text-foreground font-mono text-xs">CAMELRUN_API_KEY</code>,
              never in a browser or phone app.
            </SecretReveal>
            {rotating && (
              <div className="grid gap-3 border-t pt-4">
                {revoked ? (
                  <p role="status" className="flex items-start gap-2 text-[13px]/5">
                    <Check aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    <span><span className="font-medium">{rotating.name}</span> is revoked. Only the new key works now.</span>
                  </p>
                ) : (
                  <p className="text-muted-foreground text-[13px]/5 text-pretty">
                    Once your code uses the new key, revoke <span className="text-foreground font-medium">{rotating.name}</span>.
                    Anything still using it stops working.
                  </p>
                )}
                <ErrorAlert error={revokeError} title="The old key wasn't revoked" className="mb-0" />
              </div>
            )}
            <DialogFooter>
              {rotating && !revoked && (
                <Button variant="outline" onClick={() => setConfirming(true)}>Revoke {rotating.name}</Button>
              )}
              <Button ref={done} variant="outline" onClick={onClose}>Done</Button>
            </DialogFooter>
            {rotating && (
              <RevokeDialog token={rotating} open={confirming} onOpenChange={setConfirming} onConfirm={() => void revokeOld()} />
            )}
          </>
        ) : (
          <form onSubmit={create} noValidate className="grid gap-5">
            <DialogHeader>
              <DialogTitle>{rotating ? `Rotate ${rotating.name}` : "New API key"}</DialogTitle>
              <DialogDescription>
                {rotating
                  ? `It starts with the same access as ${rotating.name}. You'll see the key once, then you can revoke the old one.`
                  : "Give it a name you'll recognize later. You'll see the key once."}
              </DialogDescription>
            </DialogHeader>
            <ErrorAlert error={error} title="The key wasn't created" className="mb-0" />
            <div className="grid gap-2">
              <Label htmlFor="key-name">Name</Label>
              <Input
                id="key-name"
                autoFocus
                autoComplete="off"
                placeholder="Production server"
                value={name}
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? "key-name-error" : undefined}
                onChange={event => setName(event.target.value)}
              />
              {nameError && <p id="key-name-error" role="alert" className="text-destructive text-xs/4">{nameError}</p>}
            </div>
            <div className="grid gap-2">
              <span id="key-access-label" className="text-[13px]/5 font-medium">Access</span>
              <RadioGroup
                aria-labelledby="key-access-label"
                value={access}
                onValueChange={value => setAccess(value as "full" | "limited")}
                className="grid-cols-2 gap-2"
              >
                <RadioGroupCard
                  value="full"
                  title="Full access"
                  description={member ? "Everything you can do as a member, including making other keys." : "Everything your account can do, including making other keys."}
                />
                <RadioGroupCard value="limited" title="Limited" description="Only what you choose." />
              </RadioGroup>
              <Collapsible open={limited}>
                <CollapsibleContent>
                  <fieldset className="grid gap-0.5 pt-2">
                    <legend className="sr-only">What this key can do</legend>
                    {options.map(entry => (
                      <label key={entry.scope} className="hover:bg-muted/50 -mx-1.5 flex cursor-pointer items-start gap-2.5 px-1.5 py-1">
                        <Checkbox
                          className="mt-0.5"
                          checked={scopes.includes(entry.scope)}
                          aria-invalid={scopesError ? true : undefined}
                          aria-describedby={scopesError ? "key-scopes-error" : undefined}
                          onCheckedChange={on => toggle(entry.scope, on)}
                        />
                        <span className="grid min-w-0 flex-1">
                          <span className="flex items-baseline justify-between gap-3">
                            <span className={entry.label === entry.scope ? "font-mono text-xs/5" : "text-[13px]/5 font-medium"}>{entry.label}</span>
                            {entry.label !== entry.scope && <span className="text-muted-foreground font-mono text-xs">{entry.scope}</span>}
                          </span>
                          <span className="text-muted-foreground text-[13px]/5">{entry.description}</span>
                        </span>
                      </label>
                    ))}
                    {limited && scopes.length === 0 && (
                      scopesError
                        ? <p id="key-scopes-error" role="alert" className="text-destructive px-0.5 pt-1 text-xs/4">Choose at least one.</p>
                        : <p className="text-muted-foreground px-0.5 pt-1 text-xs/4">Choose at least one.</p>
                    )}
                  </fieldset>
                </CollapsibleContent>
              </Collapsible>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={busy}>
                {busy && <Loader2 className="animate-spin" />}Create key
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The gap between scope tags (`gap-1`). */
const TAG_GAP = 4;

/**
 * How many tags fit on one line `available` px wide: all of them, or as many as leave room for the "+N" tag after them,
 * and always the first (it truncates rather than leave the cell with only "+N").
 */
export function tagsThatFit(widths: number[], plusWidth: number, available: number, gap = TAG_GAP): number {
  const all = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, widths.length - 1);
  if (all <= available) return widths.length;
  let used = plusWidth;
  let count = 0;
  for (const width of widths) {
    if (used + gap + width > available) break;
    used += gap + width;
    count += 1;
  }
  return Math.max(1, count);
}

/**
 * A limited key's scopes on one line, so the row keeps its height: the tags that fit, then "+N" with every scope in a
 * tooltip. An invisible copy of all the tags measures them; the line refits whenever its cell changes width.
 */
function ScopeTags({ scopes }: { scopes: string[] }) {
  const box = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(scopes.length);
  const key = scopes.join(" ");

  useLayoutEffect(() => {
    const line = box.current;
    const measure = ruler.current;
    if (!line || !measure) return;
    const fit = () => {
      const tags = [...measure.children] as HTMLElement[];
      const plus = tags.pop();
      // Nothing laid out yet (a hidden cell): leave every tag in.
      if (!plus || line.clientWidth === 0) return setShown(scopes.length);
      setShown(tagsThatFit(tags.map(tag => tag.offsetWidth), plus.offsetWidth, line.clientWidth));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(line);
    return () => observer.disconnect();
  }, [key]);

  const hidden = scopes.length - shown;
  return (
    <div ref={box} className="relative flex min-w-0 items-center gap-1 overflow-hidden">
      <div ref={ruler} aria-hidden="true" className="invisible absolute top-0 left-0 flex w-max gap-1">
        {scopes.map(scope => <Tag key={scope}>{scope}</Tag>)}
        <Tag>+{scopes.length}</Tag>
      </div>
      {scopes.slice(0, shown).map(scope => <Tag key={scope} className="shrink">{scope}</Tag>)}
      {hidden > 0 && (
        <Tooltip>
          <TooltipTrigger
            delay={200}
            render={<span tabIndex={0} aria-label={`${hidden} more: ${scopes.slice(shown).join(", ")}`} />}
            className="focus-visible:ring-ring focus-visible:ring-offset-background shrink-0 cursor-default outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
          >
            <Tag>+{hidden}</Tag>
          </TooltipTrigger>
          <TooltipContent side="top">
            <span className="grid gap-0.5 font-mono">{scopes.map(scope => <span key={scope}>{scope}</span>)}</span>
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

function Access({ scopes }: { scopes: string[] }) {
  if (fullAccess(scopes)) return <span>Full access</span>;
  return <ScopeTags scopes={scopes} />;
}

/** The key's hint in full (never cut short), with the stored beginning in a tooltip. */
function KeyHint({ prefix }: { prefix: string }) {
  return (
    <Tooltip>
      <TooltipTrigger delay={300} render={<span tabIndex={0} />} className="text-muted-foreground focus-visible:ring-ring focus-visible:ring-offset-background inline-block min-w-32 cursor-default font-mono text-xs whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
        {keyHint(prefix)}
      </TooltipTrigger>
      <TooltipContent side="top"><span className="font-mono">{prefix}</span></TooltipContent>
    </Tooltip>
  );
}

/** Settings › API keys. `tenant` is no longer shown here (the Account ID lives on Settings › Account). */
export function TokensPage({ role, you }: { tenant?: string; role?: "admin" | "member"; you?: string }) {
  const tokensRes = useApi<{ tokens: ApiToken[] }>("/v2/tokens");
  const [creating, setCreating] = useState<Creating>();
  const [revoking, setRevoking] = useState<ApiToken>();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();

  // The key this console signs in with isn't one of yours to manage: it stays out of the list and the count.
  const raw = tokensRes.data?.tokens;
  const tokens = raw ? userTokens(raw) : undefined;
  const empty = tokens?.length === 0;
  // On a team, who made each key. When any key says, every row makes room for the line, so the rows stay one height.
  const madeBy = tokens?.some(token => madeByName(token));
  function madeByName(token: ApiToken) { return you && token.createdBy?.accountId === you ? "you" : token.createdBy?.name ?? undefined; }

  async function revokeKey(token: ApiToken) {
    await api(`/v2/tokens/${encodeURIComponent(token.id)}`, { method: "DELETE" });
    await tokensRes.reload();
  }

  async function revoke(token: ApiToken) {
    setError(undefined);
    try {
      await revokeKey(token);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  return (
    <>
      <PageHeader
        title="API keys"
        // Two plain sentences: there's no test mode (every key is cr_live_, the API has no test keys, and a key's runs
        // spend real credit), and what a browser or app uses instead (PUT /v2/agents/:key returns the agent's token).
        info={<>
          <p>{NO_TEST_MODE}</p>
          <p>A browser or phone app uses an agent token (<code>agt_tok_…</code>) instead: your server gets one when it creates an agent, and it reaches only that agent.</p>
        </>}
        docs="authentication"
        // The first-key panel says what a key is; the sentence would say it twice.
        description={empty ? undefined : "Your server sends a key with every request. Keep it there, never in a browser or app."}
      />
      <ErrorAlert error={tokensRes.error ?? error} />
      {!tokens ? (
        tokensRes.error ? null : <Skeleton className="h-40 w-full" />
      ) : empty ? (
        <FirstRunPanel
          art="aurora"
          eyebrow="API KEYS"
          title="Create your first key"
          action={<PixelButton size="hero" onClick={() => setCreating({})}>Create API key</PixelButton>}
        >
          Your server uses a key to start agents and send them runs. {NO_TEST_MODE}
        </FirstRunPanel>
      ) : (
        <SettingsSections>
          <SettingsSection
            title="Active keys"
            description="Each key works until you revoke it. To replace one, rotate it: the new key gets the same access."
            actions={<Button onClick={() => setCreating({})}><Plus data-icon="inline-start" />New key</Button>}
          >
            <TableFrame>
              <Table>
                <TableHeader className="hidden sm:table-header-group">
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Name</TableHead>
                    <TableHead>Key</TableHead>
                    <TableHead className="w-[34%]">Access</TableHead>
                    <TableHead numeric>Last used</TableHead>
                    <TableHead numeric className="hidden md:table-cell">Created</TableHead>
                    <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {tokens.map(token => (
                    <TableRow key={token.id} className="max-sm:h-auto" lines={madeBy ? 2 : undefined}>
                      <TableCell className="max-sm:py-2.5 max-sm:whitespace-normal">
                        <TableName className="max-sm:break-words max-sm:whitespace-normal">{token.name}</TableName>
                        {/* On a team, who made a key tells an admin whose it is (and what to clean up when they leave). */}
                        {madeByName(token) && (
                          <span className="text-muted-foreground block truncate text-[13px]/[18px] max-sm:hidden">Made by {madeByName(token)}</span>
                        )}
                        <span className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[13px]/[18px] sm:hidden">
                          <span className="font-mono text-xs whitespace-nowrap">{keyHint(token.prefix)}</span>
                          <span aria-hidden="true">·</span>
                          <span>{fullAccess(token.scopes) ? "Full access" : "Limited access"}</span>
                          <span aria-hidden="true">·</span>
                          <span>{token.lastUsedAt ? <>Used <RelativeTime value={token.lastUsedAt} /></> : "Never used"}</span>
                        </span>
                        {madeByName(token) && (
                          <span className="text-muted-foreground mt-0.5 block text-[13px]/[18px] break-words sm:hidden">Made by {madeByName(token)}</span>
                        )}
                      </TableCell>
                      <TableCell className="hidden sm:table-cell"><KeyHint prefix={token.prefix} /></TableCell>
                      {/* Its width comes from the column, never from the tags: they fit the line instead. */}
                      <TableCell className="hidden max-w-0 sm:table-cell"><Access scopes={token.scopes} /></TableCell>
                      <TableCell numeric className="text-muted-foreground hidden sm:table-cell">
                        {token.lastUsedAt ? <RelativeTime value={token.lastUsedAt} /> : <EmptyCell label="Never used" />}
                      </TableCell>
                      {/* Under 768px the row has room for what tells keys apart and whether they're in use, not when they were made. */}
                      <TableCell numeric className="text-muted-foreground hidden md:table-cell">{formatDate(token.createdAt)}</TableCell>
                      <TableCell className="w-12 text-right max-sm:pt-2.5 max-sm:align-top">
                        <RowMenu
                          label={`Actions for ${token.name}`}
                          items={[
                            {
                              label: "Rotate key",
                              description: "Make a new key with the same access, then revoke this one.",
                              icon: <RotateCw />,
                              onSelect: () => setCreating({ rotating: token }),
                            },
                            {
                              label: "Revoke key",
                              description: "Anything using it stops working right away.",
                              icon: <Trash2 />,
                              destructive: true,
                              onSelect: () => { setRevoking(token); setConfirming(true); },
                            },
                          ]}
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableFrame>
          </SettingsSection>
        </SettingsSections>
      )}
      {creating && (
        <CreateKeyDialog
          rotating={creating.rotating}
          onClose={() => setCreating(undefined)}
          onCreated={() => void tokensRes.reload()}
          onRevoke={revokeKey}
          member={role === "member"}
        />
      )}
      <RevokeDialog
        token={revoking}
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={() => { if (revoking) void revoke(revoking); }}
      />
    </>
  );
}
