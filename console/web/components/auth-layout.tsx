import type { ReactNode } from "react";
import { DISPLAY_STYLE, GLOW } from "@/components/brand";
import { DitherLiquid, TONES } from "@/components/dither";
import { Eyebrow } from "@/components/ui/eyebrow";
import { RunLogo } from "@/components/ui/logo";
import { useArtTheme } from "@/hooks/use-art-theme";
import { cn } from "@/lib/utils";

/**
 * Sign-in: the form on the left; from lg, camelRun's dithered current and headline on the right. `anchor="top"` pins
 * the column a fixed distance from the top instead of centring it, for pages whose content grows in place (an error,
 * "Didn't get it?"), so nothing moves under the pointer.
 */
export function AuthLayout({ children, anchor = "center" }: { children: ReactNode; anchor?: "center" | "top" }) {
  const theme = useArtTheme();
  return (
    <div className="grid min-h-dvh lg:grid-cols-2">
      <div className="flex flex-col gap-4 p-6 md:p-10">
        <div className="flex justify-center md:justify-start">
          <a
            href="https://camelai.com/run"
            className="inline-flex items-center hover:opacity-80 transition-opacity outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <RunLogo className="text-lg" />
          </a>
        </div>
        <div className={cn("flex flex-1 justify-center", anchor === "top" ? "items-start pt-[min(6dvh,2.5rem)] md:pt-[min(10dvh,5rem)]" : "items-center")}>
          <div className="w-full max-w-xs">{children}</div>
        </div>
      </div>
      <div className="relative hidden overflow-hidden border-l bg-background lg:block">
        <DitherLiquid variant="current" theme={theme} strength={TONES.ambient} className="absolute inset-0" />
        <div className={cn("absolute inset-0 z-10 flex flex-col justify-end gap-3 p-10 xl:p-14", GLOW)}>
          <Eyebrow>CAMELRUN · CONSOLE</Eyebrow>
          <h2
            className="text-foreground max-w-md text-[clamp(1.75rem,4vw,2.75rem)] leading-[1.05] font-normal tracking-[0.04em]"
            style={DISPLAY_STYLE}
          >
            Durable agents. Hosted.
          </h2>
        </div>
      </div>
    </div>
  );
}
