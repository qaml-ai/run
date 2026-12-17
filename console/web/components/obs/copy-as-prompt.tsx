import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Check, Copy } from "lucide-react";
import { useCopyFeedback } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

type Props = Pick<ComponentProps<typeof Button>, "variant" | "size"> & { prompt: string };

export function CopyAsPrompt({ prompt, variant = "outline", size = "sm" }: Props) {
  const { copied, copy } = useCopyFeedback();
  const [open, setOpen] = useState(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  function preview(show: boolean) {
    window.clearTimeout(timer.current);
    if (show) timer.current = window.setTimeout(() => setOpen(true), 250);
    else setOpen(false);
  }
  async function copyPrompt() {
    preview(false);
    try {
      await copy(prompt);
    } catch {
      // If clipboard access was denied, keep the original label so the user can try again.
    }
  }
  return (
    <Tooltip open={open && !copied} onOpenChange={preview}>
      <TooltipTrigger delay={0} render={<Button type="button" variant={variant} size={size} />} onClick={copyPrompt}>
        {/* Both labels occupy the same grid cell so the longer one always sets the width. */}
        <span aria-live="polite" className="inline-grid">
          <span aria-hidden={copied} className={`col-start-1 row-start-1 flex items-center justify-center gap-1.5 motion-safe:transition-opacity ${copied ? "opacity-0" : ""}`}>
            <Copy /> Copy as prompt
          </span>
          <span aria-hidden={!copied} className={`col-start-1 row-start-1 flex items-center justify-center gap-1.5 motion-safe:transition-opacity ${copied ? "" : "opacity-0"}`}>
            <Check /> Copied
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent role="tooltip" side="bottom" align="end" className="max-w-[min(360px,calc(100vw-24px))] p-3 font-sans text-[13px]/[18px] break-words whitespace-pre-wrap">
        {prompt}
      </TooltipContent>
    </Tooltip>
  );
}
