import type { ReactNode } from "react";
import { CodeBlock } from "@/components/common";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { API_KEY_PLACEHOLDER, runAgentSnippets, type AgentSnippets } from "@/lib/agent-code";
import { canonicalApiOrigin } from "@/lib/api";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/** Code at 12px, as on Get started: a long agent address fits more of itself. */
const SNIPPET = "[&_pre]:text-xs/5";
const HINT = "text-muted-foreground text-[13px]/5 text-pretty [&_code]:text-foreground [&_code]:font-mono [&_code]:text-xs [&_code]:whitespace-nowrap";

const keys = <Link to="settings/api-keys" className="text-foreground underline underline-offset-4">API keys</Link>;
const languages = [
  { value: "curl", label: "curl", language: "terminal", filename: undefined },
  { value: "typescript", label: "TypeScript", language: "typescript", filename: "agent.mts" },
  { value: "python", label: "Python", language: "python", filename: "agent.py" },
] as const;

export function AgentCodeTabs({ code, notes, panelClassName }: {
  code: AgentSnippets;
  notes: Record<keyof AgentSnippets, ReactNode>;
  panelClassName: string;
}) {
  return (
    <Tabs defaultValue="curl" className="min-w-0 gap-3">
      <TabsList aria-label="Language">
        {languages.map(({ value, label }) => <TabsTrigger key={value} value={value}>{label}</TabsTrigger>)}
      </TabsList>
      {languages.map(({ value, language, filename }) => (
        <TabsContent key={value} value={value} className={cn("flex min-w-0 flex-col", panelClassName)}>
          <CodeBlock code={code[value]} filename={filename} language={language} className={SNIPPET} />
          {notes[value]}
        </TabsContent>
      ))}
    </Tabs>
  );
}

/**
 * One request in three languages, as pill tabs over the code (curl first, as on Get started), each with one line on
 * where the key goes, how to run it and what it prints. TypeScript and Python read the key from `CAMELRUN_API_KEY`.
 */
export function AgentCode({ code, prints }: {
  code: AgentSnippets;
  /** What the code prints when it works: "the reply", "the agent's ID". */
  prints: string;
}) {
  const saveAndRun = (file: string, command: string) => (
    <p className={HINT}>
      Save it as <code>{file}</code> and run <code>{command}</code> with <code>CAMELRUN_API_KEY</code> set to one of
      your {keys}. It prints {prints}.
    </p>
  );
  return <AgentCodeTabs code={code} panelClassName="gap-2" notes={{
    curl: <p className={HINT}>
      Put one of your {keys} where it says <code>{API_KEY_PLACEHOLDER}</code>, then paste it into a terminal. It prints {prints} with <code>jq</code>.
    </p>,
    typescript: saveAndRun("agent.mts", "npx tsx agent.mts"),
    python: saveAndRun("agent.py", "python3 agent.py"),
  }} />;
}

/**
 * The agent page's "Call from code" (its `…` menu): a run that sends this agent one message and waits for the reply,
 * ready to paste. The message joins the agent's conversation like one sent from Chat.
 */
export function CallFromCodeDialog({ agentKey, name, open, onOpenChange }: {
  /** The agent's key: the code reaches it by that. */
  agentKey: string;
  /** What the page calls it. */
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent mobile="sheet" className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="break-words">Call {name} from code</DialogTitle>
          <DialogDescription>
            Sends it a message and waits for the reply. The message joins this agent's conversation, as one sent from Chat does.
          </DialogDescription>
        </DialogHeader>
        <AgentCode code={runAgentSnippets(canonicalApiOrigin(), agentKey)} prints="the reply" />
        <DialogFooter showCloseButton />
      </DialogContent>
    </Dialog>
  );
}
