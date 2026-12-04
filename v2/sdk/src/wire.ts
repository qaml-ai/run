export function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value));
  const text = query.toString();
  return text ? `?${text}` : "";
}

export function unwrapList<T>(value: unknown, ...fields: string[]): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object") {
    const payload = value as Record<string, unknown>;
    for (const field of [...fields, "items"]) if (Array.isArray(payload[field])) return payload[field] as T[];
  }
  return [];
}

export function jsonBody(body: unknown) {
  return { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}
