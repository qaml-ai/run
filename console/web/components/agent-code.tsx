import { CodeBlock } from "@/components/common";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { API_KEY_PLACEHOLDER, runAgentSnippets, type AgentSnippets } from "@/lib/agent-code";
import { canonicalApiOrigin } from "@/lib/api";
import { Link } from "@/lib/router";

/** Code at 12px, as on Get started: a long agent address fits more of itself. */
const SNIPPET = "[&_pre]:text-xs/5";
const HINT = "text-muted-foreground text-[13px]/5 text-pretty [&_code]:text-foreground [&_code]:font-mono [&_code]:text-xs [&_code]:whitespace-nowrap";

const keys = <Link to="settings/api-keys" className="text-foreground underline underline-offset-4">API keys</Link>;

/**
 * One request in three languages, as pill tabs over the code (curl first, as on Get started), each with one line on
 * where the key goes, how to run it and what it prints. TypeScript and Python read the key from `CAMELRUN_API_KEY`.
 */
export function AgentCode({ code, prints }: {
  code: AgentSnippets;
  /** What the code prints when it works: "the reply", "the agent's ID". */
  prints: string;
}) {
  return (
    <Tabs defaultValue="curl" className="min-w-0 gap-3">
      <TabsList aria-label="Language">
        <TabsTrigger value="curl">curl</TabsTrigger>
        <TabsTrigger value="typescript">TypeScript</TabsTrigger>
        <TabsTrigger value="python">Python</TabsTrigger>
      </TabsList>
      <TabsContent value="curl" className="flex min-w-0 flex-col gap-2">
        <CodeBlock code={code.curl} language="terminal" className={SNIPPET} />
        <p className={HINT}>
          Put one of your {keys} where it says <code>{API_KEY_PLACEHOLDER}</code>, then paste it into a terminal. It prints {prints} with <code>jq</code>.
        </p>
      </TabsContent>
      <TabsContent value="typescript" className="flex min-w-0 flex-col gap-2">
        <CodeBlock code={code.typescript} filename="agent.mts" language="typescript" className={SNIPPET} />
        <p className={HINT}>
          Save it as <code>agent.mts</code> and run <code>npx tsx agent.mts</code> with <code>CAMELRUN_API_KEY</code> set to one of
          your {keys}. It prints {prints}.
        </p>
      </TabsContent>
      <TabsContent value="python" className="flex min-w-0 flex-col gap-2">
        <CodeBlock code={code.python} filename="agent.py" language="python" className={SNIPPET} />
        <p className={HINT}>
          Save it as <code>agent.py</code> and run <code>python3 agent.py</code> with <code>CAMELRUN_API_KEY</code> set to one of
          your {keys}. It prints {prints}.
        </p>
      </TabsContent>
    </Tabs>
  );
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
