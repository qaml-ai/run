import {
  createContext, useContext, useId, type ComponentProps, type ComponentType, type ReactNode,
} from "react";
import {
  Legend, ResponsiveContainer, Tooltip, type DefaultLegendContentProps, type DefaultTooltipContentProps,
} from "recharts";
import { cn } from "@/lib/utils";

const themes = { light: "", dark: ".dark" };
export type ChartConfig = Record<string, {
  label?: ReactNode;
  icon?: ComponentType;
} & ({ color?: string; theme?: never } | { color?: never; theme: Record<keyof typeof themes, string> })>;

const ChartContext = createContext<ChartConfig | null>(null);
function useChart() {
  const config = useContext(ChartContext);
  if (!config) throw new Error("Chart content requires a ChartContainer");
  return config;
}

export function ChartContainer({ id, className, children, config, ...props }: ComponentProps<"div"> & { config: ChartConfig }) {
  const uid = useId();
  const chartId = "chart-" + (id || uid).replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <ChartContext value={config}>
      <div data-slot="chart" data-chart={chartId} className={cn(
        "flex aspect-video min-w-0 justify-center font-sans text-xs/4 tabular-nums",
        "[&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-tooltip-cursor]:stroke-border",
        "[&_.recharts-layer]:outline-none [&_.recharts-sector]:outline-none",
        "[&_.recharts-surface:focus-visible]:outline-2 [&_.recharts-surface:focus-visible]:outline-ring [&_.recharts-surface:focus-visible]:outline-offset-2",
        className,
      )} {...props}>
        <ChartStyle id={chartId} config={config} />
        <ResponsiveContainer>{children}</ResponsiveContainer>
      </div>
    </ChartContext>
  );
}

/** Per-chart series variables, scoped to this instance in each theme. */
export function ChartStyle({ id, config }: { id: string; config: ChartConfig }) {
  const colors = Object.entries(config).filter(([, item]) => item.color || item.theme);
  if (!colors.length) return null;
  return (
    <style>{Object.entries(themes).map(([theme, prefix]) => {
      const vars = colors.map(([name, item]) => {
        const value = item.theme?.[theme as keyof typeof themes] ?? item.color;
        return `--color-${name}: ${value};`;
      });
      return `${prefix} [data-chart="${id}"] { ${vars.join(" ")} }`;
    }).join("\n")}</style>
  );
}

export const ChartTooltip = Tooltip;
export const ChartLegend = Legend;

type ContentProps = DefaultTooltipContentProps & {
  active?: boolean; className?: string; hideLabel?: boolean; hideIndicator?: boolean;
  indicator?: "dot" | "line" | "dashed"; nameKey?: string; labelKey?: string; color?: string;
};
export function ChartTooltipContent({
  active, payload, label, className, labelClassName, labelFormatter, formatter, hideLabel, hideIndicator,
  indicator = "dot", nameKey, labelKey, color,
}: ContentProps) {
  const config = useChart();
  if (!active || !payload?.length) return null;
  const title = config[labelKey ?? String(label)]?.label ?? label;
  return (
    <div className={cn("border-border bg-popover text-popover-foreground grid min-w-32 gap-1 border px-2 py-1 font-sans text-xs/4 shadow-md dark:border-strong/40", className)}>
      {!hideLabel && <div className={cn("font-medium", labelClassName)}>{labelFormatter ? labelFormatter(title, payload) : title}</div>}
      {payload.filter(item => item.type !== "none").map((item, index) => {
        const key = String(nameKey ? item.payload?.[nameKey] ?? nameKey : item.dataKey ?? item.name);
        const series = config[key];
        const swatch = color ?? item.color ?? item.payload?.fill;
        return (
          <div key={key} className="flex items-center gap-2">
            {series?.icon ? <series.icon /> : !hideIndicator && (
              <span aria-hidden="true" className={cn(indicator === "dot" ? "size-2" : indicator === "line" ? "h-3 w-0.5" : "w-3 border-t border-dashed")}
                style={indicator === "dashed" ? { borderColor: swatch } : { background: swatch }} />
            )}
            {formatter ? formatter(item.value, item.name, item, index, payload) : (
              <>
                <span className="text-muted-foreground">{series?.label ?? item.name}</span>
                <span className="ml-auto font-medium tabular-nums">{item.value?.toLocaleString("en-US")}</span>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ChartLegendContent({ payload, className, hideIcon, nameKey, verticalAlign }: DefaultLegendContentProps & {
  className?: string; hideIcon?: boolean; nameKey?: string;
}) {
  const config = useChart();
  if (!payload?.length) return null;
  return (
    <div className={cn("text-muted-foreground flex justify-center gap-3 font-sans text-xs/4", verticalAlign === "top" ? "pb-3" : "pt-3", className)}>
      {payload.filter(item => item.type !== "none").map(item => {
        const key = String(nameKey ?? item.dataKey ?? item.value);
        const series = config[key];
        return (
          <span key={key} className="flex items-center gap-1.5">
            {series?.icon && !hideIcon ? <series.icon /> : <span className="size-2" style={{ background: item.color }} />}
            {series?.label ?? item.value}
          </span>
        );
      })}
    </div>
  );
}
