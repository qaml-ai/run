/** The router gives us a decoded id or key. Escape it once when building a new URL segment. */
export const sessionHref = (id: string, tab?: string) => `sessions/${encodeURIComponent(id)}${tab ? `/${tab}` : ""}`;

/** The anchor a run's block carries in the Conversation tab. */
export const runAnchor = (runId: string | null) => runId ?? undefined;

/** A session's page opened at one run: the Conversation scrolls to it and tints it briefly. */
export const sessionRunHref = (sessionId: string, runId: string) => `${sessionHref(sessionId)}#${runAnchor(runId)}`;
