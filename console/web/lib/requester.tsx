type Person = { id: string; name?: string };

function display(value: unknown) {
  if (typeof value !== "string" || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(value)) return;
  return value.replace(/\s+/g, " ").trim() || undefined;
}

export function requester(value: unknown): Person | undefined {
  if (!value || typeof value !== "object" || !("id" in value)) return;
  const id = value.id;
  if (typeof id !== "string" || !id.trim() || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(id)) return;
  const name = display("name" in value ? value.name : undefined);
  return name && name !== id ? { id, name } : { id };
}

export function Requester({ person }: { person: Person }) {
  return <span className="break-words">Requested by {person.name && <><bdi>{person.name}</bdi> (</>}<bdi className="whitespace-pre-wrap">{person.id}</bdi>{person.name && ")"}</span>;
}
