/** A model id without its provider ("anthropic/claude-opus-4-1" -> "claude-opus-4-1"), for phones. */
const shortModel = (id: string) => id.slice(id.lastIndexOf("/") + 1);

/** What running time is, beside its name wherever it sits in a list of models. */
const RUNNING_NOTE = "agents at work";

/**
 * A model id in Geist Mono, or running time with its muted note in the body face. On phones a model
 * drops its provider, since the end of an id ("…-opus-4-1") is the part that tells models apart and an ellipsis would
 * cut it off.
 */
export function LineLabel({ line }: {
  line: { label: string; kind: "model" | "sandbox" };
}) {
  if (line.kind === "sandbox") {
    return (
      <span className="min-w-0 truncate">
        {line.label}
        <span className="text-muted-foreground"> · {RUNNING_NOTE}</span>
      </span>
    );
  }
  const short = shortModel(line.label);
  return (
    <span className="min-w-0 truncate font-mono">
      {short === line.label ? short : <><span className="sm:hidden">{short}</span><span className="hidden sm:inline">{line.label}</span></>}
    </span>
  );
}
