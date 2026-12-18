import { Suspense, createContext, use, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAgentIndex } from "@/lib/agent-index";
import { askPrompts, askText, endNudge, savedTool, type McpTool } from "@/lib/mcp-nudge";
import { lazyNamed } from "@/lib/utils";

const McpConnectDialog = lazyNamed(() => import("./mcp-connect-dialog"), "McpConnectDialog");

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
  const [isOpen, setOpen] = useState<boolean>();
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
    isOpen: !!isOpen,
    finished,
  }), [account, isOpen, finished]);

  return (
    <McpConnectContext value={value}>
      {children}
      {isOpen !== undefined && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}
    </McpConnectContext>
  );
}
