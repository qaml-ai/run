import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SidebarContent } from "@/components/app-sidebar";
import type { Me } from "@/lib/api";
import { routeFor } from "@/lib/nav";

vi.mock("@/components/main-nav", () => { throw new Error("Failed to fetch dynamically imported module"); });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps the account menu usable when the lazy navigation fails", async () => {
  const me = { accountId: "alice", tenantId: "test", name: "Maya" } as Me;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<SidebarContent me={me} route={routeFor("sessions")} overviewTo="" starting={false} />);
  await waitFor(() => expect(error.mock.calls.flat().join(" ")).toContain("MainNavBoundary"));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Maya/ }));
  expect(await screen.findByRole("menuitem", { name: "Settings" })).toBeTruthy();
});
