import { createContext, use, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCopyFeedback } from "@/components/common";
import { DocsLink } from "@/components/info-tip";
import { useAgentIndex } from "@/lib/agent-index";
import {
  askPrompts, askText, claudeCodeParts, CODEX_LOGIN, codexParts, endNudge, MCP_TOOLS, mcpUrl, rememberTool, savedTool,
  type McpTool,
} from "@/lib/mcp-nudge";
import { cn } from "@/lib/utils";

const MONO = "text-foreground font-mono text-xs";

/** The steps to connect a coding tool, opened from the corner card or the account menu. */
interface McpConnect {
  /**
   * Opens the steps on the tab picked last time; if none was, on `tool` (the name the card was showing), else Claude
   * Code. Step 3 shows `prompt` (the card's ask), else the account's first ask.
   */
  open: (from?: { tool?: McpTool; prompt?: string; intro?: string; fromCard?: boolean }) => void;
  isOpen: boolean;
  /** Something was copied and the dialog closed since the page loaded: the card is done for good. */
  finished: boolean;
}

const McpConnectContext = createContext<McpConnect | null>(null);

/** Null outside the console's shell (a component rendered on its own), where nothing opens the steps. */
export const useMcpConnect = () => use(McpConnectContext);

/** Holds the one dialog both the card and the account menu open, so they share what was copied. */
export function McpConnectProvider({ account, children }: { account: string; children: ReactNode }) {
  const { agents } = useAgentIndex();
  const [isOpen, setOpen] = useState(false);
  const [tool, setTool] = useState<McpTool>("claude-code");
  const [prompt, setPrompt] = useState("");
  const [intro, setIntro] = useState<string>();
  const [fromCard, setFromCard] = useState(false);
  const [finished, setFinished] = useState(false);
  const [copied, setCopied] = useState(false);
  // The clipboard can finish after Done. Wait for both, in either order.
  useEffect(() => {
    if (!isOpen && copied && !finished) {
      endNudge(account, "finished");
      setFinished(true);
    }
  }, [account, copied, finished, isOpen]);
  const latest = useRef(agents);
  latest.current = agents;

  const value = useMemo<McpConnect>(() => ({
    open: from => {
      setTool(savedTool(account) ?? from?.tool ?? "claude-code");
      setPrompt(from?.prompt ?? askText(askPrompts(latest.current)[0]));
      setIntro(from?.intro);
      setFromCard(!!from?.fromCard);
      setOpen(true);
    },
    isOpen,
    finished,
  }), [account, isOpen, finished]);

  return (
    <McpConnectContext value={value}>
      {children}
      <McpConnectDialog
        account={account}
        open={isOpen}
        onOpenChange={setOpen}
        tool={tool}
        onToolChange={setTool}
        prompt={prompt}
        intro={intro}
        focusMainOnClose={fromCard && copied}
        onCopy={() => setCopied(true)}
      />
    </McpConnectContext>
  );
}

// The card is retiring. Returning main to Base UI would focus its first tabbable child instead.
function focusMain() {
  queueMicrotask(() => document.getElementById("main")?.focus({ preventScroll: true }));
  return false;
}

/**
 * The steps to add camelRun to a coding tool, one tab per tool: copy one thing, sign in, then ask it something.
 * The tabs share one height (the tallest), so the dialog never moves under the pointer when you switch.
 *
 * `onCopy` is told whenever something is copied: closing after that finishes the nudge for good.
 */
