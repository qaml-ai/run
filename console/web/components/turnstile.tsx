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

export function Turnstile({ siteKey, action, onToken, resetKey = 0 }: {
  siteKey?: string | null;
  action: "signup" | "signin" | "password_reset";
  onToken: (token: string) => void;
  resetKey?: number;
}) {
  const container = useRef<HTMLDivElement>(null);
  const callback = useRef(onToken);
  callback.current = onToken;
  const [error, setError] = useState("");
  useEffect(() => {
    callback.current("");
    if (!siteKey) return;
    let stopped = false;
    let widget: string | undefined;
    let api: TurnstileApi | undefined;
    setError("");
    void loadTurnstile().then((loaded) => {
      if (stopped || !container.current) return;
      api = loaded;
      widget = loaded.render(container.current, {
        sitekey: siteKey, action, theme: "auto",
        callback: (token: string) => { setError(""); callback.current(token); },
        "expired-callback": () => callback.current(""),
        "error-callback": () => { callback.current(""); setError("Verification failed. Refresh and try again."); },
      });
    }).catch((caught: unknown) => {
      if (!stopped) setError(caught instanceof Error ? caught.message : "Verification failed. Refresh and try again.");
    });
    return () => { stopped = true; if (widget && api) api.remove(widget); };
  }, [siteKey, action, resetKey]);
  if (!siteKey) return null;
  return <div><div ref={container} />{error && <p role="alert" className="text-sm text-destructive">{error}</p>}</div>;
}
