import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorthALook, type WorthALookRow } from "@/components/obs/worth-a-look";

afterEach(cleanup);

it("shows at most three full-row links or buttons and highlights on hover and focus", () => {
  const onHighlight = vi.fn();
  const onClick = vi.fn();
  const rows: WorthALookRow[] = [1, 2, 3, 4].map(i => ({
    key: String(i), days: ["2026-12-1" + i], when: "Dec 1" + i, text: <strong>{i} failed</strong>,
    action: i === 1 ? { label: "Open issue", to: "issues?issue=timeout" } : { label: "Show runs", onClick },
  }));
  const view = render(<WorthALook rows={[]} onHighlight={onHighlight} />);
  expect(view.container.firstChild).toBeNull();
  view.rerender(<WorthALook rows={rows} onHighlight={onHighlight} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  const link = screen.getByRole("link", { name: "Dec 11 1 failed Open issue" });
  expect(link.getAttribute("href")).toBe("/console/issues?issue=timeout");
  fireEvent.mouseEnter(link);
  fireEvent.mouseLeave(link);
  const button = screen.getByRole("button", { name: "Dec 12 2 failed Show runs" });
  fireEvent.focus(button);
  fireEvent.click(screen.getByText("2 failed"));
  fireEvent.blur(button);
  expect(onClick).toHaveBeenCalledOnce();
  expect(onHighlight.mock.calls).toEqual([[rows[0].days], [undefined], [rows[1].days], [undefined]]);
});
