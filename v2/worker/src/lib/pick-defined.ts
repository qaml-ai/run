export function pickDefined<T extends Record<string, unknown>>(obj: T, fields = Object.keys(obj)): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const key of fields) if (obj[key] !== undefined) out[key] = obj[key];
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}
