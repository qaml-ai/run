import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import { inlineLinkStyle } from "./inline-link";

export type WorthALookRow = {
  key: string;
  when: string;
  text: ReactNode;
  action: { label: string; to?: string; onClick?: () => void };
  days?: string[];
};
export type WorthALookProps = {
  rows: WorthALookRow[];
  onHighlight?: (days: string[] | undefined) => void;
};

export function WorthALook({ rows, onHighlight }: WorthALookProps) {
  if (!rows.length) return null;
  return (
    <section className="mt-6">
      <h2 className="mb-2 text-base/6 font-semibold">Worth a look</h2>
      <ul className="divide-y border-y">
        {rows.slice(0, 3).map(({ key, days, when, text, action }) => {
          const highlight = () => onHighlight?.(days);
          const clear = () => onHighlight?.(undefined);
          const props = {
            className: "group hover:bg-secondary focus-visible:ring-ring grid min-h-11 w-full cursor-pointer grid-cols-[104px_minmax(0,1fr)_auto] items-center gap-4 px-3 py-2 text-left text-sm/5 outline-none focus-visible:ring-2 focus-visible:ring-inset",
            onMouseEnter: highlight, onMouseLeave: clear, onFocus: highlight, onBlur: clear, onClick: action.onClick,
          };
          const content = (
            <>
              <span className="text-muted-foreground text-[13px]/5 whitespace-nowrap">{when}</span>
              <span className="break-words [&_code]:font-mono [&_code]:text-xs">{text}</span>
              <span className={inlineLinkStyle + " group-hover:decoration-foreground group-focus-visible:decoration-foreground text-[13px]/5 whitespace-nowrap"}>
                {action.label}
              </span>
            </>
          );
          return (
            <li key={key}>
              {action.to !== undefined
                ? <Link to={action.to} {...props}>{content}</Link>
                : <button type="button" {...props}>{content}</button>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
