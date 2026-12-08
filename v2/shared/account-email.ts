// Reset links may carry a destination within the console on the same host.
export function consoleEmailNext(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.startsWith("/console/") || raw.startsWith("/console//") || /[\\\s]/.test(raw)) return undefined;
  if (!raw.isWellFormed()) return undefined;
  const path = new URL(raw, "https://console.invalid");
  return path.pathname.startsWith("/console/") ? raw : undefined;
}
