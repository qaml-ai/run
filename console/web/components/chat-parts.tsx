import { type ComponentProps, type ReactNode } from "react";
import { ArrowUp, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function ChatPrompt({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="flex justify-end">
      <div className="bg-muted max-w-[85%] border px-3.5 py-2.5 text-sm/5">
        <div className="break-words whitespace-pre-wrap">{text}</div>
        {children}
      </div>
    </div>
  );
}

export function ChatTextarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      aria-label="Message"
      rows={2}
      className={cn("placeholder:text-placeholder max-h-48 min-h-14 w-full resize-none bg-transparent px-2 py-1 text-base/6 outline-none", className, "md:text-sm/6")}
      {...props}
    />
  );
}

export function ChatSendButton({ busy, disabled, describedBy }: { busy: boolean; disabled: boolean; describedBy?: string }) {
  return (
    <Button type="submit" size="sm" disabled={disabled} aria-describedby={describedBy} className={cn(busy && "cursor-progress")}>
      {busy ? <Loader2 className="animate-spin" data-icon="inline-start" /> : <ArrowUp data-icon="inline-start" />}
      Send
    </Button>
  );
}
