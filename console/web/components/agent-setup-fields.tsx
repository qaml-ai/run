import type { ComponentProps, ReactNode } from "react";
import { ModelCombobox } from "@/components/model-combobox";
import { ToolPicker } from "@/components/tool-picker";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

export function AgentSetupFields({ prefix, accountDefault, model, modelNote, instructions, optionalInstructions, tools }: {
  prefix: string;
  accountDefault?: string;
  model: Omit<ComponentProps<typeof ModelCombobox>, "id" | "defaultOption">;
  modelNote?: ReactNode;
  instructions: Omit<ComponentProps<typeof Textarea>, "id">;
  optionalInstructions?: boolean;
  tools: ComponentProps<typeof ToolPicker>;
}) {
  const modelId = `${prefix}-model`;
  const instructionsId = `${prefix}-instructions`;
  return (
    <>
      <div className="grid gap-2">
        <Label htmlFor={modelId}>Model</Label>
        <ModelCombobox id={modelId} defaultOption={{ label: "Account default", model: accountDefault, value: "" }} {...model} />
        {modelNote}
      </div>
      <div className="grid gap-2">
        <Label htmlFor={instructionsId} optional={optionalInstructions}>Instructions</Label>
        <Textarea id={instructionsId} {...instructions} />
      </div>
      <div className="grid gap-2">
        <span className="text-[13px]/5 font-medium">Tools</span>
        <ToolPicker {...tools} />
      </div>
    </>
  );
}

export function DollarInput({ className, wrapperClassName, ...props }: ComponentProps<typeof Input> & { wrapperClassName?: string }) {
  return (
    <div className={cn("relative", wrapperClassName)}>
      <span aria-hidden="true" className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono text-[13px]">$</span>
      <Input inputMode="decimal" className={cn("pl-6 font-mono", className)} {...props} />
    </div>
  );
}
