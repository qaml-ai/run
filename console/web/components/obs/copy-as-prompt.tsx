import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Check, Copy } from "lucide-react";
import { useCopyFeedback } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDrawerKind } from "./drawer-kind";

type Props = Pick<ComponentProps<typeof Button>, "variant" | "size"> & {
  prompt: string | undefined;
  /**
   * Which edge of the preview lines up with the button. Inside a drawer it defaults to "start", so the preview opens
   * into the drawer instead of over the page; elsewhere to "end".
   */
  align?: "start" | "center" | "end";
};

function copySelection(text: string) {
  const focused = document.activeElement;
  const field = document.createElement("textarea");
  field.className = "sr-only";
  field.readOnly = true;
  field.value = text;
  // A modal keeps everything outside it inert, including temporary clipboard targets.
  (focused?.closest('[role="dialog"]') ?? document.body).append(field);
  try {
    field.select();
    return document.execCommand("copy");
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

export function CopyAsPrompt({ prompt, variant = "outline", size = "default", align }: Props) {
  const inDrawer = !!useDrawerKind();
  const { copied, copy } = useCopyFeedback();
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<"preview" | "manual">();
  const timer = useRef<number>(undefined);
  const reset = useRef<number>(undefined);
  useEffect(() => () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(reset.current);
  }, []);

  function close() {
    window.clearTimeout(timer.current);
    setOpen(undefined);
  }

  async function copyPrompt() {
    if (!prompt) return;
    close();
    try {
      await copy(prompt, copySelection);
      close();
      setFailed(false);
    } catch {
      setFailed(true);
      window.clearTimeout(timer.current);
      setOpen("manual");
      window.clearTimeout(reset.current);
      reset.current = window.setTimeout(() => setFailed(false), 1500);
    }
  }

  const success = copied && !failed;
  return (
    <Tooltip open={!!prompt && !!open && !success} onOpenChange={(show, { reason }) => {
      // Keep the prompt available while the pointer crosses the gap to select the text.
      if (open === "manual" && (show || reason === "trigger-hover")) return;
      if (!show) return close();
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setOpen("preview"), 250);
    }}>
      <TooltipTrigger delay={0} render={<Button type="button" disabled={!prompt} variant={variant} size={size} />} onClick={copyPrompt}>
        {/* The labels share one grid cell so feedback never changes the button width. */}
        <span aria-live="polite" className="inline-grid">
          <span aria-hidden={success || failed} className={`col-start-1 row-start-1 flex items-center justify-center gap-1.5 motion-safe:transition-opacity ${success || failed ? "opacity-0" : ""}`}>
            <Copy /> Copy as prompt
          </span>
          <span aria-hidden={!success} className={`col-start-1 row-start-1 flex items-center justify-center gap-1.5 motion-safe:transition-opacity ${success ? "" : "opacity-0"}`}>
            <Check /> Copied
          </span>
          {failed && <span className="col-start-1 row-start-1">Couldn't copy</span>}
        </span>
      </TooltipTrigger>
      <TooltipContent role="tooltip" side="bottom" align={align ?? (inDrawer ? "start" : "end")} sideOffset={8}
        className="border-strong bg-background w-[400px] max-w-[calc(100vw-24px)] p-0 font-sans">
        <p className="text-muted-foreground border-b px-3 py-2 text-xs/4 font-medium">Copies this prompt</p>
        <p className="text-foreground max-h-[220px] overflow-y-auto px-3 py-2.5 text-[13px]/[18px] break-words whitespace-pre-wrap select-text">{prompt}</p>
        <p className="bg-card text-muted-foreground border-t px-3 py-2 text-xs/4">Paste it into Claude Code, Codex or another tool connected to camelRun.</p>
      </TooltipContent>
    </Tooltip>
  );
}
