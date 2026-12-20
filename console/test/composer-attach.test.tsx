import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readSentRuns, SentRunScope, sentRunScope } from "@/pages/sessions/session/sent-runs";

const sendMessage = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client/sessions", () => ({ sendMessage }));
vi.mock("@/lib/api", () => ({ api }));

const { Composer } = await import("@/pages/sessions/session/conversation/composer");

const scope = sentRunScope({ accountId: "a", tenantId: "t" } as never);
const show = (onSent = vi.fn(), working?: string) => render(
  <SentRunScope value={scope}><Composer sessionId="agt_1" intro="Talk to this agent." working={working} onSent={onSent} /></SentRunScope>,
);
const file = (name: string, type = "text/plain") => new File(["hello"], name, { type });

beforeEach(() => {
  localStorage.clear();
  sendMessage.mockReset();
  api.mockReset();
  api.mockResolvedValue({ files: [
    { path: "uploads/one/a.csv", commit: "c1", contentType: "text/csv" },
    { path: "uploads/two/b.bin", commit: "c1", contentType: "application/octet-stream" },
  ] });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("shows each attached file as a chip that can be removed, and sends none by default", async () => {
  sendMessage.mockResolvedValue({ id: "r1", startedAt: 1 });
  const { container } = show();
  expect(screen.queryByText(/^A run is working now/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Interrupt and send now" })).toBeNull();
  expect(screen.getByRole("textbox").getAttribute("aria-describedby")).toBeNull();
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
  expect(sendMessage.mock.calls).toStrictEqual([["agt_1", "Plain"]]);
  expect(api).not.toHaveBeenCalled();
});

it("describes the live run shortcuts and queues Enter as a new run", async () => {
  sendMessage.mockResolvedValue({ id: "run_next", startedAt: 2 });
  show(vi.fn(), "run_live");
  const hint = screen.getByText(/^A run is working now\. Enter queues this until it finishes\./);
  const box = screen.getByRole("textbox", { description: /^A run is working now\./ });
  expect(box.getAttribute("aria-describedby")).toBe(hint.id);
  expect(within(hint).getByRole("button", { name: "Interrupt and send now" })).toBeTruthy();
  expect(within(hint).getByText("Alt+Enter", { selector: "kbd" })).toBeTruthy();
  await userEvent.type(box, "Next{Enter}");
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith("agt_1", "Next", undefined, { whileRunning: "queue" });
  expect([...readSentRuns(scope, "agt_1")]).toEqual(["run_next"]);
});

it.each(["Alt+Enter", "Interrupt and send now"])("steers with %s without claiming the live run", async action => {
  const user = userEvent.setup();
  const onSent = vi.fn();
  sendMessage.mockResolvedValue({ id: "run_live", startedAt: 1 });
  show(onSent, "run_live");
  await user.type(screen.getByRole("textbox"), "Hold on");
  if (action === "Alt+Enter") await user.keyboard("{Alt>}{Enter}{/Alt}");
  else await user.click(screen.getByRole("button", { name: action }));
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith("agt_1", "Hold on", undefined, { whileRunning: "steer" });
  expect(onSent).toHaveBeenCalledWith({ runId: "run_live", text: "Hold on", at: 1 });
  expect(readSentRuns(scope, "agt_1").size).toBe(0);
});

it("queues with uploaded files, since the server refuses attachments sent into a running run", async () => {
  const user = userEvent.setup();
  const onSent = vi.fn();
  sendMessage.mockResolvedValue({ id: "run_new", startedAt: 2 });
  const { container } = show(onSent, "run_live");
  await user.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, file("a.csv", "text/csv"));
  expect(screen.queryByRole("button", { name: "Interrupt and send now" })).toBeNull();
  await user.type(screen.getByRole("textbox"), "Use this");
  await user.keyboard("{Alt>}{Enter}{/Alt}");
  await waitFor(() => expect(onSent).toHaveBeenCalledOnce());
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith("agt_1", "Use this", [
    { path: "uploads/one/a.csv", commit: "c1", contentType: "text/csv" },
    { path: "uploads/two/b.bin", commit: "c1", contentType: "application/octet-stream" },
  ], { whileRunning: "queue" });
  expect([...readSentRuns(scope, "agt_1")]).toEqual(["run_new"]);
});

it("uploads a single v3 batch and sends the returned references with the message", async () => {
  sendMessage.mockResolvedValue({ id: "r2", startedAt: 1 });
  const onSent = vi.fn();
  const { container } = show(onSent);
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, [file("a.csv", "text/csv"), file("b.bin", "")]);
  await userEvent.type(screen.getByRole("textbox"), "Look at these");
  await userEvent.click(screen.getByRole("button", { name: "Send to the agent" }));
  await waitFor(() => expect(sendMessage).toHaveBeenCalled());
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith("/v3/sessions/agt_1/files", {
    method: "POST", body: { files: [
      { name: "a.csv", base64: "aGVsbG8=", contentType: "text/csv" },
      { name: "b.bin", base64: "aGVsbG8=", contentType: "application/octet-stream" },
    ] },
  });
  expect(sendMessage).toHaveBeenCalledWith("agt_1", "Look at these", [
    { path: "uploads/one/a.csv", commit: "c1", contentType: "text/csv" },
    { path: "uploads/two/b.bin", commit: "c1", contentType: "application/octet-stream" },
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
