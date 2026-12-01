import { useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Eyebrow } from "@/components/ui/eyebrow";
import { DocsLink } from "@/components/info-tip";
import type { DocsPage } from "@/lib/docs";
import { cn } from "@/lib/utils";

/**
 * Anything we show once and never again: an API key, a webhook's signing secret, a channel's secret. The eyebrow
 * "Shown once", the value in Geist Mono with the view's primary "Copy" button under it, then one sentence on where to
 * keep it and an optional docs link. The dialog or step around it ends with a secondary Done or Continue.
 *
 *   <SecretReveal value={token} copyLabel="Copy key" docs="authentication" docsLabel="API keys docs">
 *     Keep it on your server, for example as CAMELRUN_API_KEY. Never put it in a browser or app.
 *   </SecretReveal>
 */
export function SecretReveal({ value, copyLabel = "Copy", children, docs, docsLabel, className }: {
  value: string;
  /** The button's words; "Copy" unless the view holds more than one value. */
  copyLabel?: string;
  /** One sentence: where to keep it. */
  children?: ReactNode;
  docs?: DocsPage;
  docsLabel?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div data-slot="secret-reveal" className={cn("grid gap-3", className)}>
      <div className="bg-background border-foreground/40 grid gap-3 border p-3.5">
        <Eyebrow>SHOWN ONCE</Eyebrow>
        <code className="block font-mono text-[13px]/5 break-all select-all">{value}</code>
        <div>
          <Button
            type="button"
            onClick={async () => {
              await navigator.clipboard.writeText(value);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
            {copied ? "Copied" : copyLabel}
          </Button>
          <span className="sr-only" aria-live="polite">{copied ? "Copied" : ""}</span>
        </div>
      </div>
      {(children || docs) && (
        <p className="text-muted-foreground text-[13px]/5 text-pretty">
          {children}
          {children && docs && " "}
          {docs && <DocsLink page={docs}>{docsLabel}</DocsLink>}
        </p>
      )}
    </div>
  );
}