export function McpConnectDialog({ account, open, onOpenChange, tool, onToolChange, prompt, intro, onCopy, focusMainOnClose }: {
  account: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tool: McpTool;
  onToolChange: (tool: McpTool) => void;
  /** The thing to ask once connected. */
  prompt: string;
  intro?: string;
  onCopy: () => void;
  focusMainOnClose?: boolean;
}) {
  const url = mcpUrl();
  return (
    <Dialog open={open} onOpenChange={next => onOpenChange(next)}>
      <DialogContent
        {...(focusMainOnClose && { finalFocus: focusMain })}
        mobile="sheet"
        className="gap-6 sm:max-h-[calc(100dvh-2rem)] sm:max-w-lg sm:overflow-y-auto"
      >
        <DialogHeader>
          <DialogTitle>Add camelRun to your coding tool</DialogTitle>
          <DialogDescription className="text-muted-foreground text-[13px]/5 text-pretty">
            {intro ?? "Then it can manage your camelRun agents for you, from making a new one to finding out why a run failed."}
          </DialogDescription>
        </DialogHeader>
        <Tabs
          value={tool}
          onValueChange={value => {
            onToolChange(value as McpTool);
            rememberTool(account, value as McpTool);
          }}
          className="min-w-0 gap-5"
        >
          <TabsList aria-label="Your coding tool" className="w-full">
            {MCP_TOOLS.map(item => <TabsTrigger key={item.id} value={item.id}>{item.name}</TabsTrigger>)}
          </TabsList>
          {/* Every tab stays laid out in one cell, the others invisible, so the cell is as tall as the tallest. */}
          <div className="grid min-w-0">
            <Panel value="claude-code">
              <Steps prompt={prompt} onCopy={onCopy}>
                <Step n={1} text="In your terminal, run:">
                  <CopyBox value={claudeCodeParts(url)} label="Copy command" onCopy={onCopy} />
                </Step>
                <Step n={2} text={<>In Claude Code, run <code className={MONO}>/mcp</code>, choose <code className={MONO}>camelrun</code> and sign in.</>} />
              </Steps>
            </Panel>
            <Panel value="codex">
              <Steps prompt={prompt} onCopy={onCopy}>
                <Step n={1} text="In your terminal, run:">
                  <CopyBox value={codexParts(url)} label="Copy command" onCopy={onCopy} />
                </Step>
                <Step n={2} text="Then run this to sign in:">
                  <CopyBox value={[CODEX_LOGIN]} label="Copy command" onCopy={onCopy} />
                </Step>
              </Steps>
            </Panel>
            <Panel value="other">
              <Steps prompt={prompt} onCopy={onCopy}>
                <Step n={1} text="In Antigravity or another tool, add a remote MCP server with this URL:">
                  <CopyBox value={[url]} label="Copy URL" onCopy={onCopy} />
                </Step>
                <Step n={2} text="Sign in when your tool asks." />
              </Steps>
            </Panel>
          </div>
        </Tabs>
        <DialogFooter className="-mx-5 -mb-5 items-center border-t px-5 py-3.5 sm:justify-between">
          <DocsLink page="mcp-server" className="text-muted-foreground hover:text-foreground max-sm:hidden" />
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A tab's panel. Hidden, it stays laid out (invisible and inert, so it can't be read or reached) instead of taking no
 * room, so the shared cell is as tall as the tallest tab.
 */
function Panel({ value, children }: { value: McpTool; children: ReactNode }) {
  return (
    <TabsContent
      value={value}
      keepMounted
      className="min-w-0 [grid-area:1/1] data-hidden:invisible"
      render={(props, state) => <div {...props} hidden={undefined} aria-hidden={state.hidden || undefined} />}
    >
      {children}
    </TabsContent>
  );
}

/** A tool's two steps, then the same last one for every tool: ask it something. */
function Steps({ prompt, onCopy, children }: { prompt: string; onCopy: () => void; children: ReactNode }) {
  return (
    <ol className="grid gap-5">
      {children}
      <Step n={3} text="Then ask it:">
        <CopyBox value={prompt} label="Copy prompt" onCopy={onCopy} />
      </Step>
    </ol>
  );
}

function Step({ n, text, children }: { n: number; text: ReactNode; children?: ReactNode }) {
  return (
    <li className="flex min-w-0 items-start gap-3">
      <span aria-hidden="true" className="text-muted-foreground flex size-5 shrink-0 items-center justify-center border font-mono text-[11px]">
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-px">
        <p className="text-[13px]/5 text-pretty">{text}</p>
        {children}
      </div>
    </li>
  );
}

/**
 * Something to copy, in full, with a button that says what it copies. A command (given as the pieces it may wrap
 * between) sits in a code box, its wrapped lines indented so they read as one command. A prompt reads as the card's
 * quote: no box, the opening mark hanging, but the same insets, so every Copy button ends on one right edge.
 */
function CopyBox({ value, label, onCopy }: { value: string | string[]; label: string; onCopy: () => void }) {
  const quote = typeof value === "string";
  const text = quote ? value : value.join(" ");
  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-3 border py-1 pr-1 pl-3 [contain:inline-size]",
        // On a phone a command takes the box's whole width, its Copy button under it.
        quote ? "border-transparent" : "bg-muted max-sm:flex-col max-sm:gap-0",
      )}
    >
      {quote ? (
        <p className="min-w-0 flex-1 py-1 text-[13px]/5 text-pretty">
          <span aria-hidden="true" className="absolute -translate-x-full">“</span>
          {text}
          <span aria-hidden="true">”</span>
        </p>
      ) : (
        <code className="min-w-0 flex-1 py-1 pl-[2ch] -indent-[2ch] font-mono text-xs/5 [overflow-wrap:anywhere] max-sm:self-stretch">
          {value.map((part, index) => (
            <span key={index}>
              {index > 0 && " "}
              <span className="whitespace-nowrap">{part}</span>
            </span>
          ))}
        </code>
      )}
      <CopyLabelButton value={text} label={label} onCopy={onCopy} className={quote ? undefined : "max-sm:self-end"} />
    </div>
  );
}

const LAYER = "flex items-center justify-center gap-1.5 [grid-area:1/1] transition-opacity duration-150 motion-reduce:transition-none";

/**
 * A copy button that says what it copies, and says "Copied" on itself for 1.5s (no toast). Both faces share one cell,
 * centred, so the button keeps its width and "Copied" sits in its middle.
 */
function CopyLabelButton({ value, label, onCopy, className }: { value: string; label: string; onCopy: () => void; className?: string }) {
  const { copied, copy } = useCopyFeedback();
  return (
    <Button
      variant="ghost"
      size="sm"
      className={cn("text-muted-foreground hover:text-foreground hover:bg-accent relative grid shrink-0", copied && "text-foreground", className)}
      data-copied={copied || undefined}
      onClick={() => void copy(value).then(onCopy, () => {
        // Clipboard unavailable or denied. Leave the button and the card as they were.
      })}
    >
      <span aria-hidden={copied || undefined} className={cn(LAYER, copied && "opacity-0")}>
        <Copy className="size-3.5" aria-hidden="true" />
        {label}
      </span>
      <span aria-hidden="true" className={cn(LAYER, !copied && "opacity-0")}>
        <Check className="size-3.5" aria-hidden="true" />
        Copied
      </span>
      <span aria-live="polite" className="sr-only">{copied ? "Copied" : ""}</span>
    </Button>
  );
}
