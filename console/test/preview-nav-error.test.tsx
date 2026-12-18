import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SidebarContent } from "@/components/app-sidebar";
import type { Me } from "@/lib/api";
import { routeFor } from "@/lib/nav";
import { usePreview } from "@/lib/preview";

vi.mock("@/components/preview-nav", () => { throw new Error("Failed to fetch dynamically imported module"); });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("defaults to the new console even before sign-in reads a preference", () => {
  expect(renderHook(usePreview).result.current).toBe(true);
});

it("keeps the account menu usable when the lazy navigation fails", async () => {
  const me = { accountId: "alice", tenantId: "test", name: "Maya" } as Me;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<SidebarContent me={me} route={routeFor("sessions", { preview: true })} overviewTo="" starting={false} preview />);
  await waitFor(() => expect(error.mock.calls.flat().join(" ")).toContain("PreviewNavBoundary"));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Maya/ }));
  expect(await screen.findByRole("menuitem", { name: "Settings" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: /preview/i })).toBeNull();
});
