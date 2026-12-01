import type { CSSProperties } from "react";
import { Loader2Icon } from "lucide-react";
import { useRender } from "@base-ui/react/use-render";

import { cn } from "@/lib/utils";

type PixelButtonVariant = "primary" | "secondary" | "ghost";
type PixelButtonSize = "default" | "sm" | "lg" | "hero";

type PixelButtonBaseProps = {
  variant?: PixelButtonVariant;
  size?: PixelButtonSize;
  loading?: boolean;
};

type PixelButtonAnchorProps = PixelButtonBaseProps &
  Omit<useRender.ComponentProps<"a">, keyof PixelButtonBaseProps> & {
    href: string;
  };

type PixelButtonNativeProps = PixelButtonBaseProps &
  Omit<useRender.ComponentProps<"button">, keyof PixelButtonBaseProps> & {
    href?: never;
  };

export type PixelButtonProps = PixelButtonAnchorProps | PixelButtonNativeProps;

const variants: Record<PixelButtonVariant, string> = {
  primary: "bg-foreground text-background hover:opacity-80",
  secondary:
    "border border-border text-foreground bg-background/55 hover:border-foreground/50",
  ghost:
    "text-muted-foreground hover:text-foreground underline-offset-4 hover:underline px-0 py-0",
};

const sizes: Record<PixelButtonSize, string> = {
  // Heights match Button: sm 28, default 32, lg 40. `hero` is lg with more room, for sign-in and first-run panels.
  sm: "h-7 px-3 text-[10px]",
  default: "h-8 px-4",
  lg: "h-10 px-5",
  hero: "h-10 px-6",
};

const fontStyle: CSSProperties = {
  fontFamily: '"Silkscreen", monospace',
};

export function PixelButton({
  variant = "primary",
  size = "default",
  render,
  loading = false,
  className,
  style,
  href,
  type = href === undefined && render === undefined ? "button" : undefined,
  children,
  ...props
}: PixelButtonProps) {
  const classes = cn(
    "inline-flex shrink-0 items-center justify-center gap-2 uppercase select-none rounded-none transition text-[11px] leading-none tracking-[0.22em] disabled:opacity-50 disabled:pointer-events-none",
    variants[variant],
    sizes[size],
    className,
  );
  const styles = { ...style, ...fontStyle };
  const loadingIndicator = loading ? (
    <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
  ) : null;

  return useRender({
    defaultTagName: href === undefined ? "button" : "a",
    render,
    props: {
      ...props,
      type,
      ...(href === undefined ? {} : { href }),
      className: classes,
      style: styles,
      children: <>{loadingIndicator}{children}</>,
    },
  });
}
