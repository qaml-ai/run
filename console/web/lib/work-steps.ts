/** One tool call in a run, as Get started shows it: what it did, to what, and how it went. */
export interface WorkStep {
  id: string;
  tool: string;
  args?: Record<string, unknown>;
  status: "running" | "done" | "error";
  result?: string;
}

const str = (value: unknown) => (typeof value === "string" ? value : undefined);

/** A fetched page's title: the web tool's `title`, else the page's first heading. Drops " — Site name". */
export function pageTitle(result?: string): string | undefined {
  if (!result) return undefined;
  let title: string | undefined;
  try {
    const parsed = JSON.parse(result) as { title?: unknown; body?: unknown; pages?: { title?: unknown }[] };
    title = str(parsed.title) ?? str(parsed.pages?.[0]?.title) ?? str(parsed.body)?.match(/^#\s+(.+)$/m)?.[1];
  } catch {
    title = result.match(/^#\s+(.+)$/m)?.[1];
  }
  return title?.split(/\s+[—|–]\s+|\s+-\s+/)[0]?.trim() || undefined;
}

function urlParts(value: unknown): { host?: string; path?: string } {
  try {
    const url = new URL(String(value));
    return { host: url.host.replace(/^www\./, ""), path: url.pathname.replace(/\/+$/, "") || "/" };
  } catch {
    return {};
  }
}

/**
 * One step as a short sentence, and what it worked on (shown in mono beside it). `site` is the person's own site:
 * its pages read as "your home page" and show only their path. The tool's own name and arguments stay one click away.
 */
export function stepWords(step: WorkStep, site?: string): { text: string; target?: string } {
  const running = step.status === "running";
  const args = step.args ?? {};
  if (step.status === "error") return { text: step.tool };
  switch (step.tool) {
    case "web_fetch": {
      const { host, path } = urlParts(args.url);
      const own = !!site && !!host && host === urlParts(site.startsWith("http://") ? site : `https://${site}`).host;
      const home = path === "/";
      const sitemap = path?.endsWith("sitemap.xml");
      const title = pageTitle(step.result);
      if (running) return { text: sitemap ? "Opening the sitemap…" : own && home ? "Opening your home page…" : "Opening a page…", target: own ? path : host && `${host}${home ? "" : path}` };
      return {
        text: sitemap ? "Read the sitemap" : own && home ? "Read your home page" : title ? `Read “${title}”` : "Read a page",
        target: own ? (home ? host : path) : host && `${host}${home ? "" : path}`,
      };
    }
    case "web_search": {
      const query = str(args.query);
      return { text: running ? "Searching the web…" : "Searched the web", target: query ? `“${query}”` : undefined };
    }
    case "write":
      return { text: running ? "Saving a file…" : "Saved a file", target: str(args.path) };
    case "read":
      return { text: running ? "Opening a file…" : "Opened a file", target: str(args.path) };
    case "bash":
      return { text: running ? "Running a command…" : "Ran a command", target: str(args.command)?.split("\n")[0] };
    default:
      return { text: running ? `Using ${step.tool}…` : `Used ${step.tool}`, target: undefined };
  }
}

/** A file it wrote in this run, with the text it wrote when the tool call carried it. */
export interface WrittenFile {
  path: string;
  text?: string;
  status: WorkStep["status"];
}

/** The files a run's steps wrote, in the order it first wrote them; a later write of the same file replaces its text. */
export function writtenFiles(steps: WorkStep[]): WrittenFile[] {
  const files = new Map<string, WrittenFile>();
  for (const step of steps) {
    if (step.tool !== "write" || step.status === "error") continue;
    const path = str(step.args?.path);
    if (!path) continue;
    files.set(path, { path, text: str(step.args?.content), status: step.status });
  }
  return [...files.values()];
}

/** Pages it read: finished web reads. */
export const pagesRead = (steps: WorkStep[]) => steps.filter(step => step.tool === "web_fetch" && step.status === "done").length;
