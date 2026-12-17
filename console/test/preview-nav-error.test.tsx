import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SidebarContent } from "@/components/app-sidebar";
import type { Me } from "@/lib/api";
import { routeFor } from "@/lib/nav";
import { consumePreview } from "@/lib/preview";

vi.mock("@/components/preview-nav", () => { throw new Error("Failed to fetch dynamically imported module"); });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("keeps the account menu and opt-out usable when the lazy preview navigation fails", async () => {
  const me = { accountId: "alice", tenantId: "test", name: "Maya" } as Me;
  const key = "camelrun.preview:alice";
  localStorage.setItem(key, "new-console");
  consumePreview(me);
  const replace = vi.fn();
  vi.stubGlobal("location", { origin: location.origin, replace });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(me)));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<SidebarContent me={me} route={routeFor("sessions", { preview: true })} overviewTo="" starting={false} preview />);
  await waitFor(() => expect(error.mock.calls.flat().join(" ")).toContain("PreviewNavBoundary"));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Maya/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Turn off the preview" }));
  expect(localStorage.getItem(key)).toBe("off");
  expect(replace).toHaveBeenCalledExactlyOnceWith("/console/");
});
