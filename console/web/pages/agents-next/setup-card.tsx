import { Button } from "@/components/ui/button";
import type { Agent } from "@/lib/client/types";
import { plural } from "@/lib/format";
import { sizeSummary } from "@/lib/sandbox-size";

function Chip({ name, tag }: { name: string; tag?: string }) {
  return (
    <span className="bg-card inline-flex h-[26px] items-center gap-1.5 border px-2">
      <code className="font-mono text-xs">{name}</code>
      {tag && <span className="bg-foreground text-background px-1 text-[11px]/4 font-medium">{tag}</span>}
    </span>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid min-h-12 grid-cols-[104px_minmax(0,1fr)] items-center gap-4 border-t py-2 pr-3 pl-4 text-[13px]/[18px]">
      <span className="text-muted-foreground">{label}</span>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

const firstLine = (text?: string) => text?.split("\n").map(line => line.trim()).find(Boolean);

/** What the agent is, in one line, with its tools below. Edit opens the full form. */
export function SetupCard({ agent, onEdit }: { agent: Agent; onEdit: () => void }) {
  const { config } = agent;
  const tools: { name: string; tag?: string }[] = [
    ...(config.tools ?? []).map(tool => ({ name: tool.name })),
    ...(config.mcpServers ?? []).map(server => ({ name: server.name, tag: "MCP" })),
  ];
  const builtins = config.builtins ?? [];
  const skills = config.skills ?? [];
  const brief = firstLine(config.instructions);
  const counts = [tools.length ? plural(tools.length, "tool") : "", builtins.length ? `${builtins.length} built-in` : ""].filter(Boolean);
  // As in mock F and on the list, a model reads without its provider.
  const model = config.model?.slice(config.model.indexOf("/") + 1);
  const facts = [
    model
      ? <code key="model" className="font-mono text-[13px] font-medium">{model}</code>
      : <span key="model" className="text-muted-foreground">{config.modelNeedsChoosing ? "Pick a model" : "Account default model"}</span>,
    <span key="tools" className="shrink-0">{counts.length ? counts.join(" + ") : "No tools"}</span>,
    brief
      ? <span key="brief" className="text-muted-foreground min-w-0 truncate">“{brief}”</span>
      : <span key="brief" className="text-muted-foreground">No instructions</span>,
  ];
  return (
    <div className="min-w-0 border">
      <div className="flex min-h-13 items-center gap-1 py-2.5 pr-3 pl-4 text-sm/5">
        <div className="flex min-w-0 flex-1 items-center">
          {facts.map((fact, i) => (
            <span key={i} className={i === 2 ? "flex min-w-0 items-center" : "flex shrink-0 items-center"}>
              {i > 0 && <span aria-hidden="true" className="text-strong mx-2">·</span>}
              {fact}
            </span>
          ))}
        </div>
        <Button variant="outline" size="sm" className="ml-3 shrink-0" onClick={onEdit}>Edit</Button>
      </div>
      {tools.length > 0 && <Row label="Your tools">{tools.map(tool => <Chip key={`${tool.tag ?? ""}${tool.name}`} {...tool} />)}</Row>}
      {builtins.length > 0 && <Row label="Built-in tools">{builtins.map(name => <Chip key={name} name={name} />)}</Row>}
      {skills.length > 0 && <Row label="Skills">{skills.map(name => <Chip key={name} name={name} />)}</Row>}
      {config.sandbox?.instanceType && <Row label="Sandbox size">{sizeSummary(config.sandbox.instanceType)}</Row>}
    </div>
  );
}
