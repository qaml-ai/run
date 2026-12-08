import { useEffect, useRef, useState } from "react";

type TurnstileApi = {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  remove(widget: string): void;
};

declare global {
  interface Window { turnstile?: TurnstileApi }
}

let scriptLoad: Promise<TurnstileApi> | undefined;
function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!scriptLoad) {
    scriptLoad = new Promise<TurnstileApi>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.onload = () => window.turnstile ? resolve(window.turnstile) : reject(new Error("Verification did not load."));
      script.onerror = () => reject(new Error("Verification did not load. Refresh and try again."));
      document.head.append(script);
    }).catch((error: unknown) => { scriptLoad = undefined; throw error; });
  }
  return scriptLoad;
}

/**
 * Cloudflare's check that a person is asking. `quiet` (a send-again under a message, not a form) shows the widget only
 * when Cloudflare needs a click, at the column's full width; otherwise it passes unseen.
 */
export function Turnstile({ siteKey, action, onToken, resetKey = 0, quiet = false, onAsking }: {
  siteKey?: string | null;
  action: "signup" | "signin" | "password_reset" | "verify_resend";
  onToken: (token: string) => void;
  resetKey?: number;
  quiet?: boolean;
  /** Quiet: told when Cloudflare starts (or stops) asking for a click, so the page can point at the box. */
  onAsking?: (asking: boolean) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const callback = useRef(onToken);
  callback.current = onToken;
  const [error, setError] = useState("");
  // Quiet: whether Cloudflare asked for a click, so the widget takes its place in the column.
  const [asking, setAskingState] = useState(false);
  const asked = useRef(onAsking);
  asked.current = onAsking;
  const setAsking = (value: boolean) => {
    setAskingState(value);
    asked.current?.(value);
  };
  useEffect(() => {
    callback.current("");
    if (!siteKey) return;
    let stopped = false;
    let widget: string | undefined;
    let api: TurnstileApi | undefined;
    setError("");
    setAsking(false);
    void loadTurnstile().then((loaded) => {
      if (stopped || !container.current) return;
      api = loaded;
      widget = loaded.render(container.current, {
        sitekey: siteKey, action, theme: "auto",
        // Once it asks, it stays in view (it says "Success!" after the click) until the next check.
        ...(quiet ? { appearance: "interaction-only", size: "flexible", "before-interactive-callback": () => setAsking(true) } : {}),
        callback: (token: string) => { setError(""); callback.current(token); },
        "expired-callback": () => callback.current(""),
        "error-callback": () => { callback.current(""); setError("Verification failed. Refresh and try again."); },
      });
    }).catch((caught: unknown) => {
      if (!stopped) setError(caught instanceof Error ? caught.message : "Verification failed. Refresh and try again.");
    });
    return () => { stopped = true; if (widget && api) api.remove(widget); };
  }, [siteKey, action, resetKey, quiet]);
  if (!siteKey) return null;
  if (!quiet) return <div><div ref={container} />{error && <p role="alert" className="text-sm text-destructive">{error}</p>}</div>;
  // Quiet and passing unseen, the widget is out of the flow, so the column keeps no gap for it.
  return (
    <div className={asking || error ? undefined : "pointer-events-none absolute"}>
      <div ref={container} />
      {error && <p role="alert" className="text-destructive text-center text-[13px]/5">{error}</p>}
    </div>
  );
}
