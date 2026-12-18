import { StatusDot } from "@/components/obs/status-dot";
import { Suspense, useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Bot, Clock, Copy, Globe, Info, Mail, MessageSquare, Plus, Send, Trash2, Webhook } from "lucide-react";
import { Advanced } from "@/components/advanced";
import { Address, AuthMessage, HelpNote, MoreHelp, RetryButton, TextLink } from "@/components/auth-message";
import { PasswordInput } from "@/components/password-input";
import { ResendVerificationLink, SendLinkButton } from "@/components/verify-email";
import { LineLabel } from "@/components/charts";
import { CodeBlock, ConfirmButton, EmptyState, ErrorAlert, Stats } from "@/components/common";
import { DocsLink, InfoTip } from "@/components/info-tip";
import { ModelCombobox } from "@/components/model-combobox";
import { DefinitionCombobox, type DefinitionOption } from "@/components/definition-combobox";
import { IntegrationsHeader } from "@/components/console-nav";
import { DetailHeader, LinkTabs, PageHeader, TabIntro } from "@/components/page-header";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu } from "@/components/row-menu";
import { SecretReveal } from "@/components/secret-reveal";
import { SettingsRow, SettingsRows, SettingsSection, SettingsSections } from "@/components/settings-section";
import { Status, StatusBadge, Tag } from "@/components/status";
import { ToolPicker } from "@/components/tool-picker";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { CreditRecoveryAlert } from "@/components/credit-recovery-alert";
import { useBillingContext } from "@/lib/billing-context";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Avatar, AvatarFallback, initials } from "@/components/ui/avatar";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Disclosure } from "@/components/disclosure";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PixelButton } from "@/components/ui/pixel-button";
import { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { RadioGroup, RadioGroupCard, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { EmptyCell, RefLink, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { BuiltinSuite, Model } from "@/lib/api";
import { formatTokens, formatUsd, formatUsdPrecise } from "@/lib/format";
import { STATUS, agentStatus, planLabel, runStatus } from "@/lib/status";
import { usePreview } from "@/lib/preview";
import { cn, lazyNamed, PIXEL_STYLE } from "@/lib/utils";

const GalleryCharts = lazyNamed(() => import("./dev-gallery-charts"), "GalleryCharts");

/**
 * Every primitive and shared composite, for design review. Not in the nav; main.tsx serves it at /console/__gallery.
 * It follows the system color scheme like the console, with a switch to force light or dark.
 */
export function DevGallery() {
  const preview = usePreview();
  const [theme, setTheme] = useState<"system" | "light" | "dark">("system");
  useEffect(() => {
    if (theme === "system") {
      const query = matchMedia("(prefers-color-scheme: dark)");
      document.documentElement.classList.toggle("dark", query.matches);
      return;
    }
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  return (
    <div className="bg-background text-foreground min-h-dvh">
      <div className="mx-auto max-w-5xl px-4 py-8 md:px-10 md:py-12">
        <PageHeader
          title="Components"
          description="Every primitive and shared piece of the console, as pages use them. Not linked from the nav."
          actions={
            <ToggleGroup size="sm" value={[theme]} onValueChange={value => setTheme(value[0] as typeof theme)} aria-label="Color scheme">
              <ToggleGroupItem value="system">System</ToggleGroupItem>
              <ToggleGroupItem value="light">Light</ToggleGroupItem>
              <ToggleGroupItem value="dark">Dark</ToggleGroupItem>
            </ToggleGroup>
          }
        />
        <div className="flex flex-col gap-14">
          <TypeSection />
          <ButtonSection />
          <FieldSection />
          <ChoiceSection />
          <StatusSection />
          <HelpSection />
          <HeaderSection />
          <SurfaceSection />
          {preview && (
            <Section id="charts" title="Charts">
              <Suspense fallback={null}><GalleryCharts /></Suspense>
            </Section>
          )}
          <SettingsGallerySection />
          <EmptySection />
          <SecretSection />
          <CodeSection />
          <ToolSection />
          <AlertSection />
          <AccountEmailSection />
          <DisclosureSection />
          <OverlaySection />
        </div>
      </div>
    </div>
  );
}

function Section({ id, title, note, children }: { id: string; title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-8">
      <p className="text-muted-foreground mb-1 text-[10px] tracking-[0.3em] uppercase" style={PIXEL_STYLE}>{id}</p>
      <h2 id={`${id}-title`} className="text-base/6 font-semibold">{title}</h2>
      {note && <p className="text-muted-foreground mt-1 max-w-2xl text-[13px]/[18px]">{note}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

/** A demo area: the page ground with a hairline frame, so components sit where they will live. */
function Specimen({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("border border-dashed p-5 sm:p-6", className)}>{children}</div>;
}

function Caption({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mb-2 text-xs/4">{children}</p>;
}

function TypeSection() {
  const rows: [string, ReactNode][] = [
    ["Page title · 24/32 semibold", <p className="text-2xl/8 font-semibold">Agents</p>],
    ["Section title · 16/24 semibold", <p className="text-base/6 font-semibold">Daily spend</p>],
    ["Panel and dialog title · 15/22 semibold", <p className="text-[15px]/[22px] font-semibold">New agent</p>],
    ["Body · 14/20", <p className="text-sm/5">An agent is a conversation that keeps its memory and files between runs.</p>],
    ["Meta · 13/18 muted", <p className="text-muted-foreground text-[13px]/[18px]">$1.67 spent this month</p>],
    ["Caption · 12/16 muted", <p className="text-muted-foreground text-xs/4">Days are UTC.</p>],
    ["Eyebrow, table head, badge · Silkscreen 10", <p className="text-muted-foreground text-[10px] tracking-[0.18em] uppercase" style={PIXEL_STYLE}>Last active</p>],
    ["Code and ids · Geist Mono 13/20", <p className="font-mono text-[13px]/5">anthropic/claude-sonnet-4-5</p>],
    ["Figures · Geist Mono 24/32", <p className="font-mono text-2xl/8 font-medium tabular-nums">{formatUsd(47.83)}</p>],
  ];
  return (
    <Section id="type" title="Type scale" note="Controls and card text never go below 13px. Silkscreen is for labels, never for data.">
      <Specimen className="divide-y p-0 sm:p-0">
        {rows.map(([label, sample]) => (
          <div key={label} className="grid gap-1 px-5 py-3 sm:grid-cols-[16rem_1fr] sm:items-baseline sm:gap-6">
            <span className="text-muted-foreground text-xs/4">{label}</span>
            {sample}
          </div>
        ))}
      </Specimen>
    </Section>
  );
}

const VARIANTS = ["default", "outline", "secondary", "ghost", "destructive", "link"] as const;

function ButtonSection() {
  return (
    <Section id="buttons" title="Buttons" note="lg 40/14 for first-run steps, default 32/13 for headers and dialogs, sm 28/13 for toolbars; icon 32 and icon-sm 28. One primary per view. Destructive is solid alert red (darkened for white words), only for confirming a delete, discarding edits, and the Danger zone.">
      <Specimen className="overflow-x-auto">
        <table className="w-full min-w-[640px] border-separate border-spacing-y-3 text-left">
          <thead>
            <tr className="text-muted-foreground text-[10px] tracking-[0.18em] uppercase" style={PIXEL_STYLE}>
              <th className="font-normal">Variant</th><th className="font-normal">lg</th><th className="font-normal">default</th><th className="font-normal">sm</th><th className="font-normal">icon · icon-sm</th>
            </tr>
          </thead>
          <tbody>
            {VARIANTS.map(variant => (
              <tr key={variant}>
                <td className="text-muted-foreground pr-4 font-mono text-xs">{variant}</td>
                <td className="pr-4"><Button variant={variant} size="lg">Run your first agent</Button></td>
                <td className="pr-4"><Button variant={variant}><Plus data-icon="inline-start" />New agent</Button></td>
                <td className="pr-4"><Button variant={variant} size="sm">Export CSV</Button></td>
                <td>
                  <div className="flex items-center gap-2">
                    <Button variant={variant} size="icon" aria-label="Copy"><Copy /></Button>
                    <Button variant={variant} size="icon-sm" aria-label="Copy"><Copy /></Button>
                  </div>
                </td>
              </tr>
            ))}
            <tr>
              <td className="text-muted-foreground pr-4 font-mono text-xs">disabled</td>
              <td className="pr-4"><Button size="lg" disabled>Run your first agent</Button></td>
              <td className="pr-4"><Button disabled>New agent</Button></td>
              <td className="pr-4"><Button size="sm" variant="outline" disabled>Export CSV</Button></td>
              <td />
            </tr>
          </tbody>
        </table>
      </Specimen>
      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Specimen>
          <Caption>40px: Button lg beside PixelButton lg and hero</Caption>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="lg">Create API key</Button>
            <PixelButton size="lg">Continue</PixelButton>
            <PixelButton size="hero">Sign in</PixelButton>
          </div>
        </Specimen>
        <Specimen>
          <Caption>32px: Button, Input, Select and PixelButton line up</Caption>
          <div className="flex flex-wrap items-center gap-2">
            <Input className="w-36" placeholder="Search agents" aria-label="Search agents" />
            <Select defaultValue="30">
              <SelectTrigger aria-label="Range"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="7">Last 7 days</SelectItem>
                <SelectItem value="30">Last 30 days</SelectItem>
              </SelectContent>
            </Select>
            <Button>Save</Button>
            <PixelButton>Pay</PixelButton>
          </div>
        </Specimen>
        <Specimen>
          <Caption>28px: toolbar size</Caption>
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup size="sm" defaultValue={["all"]} aria-label="Show">
              <ToggleGroupItem value="all">All</ToggleGroupItem>
              <ToggleGroupItem value="running">Running</ToggleGroupItem>
            </ToggleGroup>
            <Select defaultValue="7">
              <SelectTrigger size="sm" aria-label="Range"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="7">7 days</SelectItem>
                <SelectItem value="30">30 days</SelectItem>
              </SelectContent>
            </Select>
            <Button size="sm" variant="outline">Export</Button>
            <PixelButton size="sm">Go</PixelButton>
          </div>
        </Specimen>
      </div>
    </Section>
  );
}

const MODELS: Model[] = [
  ["anthropic", "claude-sonnet-4-5", 3, 15, true], ["anthropic", "claude-opus-4-1", 15, 75, true], ["anthropic", "claude-haiku-4-5", 1, 5, true],
  ["openai", "gpt-5", 1.25, 10, true], ["openai", "gpt-5-mini", 0.25, 2, true],
  ["gemini", "gemini-2.5-flash", 0.3, 2.5, true],
  ["xai", "grok-4", 3, 15, false], ["mistral", "mistral-large-latest", 2, 6, false],
].map(([provider, modelId, input, output, available]) => ({
  id: `${provider}/${modelId}`, provider: provider as string, modelId: modelId as string, input: ["text"],
  cost: { input: input as number, output: output as number }, available: available as boolean,
}));

const ANSWER_OPTIONS: DefinitionOption[] = [
  { value: "none", label: "No definition", meta: "default model, no instructions" },
  { value: "support", label: "support", mono: true, group: "Definitions", meta: "support-triage and 2 more run on it", keywords: "support-triage" },
  { value: "research", label: "research", mono: true, group: "Definitions" },
  { value: "agent:1", label: "support-triage", mono: true, group: "Copy an agent's setup", meta: "a copy that won't follow its changes", chosenMeta: "a copy" },
  { value: "agent:2", label: "weekly-digest", mono: true, group: "Copy an agent's setup", meta: "a copy that won't follow its changes", chosenMeta: "a copy" },
];

function FieldSection() {
  const [model, setModel] = useState("anthropic/claude-sonnet-4-5");
  const [empty, setEmpty] = useState("");
  const [required, setRequired] = useState("openai/gpt-5");
  const [answers, setAnswers] = useState("support");
  return (
    <Section id="fields" title="Fields" note="32px, 13px text (16px on phones so iOS doesn't zoom). Labels are 13px medium; a non-obvious label gets an InfoTip; a field you can leave empty ends its label with “(optional)” and nothing else marks it. Placeholders sit one step lighter than typed text. Advanced names what's inside it.">
      <Specimen>
        <div className="grid max-w-xl gap-5">
          <div className="grid gap-2">
            <div className="flex items-center gap-1">
              <Label htmlFor="g-name">Name</Label>
              <InfoTip label="About the name" docs="concepts" docsLabel="Agents docs">
                Your code uses this name to find the agent. In the API it is the agent's <code>key</code>.
              </InfoTip>
            </div>
            <Input id="g-name" className="font-mono" defaultValue="support-triage" />
            <p className="text-muted-foreground text-xs/4">Letters, numbers and dashes.</p>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="g-name-empty">Name, empty</Label>
            <Input id="g-name-empty" className="font-mono" placeholder="e.g. support-bot" />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="g-model">Model</Label>
            <ModelCombobox id="g-model" value={model} onChange={setModel} models={MODELS} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="g-model-empty">Model, left empty</Label>
            <ModelCombobox id="g-model-empty" value={empty} onChange={setEmpty} models={MODELS} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="g-model-required">Model, required (clearable=false)</Label>
            <ModelCombobox id="g-model-required" value={required} onChange={setRequired} models={MODELS} clearable={false} placeholder="Pick a model" />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="g-answers">Answers with (DefinitionCombobox)</Label>
            <DefinitionCombobox
              id="g-answers"
              value={answers}
              onChange={setAnswers}
              options={ANSWER_OPTIONS}
              searchPlaceholder="Search definitions and agents"
              label="Definitions and agents"
            />
            <p className="text-muted-foreground text-xs/4">Searchable, at the field's width. The page passes the rows and their groups.</p>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="g-instructions">Instructions</Label>
            <Textarea id="g-instructions" rows={3} defaultValue="Read new support tickets, tag them and draft a first reply." />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="g-instructions-empty">Instructions, empty</Label>
            <Textarea id="g-instructions-empty" rows={3} placeholder="You are a concise, helpful assistant." />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="g-limit">Spend limit</Label>
            <Input id="g-limit" aria-invalid defaultValue="-5" className="w-32 font-mono" />
            <p className="text-destructive text-xs/4">Use an amount above $0.</p>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="g-reply" optional>Reply URL</Label>
            <Input id="g-reply" className="font-mono" placeholder="https://example.com/replies" />
            <p className="text-muted-foreground text-xs/4">Without one, read the reply from the response.</p>
          </div>
          <Advanced contents="repository, model key set" className="border-t pt-4">
            <div className="grid gap-2">
              <Label htmlFor="g-adv-keyset" optional>Model key set</Label>
              <Input id="g-adv-keyset" className="font-mono" placeholder="default" />
            </div>
          </Advanced>
        </div>
      </Specimen>
    </Section>
  );
}

function ChoiceSection() {
  const [kind, setKind] = useState("telegram");
  return (
    <Section id="choices" title="Choices" note="Four or fewer short choices are a ToggleGroup, outlined in ink when chosen, never filled black. Choosing a kind before its fields is a RadioGroupCard: the chosen card has a 2px ink border and an 8px ink square. A checked box fills with ink and shows a check. Plain radios only where neither fits.">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Specimen>
          <Caption>Checkbox: off, on, mixed, disabled</Caption>
          <div className="flex flex-wrap items-center gap-6">
            <label className="flex items-center gap-2 text-[13px]"><Checkbox />Files</label>
            <label className="flex items-center gap-2 text-[13px]"><Checkbox defaultChecked />Bash</label>
            <label className="flex items-center gap-2 text-[13px]"><Checkbox indeterminate />Some</label>
            <label className="flex items-center gap-2 text-[13px]"><Checkbox disabled defaultChecked />Locked</label>
          </div>
          <Caption><span className="mt-6 block">Radio group</span></Caption>
          <RadioGroup defaultValue="30" aria-label="Usage range">
            {[["7", "7 days"], ["30", "30 days"], ["90", "90 days"]].map(([value, label]) => (
              <label key={value} className="flex items-center gap-2 text-[13px]"><RadioGroupItem value={value} />{label}</label>
            ))}
          </RadioGroup>
          <Caption><span className="mt-6 block">Switch</span></Caption>
          <div className="flex items-center gap-2">
            <Switch id="g-switch" defaultChecked />
            <Label htmlFor="g-switch">Enabled</Label>
          </div>
        </Specimen>
        <Specimen>
          <Caption>RadioGroupCard: pick a kind first</Caption>
          <RadioGroup value={kind} onValueChange={value => setKind(value as string)} aria-label="Channel kind" className="grid-cols-1 sm:grid-cols-2">
            <RadioGroupCard value="telegram" icon={<Send />} title="Telegram" description="A bot people message on Telegram." />
            <RadioGroupCard value="slack" icon={<MessageSquare />} title="Slack" description="Answers @mentions and DMs, through a Slack app you make." />
            <RadioGroupCard value="email" icon={<Mail />} title="Email" description="An address of its own that answers emails." />
            <RadioGroupCard value="http" icon={<Globe />} title="HTTP" description="Your app posts messages and gets the reply back." />
          </RadioGroup>
          <Caption><span className="mt-6 block">ToggleGroup, default and sm</span></Caption>
          <div className="flex flex-wrap items-center gap-3">
            <ToggleGroup defaultValue={["available"]} aria-label="Models">
              <ToggleGroupItem value="available">Available</ToggleGroupItem>
              <ToggleGroupItem value="all">All</ToggleGroupItem>
            </ToggleGroup>
            <ToggleGroup size="sm" defaultValue={["model"]} aria-label="Group by">
              <ToggleGroupItem value="model">By model</ToggleGroupItem>
              <ToggleGroupItem value="day">By day</ToggleGroupItem>
            </ToggleGroup>
            <ToggleGroup defaultValue={["daily"]} aria-label="When">
              <ToggleGroupItem value="interval">Interval</ToggleGroupItem>
              <ToggleGroupItem value="daily">Daily</ToggleGroupItem>
              <ToggleGroupItem value="weekdays">Weekdays</ToggleGroupItem>
              <ToggleGroupItem value="custom">Custom</ToggleGroupItem>
            </ToggleGroup>
          </div>
        </Specimen>
      </div>
    </Section>
  );
}

function StatusSection() {
  return (
    <Section id="status" title="Status and data" note="Status draws a badge for live or attention states (Queued is a hollow square plus the word, StatusDot) and muted words for normal ones (Idle, Done, Stopped, Waiting), so a status is never blank. Tag holds data in its own case.">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Specimen>
          <Caption>StatusBadge</Caption>
          <div className="flex flex-wrap items-center gap-3">
            <StatusBadge status={agentStatus({ running: true })} />
            <StatusBadge status={runStatus("failed")} />
            <StatusBadge tone="outline">{planLabel("scale")}</StatusBadge>
          </div>
          <Caption><span className="mt-6 block">Status: the same states in a table cell</span></Caption>
          <div className="flex flex-wrap items-center gap-4">
            <Status status={agentStatus({ running: true })} />
            <Status status={agentStatus({ running: false })} />
            <Status status={runStatus("completed")} />
            <Status status={runStatus("cancelled")} />
            <Status status={runStatus("input_required")} />
            <Status status={runStatus("failed")} />
          </div>
          <Caption><span className="mt-6 block">StatusDot: a square plus the word, for a session's state</span></Caption>
          <div className="flex flex-wrap items-center gap-4">
            <StatusDot tone="live">Running</StatusDot>
            <StatusDot tone="ink">Waiting for an answer</StatusDot>
            <StatusDot tone="hollow">Queued</StatusDot>
          </div>
          <Caption><span className="mt-6 block">Avatar: sm, default, lg</span></Caption>
          <div className="flex items-center gap-3">
            {(["sm", "default", "lg"] as const).map(size => (
              <Avatar key={size} size={size}><AvatarFallback>{initials("Maya Okafor")}</AvatarFallback></Avatar>
            ))}
            <span className="text-[13px]">Maya Okafor</span>
          </div>
        </Specimen>
        <Specimen>
          <Caption>Tag</Caption>
          <div className="flex flex-wrap items-center gap-2">
            <Tag>support-triage</Tag>
            <Tag>web_fetch</Tag>
            <Tag>run.completed</Tag>
            <Tag>agent:write</Tag>
            <Tag icon={<Webhook />}>refs/heads/main</Tag>
            <a href="#status" className="outline-none"><Tag>invoice-extractor ↗</Tag></a>
          </div>
          <Caption><span className="mt-6 block">Numbers and times</span></Caption>
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-[13px]/5">
            <dt className="text-muted-foreground">Money</dt><dd className="font-mono">{formatUsd(1234.5)} · {formatUsd(0.004)} · tooltip {formatUsdPrecise(0.0004)}</dd>
            <dt className="text-muted-foreground">Tokens</dt><dd className="font-mono">{formatTokens(56607)} · {formatTokens(3_000_000)}</dd>
            <dt className="text-muted-foreground">Relative</dt><dd><RelativeTime value={Date.now() - 2 * 3600_000} /> · <RelativeTime value={Date.now() - 9 * 86400_000} /></dd>
          </dl>
        </Specimen>
      </div>
    </Section>
  );
}

function HelpSection() {
  return (
    <Section id="help" title="Help" note="InfoTip opens on hover after 150ms, on focus and on tap; a click pins it. Two sentences and a docs link that names its page.">
      <Specimen className="min-h-64">
        <div className="flex flex-wrap items-start gap-x-16 gap-y-6">
          <div className="flex items-center gap-2">
            <span className="text-2xl/8 font-semibold">Agents</span>
            <InfoTip label="About agents" docs="concepts" docsLabel="Agents docs" side="right" defaultOpen>
              An agent is a conversation that keeps its history, files and settings. It sleeps when idle and wakes when you send it a run.
            </InfoTip>
          </div>
          <div className="ml-auto flex flex-col items-start gap-3 sm:ml-0 sm:pl-72">
            <Tooltip>
              <TooltipTrigger render={<Button variant="outline" size="sm" />}>Tooltip</TooltipTrigger>
              <TooltipContent>Nov 17 · $2.41</TooltipContent>
            </Tooltip>
            <HoverCard>
              <HoverCardTrigger href="#help" className="text-[13px] underline underline-offset-4">support-triage</HoverCardTrigger>
              <HoverCardContent>
                <p className="font-mono text-[13px]">support-triage</p>
                <p className="text-muted-foreground mt-1 text-[13px]">Last active 2h ago · anthropic/claude-sonnet-4-5</p>
              </HoverCardContent>
            </HoverCard>
            <DocsLink page="quickstart" />
          </div>
        </div>
      </Specimen>
    </Section>
  );
}

function HeaderSection() {
  return (
    <Section id="header" title="Page headers" note="A list page: title with InfoTip, one plain sentence, one primary action. A detail page (an agent, a repository): DetailHeader, the same on both: breadcrumb, title with InfoTip, status and actions on one line, one meta line, then its link tabs.">
      <Specimen>
        <DetailHeader
          breadcrumb={
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem><BreadcrumbLink href="#header">Agents</BreadcrumbLink></BreadcrumbItem>
                <BreadcrumbSeparator />
                <BreadcrumbItem><BreadcrumbPage>support-triage</BreadcrumbPage></BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
          }
          title="support-triage"
          info="Your code reaches this agent by its name. Its history and files stay between runs."
          docs="concepts"
          docsLabel="Agents docs"
          status={<Status status={STATUS.running} />}
          actions={
            <>
              <Button variant="outline">Stop run</Button>
              <RowMenu label="More actions for support-triage" size="icon" items={AGENT_ACTIONS} />
            </>
          }
          meta={[
            <span key="model" className="font-mono text-xs/5">anthropic/claude-sonnet-4-5</span>,
            <span key="def">from <RefLink to="definitions?edit=support-agent">support-agent</RefLink></span>,
          ]}
          tabs={
            <LinkTabs
              label="Agent"
              className="mb-0"
              items={["Chat", "Runs", "Files", "Schedules", "Settings"].map((label, at) => ({ key: label, to: "__gallery", label, active: at === 0 }))}
            />
          }
        />
      </Specimen>
      <Specimen className="mt-4">
        <PageHeader title="Definitions" docs="definitions" description="Reusable setups for agents: model, instructions and tools." actions={<Button><Plus data-icon="inline-start" />New definition</Button>} className="pb-0" />
      </Specimen>
      <Specimen className="mt-4">
        <Caption>A place with link tabs (Integrations): one title, the tabs, then each tab's TabIntro: a sentence and its add action (the same verb as its empty state). Never a second title.</Caption>
        <IntegrationsHeader active="integrations/channels" />
        <TabIntro action={<Button><Plus data-icon="inline-start" />Add channel</Button>} className="pb-0">
          Each Telegram or Slack message, email or HTTP request starts a run.
        </TabIntro>
      </Specimen>
    </Section>
  );
}

const AGENT_ACTIONS = [
  { label: "Duplicate", description: "Copy this agent with its history and files.", icon: <Copy />, onSelect: () => {} },
  { label: "Summarize history", description: "Replaces old messages with a summary to save tokens.", onSelect: () => {} },
  { label: "Clear conversation", description: "Starts fresh. Files and settings stay.", onSelect: () => {} },
  { label: "Delete agent", description: "Deletes it with its history. Its repository stays.", icon: <Trash2 />, destructive: true, onSelect: () => {} },
];

const AGENTS = [
  { key: "support-triage", reply: "Tagged 4 tickets and drafted replies for the two refunds.", running: true, model: "anthropic/claude-sonnet-4-5", definition: "triage", ago: 4 * 60_000 },
  { key: "invoice-extractor", reply: "Extracted 12 line items from INV-2207.pdf.", running: false, model: "openai/gpt-5-mini", definition: null, ago: 2 * 3600_000 },
  { key: "weekly-digest", reply: "This week: 38 merged PRs, 3 incidents, all resolved.", running: false, model: "gemini/gemini-2.5-flash", definition: "digest", ago: 3 * 86400_000 },
];

function SurfaceSection() {
  return (
    <Section id="surfaces" title="Panels and tables" note="A Card is a titled panel for charts and summaries (20px padding); collections sit in a TableFrame, flush. The one table standard: 44px rows (52px with a second line), 12px cell inset, the row's name in Figtree 14/500, identifiers in Geist Mono 12px, references as links, numbers and times right-aligned, an en dash for an empty cell.">
      <Stats items={[
        { label: "Spend · 30 days", value: formatUsd(41.27) },
        { label: "Model calls today", value: "1,204" },
        { label: "Running now", value: "3 of 10" },
        { label: "Agents", value: "12" },
      ]} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Daily spend</CardTitle>
            <CardDescription>Last 30 days. Days are UTC.</CardDescription>
            <CardAction><Button variant="outline" size="sm">Export CSV</Button></CardAction>
          </CardHeader>
          <CardContent>
            <div className="flex h-32 items-end gap-1" aria-hidden="true">
              {[3, 5, 4, 7, 6, 8, 5, 9, 7, 6, 10, 8, 7, 11, 9, 12, 8, 7, 10, 9, 13, 11, 9, 12, 14, 10, 12, 15, 11, 13].map((h, i) => (
                <div key={i} className="bg-chart-3 flex-1" style={{ height: `${h * 6}%` }} />
              ))}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Top models</CardTitle>
            <CardDescription>By spend, last 30 days.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-2">
            {[["anthropic/claude-sonnet-4-5", 18.9], ["openai/gpt-5-mini", 9.12], ["gemini/gemini-2.5-flash", 4.07]].map(([id, cost]) => (
              <div key={id} className="flex items-baseline justify-between gap-3 text-[13px]">
                <LineLabel line={{ label: id as string, kind: "model" }} />
                <span className="font-mono tabular-nums">{formatUsd(cost as number)}</span>
              </div>
            ))}
            {/* Running time isn't a model: last, under a rule, with its note ("agents at work"). */}
            <div className="mt-1.5 flex items-baseline justify-between gap-3 border-t pt-3.5 text-[13px]">
              <LineLabel line={{ label: "Running time", kind: "sandbox" }} />
              <span className="font-mono tabular-nums">{formatUsd(3.61)}</span>
            </div>
          </CardContent>
        </Card>
      </div>
      <TableFrame className="mt-4">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Agent</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Model</TableHead>
              <TableHead>Definition</TableHead>
              <TableHead numeric>Last active</TableHead>
              <TableHead className="w-10"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {AGENTS.map(agent => (
              <TableRow key={agent.key} lines={2} className="cursor-pointer">
                <TableCell className="w-full max-w-0">
                  <TableName>{agent.key}</TableName>
                  <TableMeta>{agent.reply}</TableMeta>
                </TableCell>
                <TableCell><Status status={agentStatus(agent)} /></TableCell>
                <TableCell className="text-muted-foreground font-mono text-xs">{agent.model}</TableCell>
                <TableCell>{agent.definition ? <RefLink to={`definitions?edit=${agent.definition}`}>{agent.definition}</RefLink> : <EmptyCell />}</TableCell>
                <TableCell numeric className="text-muted-foreground"><RelativeTime value={Date.now() - agent.ago} /></TableCell>
                <TableCell className="text-right">
                  <RowMenu label={`Actions for ${agent.key}`} items={[
                    { label: "Open", onSelect: () => {} },
                    { label: "Duplicate", onSelect: () => {} },
                    { label: "Delete agent", icon: <Trash2 />, destructive: true, onSelect: () => {} },
                  ]} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>
    </Section>
  );
}

/** Settings pages: SettingsSection (title, one sentence, actions), then a Card or TableFrame; 40px apart. */
function SettingsGallerySection() {
  return (
    <Section id="settings" title="Settings sections" note="Every Settings page is a column of SettingsSections, 40px apart: a 16/600 title, one plain sentence, actions on the right, then a Card of label and value rows or a TableFrame.">
      <Specimen>
        <SettingsSections className="max-w-2xl">
          <SettingsSection title="For your code" description="What your code sends to reach this account.">
            <SettingsRows>
              <SettingsRow label="Account ID"><code className="font-mono text-[13px]">tnt_3c91e07a5b2d8f3a</code></SettingsRow>
              <SettingsRow label="API endpoint"><code className="font-mono text-[13px]">https://run.camelai.com/v2</code></SettingsRow>
            </SettingsRows>
          </SettingsSection>
          <SettingsSection title="Active keys" description="Each key works until you revoke it." actions={<Button><Plus data-icon="inline-start" />New key</Button>}>
            <TableFrame>
              <Table>
                <TableBody>
                  <TableRow>
                    <TableCell><TableName>production backend</TableName></TableCell>
                    <TableCell className="font-mono text-xs">cr_live_…8f3a…</TableCell>
                    <TableCell numeric className="text-muted-foreground"><EmptyCell label="Never used" /></TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </TableFrame>
          </SettingsSection>
        </SettingsSections>
      </Specimen>
    </Section>
  );
}

/** Shown once: API keys, webhook signing secrets, channel secrets. */
function SecretSection() {
  return (
    <Section id="secrets" title="Shown once" note="SecretReveal, for every value we show once: the eyebrow, the value in mono, the view's primary Copy, one sentence on where to keep it, an optional docs link. The dialog or step then ends with a secondary Done or Continue.">
      <Specimen className="max-w-xl">
        <SecretReveal value="cr_live_tnt_3c91e07a5b2d8f3a.7d02f4c1a9e8_c21d6b0e94f3a7c58d21e0b9f4" copyLabel="Copy key" docs="authentication" docsLabel="API keys docs">
          Keep it on your server, for example as <code className="text-foreground font-mono text-xs">CAMELRUN_API_KEY</code>. Never put it in a browser or app.
        </SecretReveal>
        <div className="mt-5 flex justify-end">
          <Button variant="outline">Done</Button>
        </div>
      </Specimen>
    </Section>
  );
}

function EmptySection() {
  return (
    <Section id="empty" title="Empty state" note="Icon, title, one plain sentence, one primary button, an optional docs link. The page header hides its own primary meanwhile.">
      <EmptyState
        icon={<Bot />}
        title="No agents yet"
        action={<Button><Plus data-icon="inline-start" />New agent</Button>}
        docs="concepts"
        docsLabel="Agents docs"
      >
        An agent is a conversation that remembers. Create one here or from your code.
      </EmptyState>
    </Section>
  );
}

const SHORT = `curl -s https://run.camelai.com/v2/agents/my-first-agent/runs \\
  -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" \\
  -d '{"prompt": "What did I just ask you?", "wait": true}'`;

const LONG = `import { CamelRun } from "./v2/sdk/src/index.ts";

const client = new CamelRun({
  baseUrl: "https://run.camelai.com",
  apiKey: process.env.CAMELRUN_API_KEY!,
});

// The agent keeps its history and files between runs.
const agent = await client.agents.upsert("support-triage", {
  model: "anthropic/claude-sonnet-4-5",
  instructions: "Read new support tickets, tag them and draft a first reply.",
  builtins: ["files", "web_fetch"],
});

for (const ticket of await loadTickets()) {
  const run = await agent.run(\`Ticket #\${ticket.id} from \${ticket.customer}:\\n\${ticket.body}\`);
  console.log(ticket.id, run.status, run.text);
}

// A follow-up: it remembers the tickets above.
const summary = await agent.run("Which tickets need a refund?");
console.log(summary.text);
client.close();

async function loadTickets() {
  const response = await fetch("https://example.com/tickets?status=new");
  return (await response.json()) as { id: string; customer: string; body: string }[];
}
`;

function CodeSection() {
  return (
    <Section id="code" title="Code" note="A header bar with the language (Silkscreen) or file name (mono) and copy. Past 320px the code folds with “Show all”.">
      <div className="grid grid-cols-1 gap-4">
        <CodeBlock code={SHORT} language="curl" />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div><Caption>Folded</Caption><CodeBlock code={LONG} filename="agent.ts" language="typescript" /></div>
          <div><Caption>Shown in full</Caption><CodeBlock code={LONG} filename="agent.ts" language="typescript" defaultExpanded /></div>
        </div>
      </div>
    </Section>
  );
}

function ToolSection() {
  const [tools, setTools] = useState<BuiltinSuite[]>(["files", "web_fetch", "human"]);
  return (
    <Section id="tools" title="Tool picker" note="Everyday tools first; the rest under “More tools”, closed, its line naming the ones chosen (“More tools · human”).">
      <div className="max-w-xl">
        <ToolPicker value={tools} onChange={setTools} />
        <p className="text-muted-foreground mt-2 font-mono text-xs">{JSON.stringify(tools)}</p>
      </div>
    </Section>
  );
}

function AlertSection() {
  const { canAddCredit } = useBillingContext();
  return (
    <Section id="alerts" title="Alerts" note="One component, three tones, on the card ground: no washes, ink words, a 3px rule for warning (ink) and destructive (red).">
      <div className="grid grid-cols-1 gap-3">
        <Alert>
          <Info />
          <AlertTitle>Days are UTC</AlertTitle>
          <AlertDescription>Spend for today keeps counting until midnight UTC.</AlertDescription>
        </Alert>
        <Alert variant="warning">
          <AlertTriangle />
          <AlertTitle>Saved, but not everything will work yet</AlertTitle>
          <AlertDescription>web_search needs a provider key before this agent can use it.</AlertDescription>
        </Alert>
        <CreditRecoveryAlert
          noun="session" model="anthropic/claude-fable-5-2" starterModel="azure/gpt-6-luna"
          canAddCredit={canAddCredit} onStarterOnly onSwitchAndRetry={() => undefined} runHref="sessions/example#run"
        />
        <CreditRecoveryAlert noun="agent" model="google/gemini-3.5-pro" canAddCredit={false} onStarterOnly={false} />
        <ErrorAlert error="The agent name is already taken." className="mb-0" />
      </div>
    </Section>
  );
}

function AccountEmailSection() {
  const noop = () => undefined;
  return (
    <Section
      id="account-email"
      title="Account email"
      note="Pages from an email (verify, reset) are AuthMessages on the sign-in layout, anchored high: an icon square, a headline that takes focus, one or two sentences, full-width actions, a quiet footer link. An address stays whole on its line. A wait counts down in the button. The verify notice is an Alert with Send link and a ghost Dismiss."
    >
      <div className="grid gap-6 lg:grid-cols-2">
        <Specimen className="flex justify-center">
          <div className="w-full max-w-sm">
            <AuthMessage
              icon={<Clock />}
              title="This link has expired"
              focus={false}
              actions={<Button size="lg" className="w-full">Send a new link</Button>}
              footer={<TextLink onClick={noop}>Back to sign in</TextLink>}
            >
              <p>Reset links work for 30 minutes. Send yourself a new one.</p>
            </AuthMessage>
          </div>
        </Specimen>
        <Specimen className="flex flex-col gap-5">
          <div className="grid gap-1.5">
            <Label htmlFor="gallery-new-password">New password</Label>
            <PasswordInput id="gallery-new-password" autoComplete="off" />
            <p className="text-muted-foreground text-xs/4">At least 8 characters.</p>
          </div>
          <div>
            <Caption>Waiting out a limit</Caption>
            <RetryButton wait={240} onRetry={noop} />
          </div>
          <div>
            <Caption>Send link, Sent, Resend in 42s</Caption>
            <div className="flex flex-wrap gap-2">
              <SendLinkButton state={{ kind: "idle" }} wait={0} first onClick={noop} />
              <SendLinkButton state={{ kind: "sent", email: "maya@example.com" }} wait={42} first={false} onClick={noop} />
              <SendLinkButton state={{ kind: "limited", seconds: 42 }} wait={42} first={false} onClick={noop} />
            </div>
          </div>
        </Specimen>
        <Specimen className="flex justify-center lg:col-span-2">
          <div className="w-full max-w-sm">
            <Caption>MoreHelp with a HelpNote and ResendVerificationLink (signed out, behind a quiet Turnstile)</Caption>
            <MoreHelp label="Didn't get it?">
              <HelpNote>It can take a minute to arrive. Check your spam folder too.</HelpNote>
              <ResendVerificationLink email="maya@example.com" label="Send again" variant="outline" size="default" />
            </MoreHelp>
          </div>
        </Specimen>
      </div>
      <Alert className="mt-6">
        <Mail />
        <AlertTitle>Verify your email</AlertTitle>
        <AlertDescription>Open the link we sent to <Address trail=".">maya@example.com</Address></AlertDescription>
        <AlertAction>
          <SendLinkButton state={{ kind: "idle" }} wait={0} first={false} onClick={noop} />
          <Button size="sm" variant="ghost">Dismiss</Button>
        </AlertAction>
      </Alert>
    </Section>
  );
}

function DisclosureSection() {
  return (
    <Section id="disclosure" title="Disclosure" note="Accordion, Collapsible and Tabs. Every expand and collapse animates its height in 150ms.">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Specimen className="py-1 sm:py-1">
          <Accordion defaultValue={["talk"]}>
            <AccordionItem value="talk">
              <AccordionTrigger>1. Talk to an agent</AccordionTrigger>
              <AccordionContent>Send a message and watch it answer. Then ask a follow-up: agents remember.</AccordionContent>
            </AccordionItem>
            <AccordionItem value="key">
              <AccordionTrigger>2. Create an API key</AccordionTrigger>
              <AccordionContent>One click. You see the key once, so copy it somewhere safe.</AccordionContent>
            </AccordionItem>
            <AccordionItem value="code">
              <AccordionTrigger>3. Call your agent from code</AccordionTrigger>
              <AccordionContent>Paste the snippet into a terminal. This step ticks when your code runs the agent.</AccordionContent>
            </AccordionItem>
          </Accordion>
        </Specimen>
        <div className="grid grid-cols-1 gap-4">
          <Specimen>
            <Caption>Disclosure: a detail sheet's rarer parts, folded, with Advanced's trigger and spacing.</Caption>
            <Disclosure title="What this channel can't do yet" defaultOpen>
              <ul className="text-muted-foreground grid list-disc gap-1.5 pl-4 text-[13px]/5">
                <li>There's no Add to Slack button yet: you make the Slack app yourself, for one workspace.</li>
                <li>It can't answer as an agent you already have: each conversation gets its own.</li>
              </ul>
            </Disclosure>
          </Specimen>
          <Specimen>
            <Tabs defaultValue="model">
              <TabsList variant="line">
                <TabsTrigger value="model">By model</TabsTrigger>
                <TabsTrigger value="day">By day</TabsTrigger>
              </TabsList>
              <TabsContent value="model" className="pt-3 text-[13px]">Spend per model.</TabsContent>
              <TabsContent value="day" className="pt-3 text-[13px]">Spend per day.</TabsContent>
            </Tabs>
            <Tabs defaultValue="curl" className="mt-4">
              <TabsList>
                <TabsTrigger value="curl">curl</TabsTrigger>
                <TabsTrigger value="ts">TypeScript</TabsTrigger>
                <TabsTrigger value="py">Python</TabsTrigger>
              </TabsList>
            </Tabs>
          </Specimen>
        </div>
      </div>
    </Section>
  );
}

function OverlaySection() {
  const [tools, setTools] = useState<BuiltinSuite[]>(["files", "web_fetch"]);
  const [model, setModel] = useState("");
  return (
    <Section id="overlays" title="Overlays" note="Dialog for three fields or fewer (a bottom sheet on phones, its footer stuck to the bottom); a right Sheet for longer forms; a left Sheet for the phone nav. Focus goes back to what opened it. Red only confirms a delete or discards edits; Stop run is primary.">
      <Specimen>
        <div className="flex flex-wrap items-center gap-2">
          <Dialog>
            <DialogTrigger render={<Button variant="outline" />}>Dialog</DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Create an API key</DialogTitle>
                <DialogDescription>Give it a name you'll recognize later. You'll see the key once.</DialogDescription>
              </DialogHeader>
              <div className="grid gap-2">
                <Label htmlFor="g-key-name">Name</Label>
                <Input id="g-key-name" defaultValue="Quickstart" />
              </div>
              <DialogFooter>
                <Button variant="outline">Cancel</Button>
                <Button>Create key</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <Sheet>
            <SheetTrigger render={<Button variant="outline" />}>Sheet</SheetTrigger>
            <SheetContent>
              <SheetHeader>
                <SheetTitle>New agent</SheetTitle>
                <SheetDescription>An agent keeps its memory and files between runs.</SheetDescription>
              </SheetHeader>
              <SheetBody>
                <div className="grid gap-2">
                  <Label htmlFor="g-sheet-name">Name</Label>
                  <Input id="g-sheet-name" className="font-mono" placeholder="support-bot" />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="g-sheet-model">Model</Label>
                  <ModelCombobox id="g-sheet-model" value={model} onChange={setModel} models={MODELS} />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="g-sheet-instructions">Instructions</Label>
                  <Textarea id="g-sheet-instructions" rows={4} />
                </div>
                <div className="grid gap-2">
                  <Label>Tools</Label>
                  <ToolPicker value={tools} onChange={setTools} />
                </div>
              </SheetBody>
              <SheetFooter>
                <Button variant="outline">Cancel</Button>
                <Button>Create agent</Button>
              </SheetFooter>
            </SheetContent>
          </Sheet>
          <Sheet>
            <SheetTrigger render={<Button variant="outline" />}>Left sheet</SheetTrigger>
            <SheetContent side="left" className="p-5">
              <SheetTitle>camelRun</SheetTitle>
              <SheetDescription className="mt-1">The phone navigation opens here.</SheetDescription>
            </SheetContent>
          </Sheet>
          <Popover>
            <PopoverTrigger render={<Button variant="outline" />}>Popover</PopoverTrigger>
            <PopoverContent align="start">
              <PopoverHeader>
                <PopoverTitle>Spend limit</PopoverTitle>
                <PopoverDescription>Runs stop when this agent has spent this much.</PopoverDescription>
              </PopoverHeader>
              <div className="flex gap-2">
                <Input aria-label="Spend limit in dollars" defaultValue="10.00" className="font-mono" />
                <Button>Save</Button>
              </div>
            </PopoverContent>
          </Popover>
          <ConfirmButton
            label="Delete agent"
            title="Delete support-triage?"
            description="Its history and files go with it. This can't be undone."
            confirm="Delete agent"
            onConfirm={() => {}}
            size="default"
            icon={<Trash2 />}
          />
          <AlertDialog>
            <AlertDialogTrigger render={<Button variant="outline" />}>Unsaved changes</AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
                <AlertDialogDescription>Your edits to this agent's settings haven't been saved.</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep editing</AlertDialogCancel>
                <AlertDialogAction variant="destructive">Discard</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <AlertDialog>
            <AlertDialogTrigger render={<Button variant="outline" />}>Stop run</AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Stop support-triage's run?</AlertDialogTitle>
                <AlertDialogDescription>It stops where it is, and messages waiting behind it are dropped. The conversation so far stays.</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction>Stop run</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <RowMenu label="Actions for weekly-digest" items={AGENT_ACTIONS} />
        </div>
      </Specimen>
    </Section>
  );
}
