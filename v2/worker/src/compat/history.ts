import { isString, stringOrNull } from "./schema.ts";

/** Reverses the workspace-attachment lines for images the facade can show. */
export function historyUploads(
  rawText: unknown,
  files: ReadonlyArray<{ path?: unknown }>,
  prefix: string,
  available?: (path: string) => boolean,
) {
  const paths: string[] = [];
  files.forEach(({ path }) => {
    if (isString(path) && path.startsWith(prefix) && (!available || available(path))) paths.push(path);
  });
  const text = stringOrNull(rawText) ?? "";
  if (paths.length === 0) return { paths, text };
  const markers = paths.map((path) => `Workspace attachment ${JSON.stringify(path)} `);
  const visible = text.split("\n").filter((line) => !markers.some((marker) => line.startsWith(marker)));
  return { paths, text: visible.join("\n") };
}
