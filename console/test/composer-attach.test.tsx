import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SentRunScope, sentRunScope } from "@/pages/sessions/session/sent-runs";

const sendMessage = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client/sessions", () => ({ sendMessage }));
vi.mock("@/lib/api", () => ({ api }));

const { Composer } = await import("@/pages/sessions/session/conversation/composer");

const scope = sentRunScope({ accountId: "a", tenantId: "t" } as never);
const show = (onSent = vi.fn()) => render(
  <SentRunScope value={scope}><Composer sessionId="agt_1" intro="Talk to this agent." onSent={onSent} /></SentRunScope>,
);
const file = (name: string, type = "text/plain") => new File(["hello"], name, { type });

beforeEach(() => {
  localStorage.clear();
  sendMessage.mockReset();
  api.mockReset();
  api.mockImplementation(async (path: string) => path.endsWith("/repo")
    ? { repoId: "repo_1", branch: "refs/heads/main" }
    : { commit: "c1" });
  vi.spyOn(Date, "now").mockReturnValue(1000);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("shows each attached file as a chip that can be removed, and sends none by default", async () => {
  sendMessage.mockResolvedValue({ id: "r1", startedAt: 1 });
  const { container } = show();
  const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  await userEvent.upload(picker, [file("a.csv"), file("b.png", "image/png")]);
  const list = screen.getByRole("list", { name: "Attached files" });
  expect(within(list).getAllByRole("listitem").map(item => item.textContent)).toEqual(["a.csv", "b.png"]);
  await userEvent.click(screen.getByRole("button", { name: "Remove a.csv" }));
  expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "Remove b.png" }));
  expect(screen.queryByRole("list", { name: "Attached files" })).toBeNull();
  await userEvent.type(screen.getByRole("textbox"), "Plain");
  await userEvent.click(screen.getByRole("button", { name: "Send to the agent" }));
  expect(sendMessage).toHaveBeenCalledWith("agt_1", "Plain");
  expect(api).not.toHaveBeenCalled();
});

it("uploads attachments to uploads/<time>-<name> in the session's repository and sends them with the message", async () => {
  sendMessage.mockResolvedValue({ id: "r2", startedAt: 1 });
  const onSent = vi.fn();
  const { container } = show(onSent);
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, [file("a.csv", "text/csv"), file("b.bin", "")]);
  await userEvent.type(screen.getByRole("textbox"), "Look at these");
  await userEvent.click(screen.getByRole("button", { name: "Send to the agent" }));
  await waitFor(() => expect(sendMessage).toHaveBeenCalled());
  expect(api).toHaveBeenNthCalledWith(1, "/v2/agents/agt_1/repo", { method: "PUT", body: {} });
  const [path, init] = api.mock.calls[1];
  expect(path).toBe("/v2/repos/repo_1/write");
  expect(init.body.ref).toBe("refs/heads/main");
  expect(init.body.puts.map((put: { path: string }) => put.path)).toEqual(["uploads/1000-a.csv", "uploads/1000-b.bin"]);
  expect(sendMessage).toHaveBeenCalledWith("agt_1", "Look at these", [
    { path: "uploads/1000-a.csv", commit: "c1", contentType: "text/csv" },
    { path: "uploads/1000-b.bin", commit: "c1", contentType: "application/octet-stream" },
  ]);
  await waitFor(() => expect(onSent).toHaveBeenCalled());
  expect(screen.queryByRole("list", { name: "Attached files" })).toBeNull();
});

it("keeps the message and files when the upload fails", async () => {
  api.mockRejectedValue(new Error("Repository is read-only"));
  const { container } = show();
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, file("a.csv"));
  await userEvent.type(screen.getByRole("textbox"), "Keep me");
  await userEvent.click(screen.getByRole("button", { name: "Send to the agent" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Your message wasn't sent: Repository is read-only");
  expect(sendMessage).not.toHaveBeenCalled();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep me");
  expect(screen.getByRole("list", { name: "Attached files" })).toBeTruthy();
});
