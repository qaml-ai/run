import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { WebProviders } from "@/lib/api";

export function WebProviderPicker({ value, onChange, disabled, agent }: {
  value?: WebProviders | null;
  onChange: (value: WebProviders | null) => void;
  disabled?: boolean;
  agent?: boolean;
}) {
  return (
    <label className="my-3 flex flex-wrap items-center gap-3 text-sm">
      Web providers
      <Select disabled={disabled}
        value={value?.enabled === false ? "off" : value?.order?.join(",") ?? "inherit"}
        onValueChange={choice => {
          onChange(choice === "off" ? { enabled: false } : choice !== "inherit" ? { order: choice.split(",") as WebProviders["order"] } : null);
        }}>
        <SelectTrigger aria-label="Web providers" className="w-64"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="inherit">{agent ? "Use account settings" : "Default (Context.dev first)"}</SelectItem>
          <SelectItem value="context,firecrawl">Context.dev then Firecrawl</SelectItem>
          <SelectItem value="firecrawl,context">Firecrawl then Context.dev</SelectItem>
          <SelectItem value="context">Context.dev only</SelectItem>
          <SelectItem value="firecrawl">Firecrawl only</SelectItem>
          <SelectItem value="off">Disable all web tools</SelectItem>
        </SelectContent>
      </Select>
    </label>
  );
}
