import type { ReactNode } from "react";
import { DitherAurora, DitherLiquid, TONES } from "@/components/dither";
import { DitherPanel } from "@/components/ui/dither-panel";
import { Eyebrow } from "@/components/ui/eyebrow";
import { useArtTheme } from "@/hooks/use-art-theme";
import { cn } from "@/lib/utils";

/** CamelCool, the display face: only the first-session moments console/DESIGN.md lists use it. */
export const DISPLAY_STYLE = { fontFamily: '"CamelCool", "Silkscreen", monospace', fontWeight: 400 } as const;
/** Silkscreen, the pixel face of eyebrows, badges, table heads and brand buttons. */
export const PIXEL_STYLE = { fontFamily: '"Silkscreen", monospace' } as const;
/** A ground-colored glow for copy that sits on dither art. */
export const GLOW = "[text-shadow:0_0_16px_rgba(246,244,238,0.85)] dark:[text-shadow:0_0_16px_rgba(11,11,12,0.85)]";

/**
 * A first-session moment in place of an empty list: dither art behind an eyebrow, a CamelCool
 * headline, a line of copy and one brand button. `hero` is the taller panel a page leads with.
 */
export function FirstRunPanel({ art, eyebrow, title, children, action, hero = false }: {
  art: "liquid" | "aurora"; eyebrow: string; title: string; children: ReactNode; action: ReactNode; hero?: boolean;
}) {
  const theme = useArtTheme();
  return (
    <DitherPanel
      className={hero ? "min-h-80" : "min-h-64"}
      art={art === "liquid"
        ? <DitherLiquid variant="swell" theme={theme} strength={TONES.ambient} />
        : <DitherAurora variant="curtain" theme={theme} strength={TONES.ambient} />}
    >
      <div className={cn(hero ? "max-w-xl py-10" : "max-w-lg py-8", GLOW)}>
        <Eyebrow>{eyebrow}</Eyebrow>
        <h2
          className={cn("break-words leading-[1.05] tracking-[0.04em]", hero ? "mt-4 text-[clamp(1.9rem,3.5vw,3rem)]" : "mt-3 text-[clamp(1.6rem,2.8vw,2.4rem)]")}
          style={DISPLAY_STYLE}
        >
          {title}
        </h2>
        <div className="text-muted-foreground mt-3 max-w-lg text-sm leading-relaxed">{children}</div>
        <div className="mt-5 flex flex-wrap items-center gap-4">{action}</div>
      </div>
    </DitherPanel>
  );
}

/**
 * Get started's compact header: an eyebrow, a one-line CamelCool title and one sentence, at most 180px tall. The
 * DitherLiquid swell runs as a band beside the copy (above it on phones), never behind it.
 */
export function SetupBand({ eyebrow, title, children }: { eyebrow: string; title: string; children: ReactNode }) {
  const theme = useArtTheme();
  return (
    <section aria-label={title} className="relative overflow-hidden border">
      <div
        aria-hidden="true"
        className="relative h-10 border-b sm:absolute sm:inset-y-0 sm:right-0 sm:h-auto sm:w-[34%] sm:border-b-0 sm:[mask-image:linear-gradient(to_right,transparent,black_55%)]"
      >
        <DitherLiquid variant="swell" theme={theme} strength={TONES.full} className="absolute inset-0" />
      </div>
      <div className="relative px-5 py-4 sm:max-w-[70%] sm:px-6 sm:py-6">
        <Eyebrow>{eyebrow}</Eyebrow>
        <h1
          className="mt-3 text-[clamp(1.125rem,4.6vw,1.75rem)] leading-[1.15] tracking-[0.04em] text-balance"
          style={DISPLAY_STYLE}
        >
          {title}
        </h1>
        <p className="text-muted-foreground mt-2 max-w-md text-sm/5 text-pretty">{children}</p>
      </div>
    </section>
  );
}

/**
 * An error or not-found page: the code in Silkscreen over the bare aurora curtain, and the words in Figtree on a solid
 * panel, so the art never sits behind something you need to read.
 */
export function StatusPanel({ code, label, detail, action }: { code: string; label: string; detail: ReactNode; action?: ReactNode }) {
  const theme = useArtTheme();
  return (
    <div className="relative grid min-h-[60dvh] place-items-center overflow-hidden border px-4 sm:px-6">
      <div aria-hidden="true" className="pointer-events-none absolute inset-0">
        <DitherAurora variant="curtain" theme={theme} strength={TONES.full} className="absolute inset-0" />
      </div>
      <div className="relative z-10 flex w-full max-w-sm flex-col items-center py-12 text-center">
        <p className={cn("text-foreground text-[clamp(3rem,8vw,5rem)] leading-none", GLOW)} style={PIXEL_STYLE}>{code}</p>
        <div className="bg-background mt-6 w-full border px-5 py-4">
          <h1 className="text-[15px]/[22px] font-semibold">{label}</h1>
          <p className="text-muted-foreground mt-1 text-[13px]/5 text-pretty">{detail}</p>
          {action && <div className="mt-4">{action}</div>}
        </div>
      </div>
    </div>
  );
}

/** Google's "G", in the text color: the console is monochrome. */
export function GoogleMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
      <path d="M12 10.2v3.9h5.5c-.2 1.3-1.6 3.9-5.5 3.9-3.3 0-6-2.7-6-6.1s2.7-6.1 6-6.1c1.9 0 3.1.8 3.8 1.5l2.6-2.5C16.8 3.3 14.6 2.3 12 2.3 6.6 2.3 2.3 6.6 2.3 12s4.3 9.7 9.7 9.7c5.6 0 9.3-3.9 9.3-9.5 0-.6-.1-1.1-.2-1.6H12z" />
    </svg>
  );
}
