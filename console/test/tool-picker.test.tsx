import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolPicker } from "../web/components/tool-picker";
import type { BuiltinSuite } from "../web/lib/api";
import { toggleTool, unlistedTools } from "../web/lib/tools";

afterEach(cleanup);

describe("toggleTool", () => {
  // "skills" is set from code: the picker doesn't list it, and no change may drop it.
  const value: BuiltinSuite[] = ["skills", "web_fetch", "files"];

  it("keeps tools it doesn't list, in order, when one is turned on", () => {
    expect(toggleTool(value, "bash", true)).toEqual(["files", "bash", "web_fetch", "skills"]);
    expect(toggleTool(["skills", "files"], "human", true)).toEqual(["files", "human", "skills"]);
  });

  it("keeps tools it doesn't list when one is turned off", () => {
    expect(toggleTool(value, "files", false)).toEqual(["skills", "web_fetch"]);
  });

  it("changes nothing when a chosen tool is turned on again", () => {
    expect(toggleTool(value, "files", true)).toEqual(value);
  });

  it("finds the unlisted ones", () => {
    expect(unlistedTools(value)).toEqual(["skills"]);
  });
});

describe("ToolPicker", () => {
  function Harness({ initial, onChange }: { initial: BuiltinSuite[]; onChange: (value: BuiltinSuite[]) => void }) {
    const [value, setValue] = useState(initial);
    return <ToolPicker value={value} onChange={next => { setValue(next); onChange(next); }} />;
  }

  it("never drops a built-in it doesn't list, through any number of changes", () => {
    const onChange = vi.fn();
    render(<Harness initial={["files", "skills"]} onChange={onChange} />);

    fireEvent.click(screen.getByRole("checkbox", { name: /^bash/ }));
    expect(onChange).toHaveBeenLastCalledWith(["files", "bash", "skills"]);
    fireEvent.click(screen.getByRole("checkbox", { name: /^files/ }));
    expect(onChange).toHaveBeenLastCalledWith(["bash", "skills"]);
    fireEvent.click(screen.getByRole("checkbox", { name: /^web_search/ }));
    expect(onChange).toHaveBeenLastCalledWith(["bash", "web_search", "skills"]);
    // Nothing in the list shows it: it is only carried along.
    expect(screen.queryByText("skills")).toBeNull();
  });

  it("opts into account telemetry from More tools", () => {
    const onChange = vi.fn();
    render(<Harness initial={["files"]} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: /^More tools/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^telemetry/ }));
    expect(onChange).toHaveBeenCalledWith(["files", "telemetry"]);
  });

  it("keeps More tools closed and names the chosen ones in its line", () => {
    render(<Harness initial={["files", "human", "delegate"]} onChange={() => {}} />);

    const more = screen.getByRole("button", { name: /^More tools/ });
    expect(more.textContent).toBe("More tools· delegate, human");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("checkbox", { name: /^human/ })).toBeNull();
  });
});
