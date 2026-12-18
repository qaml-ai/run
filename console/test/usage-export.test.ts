import { expect, it } from "vitest";
import { rangeWindow } from "@/lib/home-state";
import { inWindow, sessionUsageCsv, usageCsv, usageDays, utcSpan, type UsageRow } from "@/lib/usage-export";

const zero = { responses: 0, input: 0, output: 0, cost: 0 };
const model = { model: "a", kind: "turn", responses: 1, input: 10, output: 4, cost: 1.25 };
const row: UsageRow = { ...model, day: "2026-12-14" };
const dayHeader = "day_utc,model,kind,responses,input,output,cost_usd\n";
const modelHeader = "model,responses,input,output,cost_usd\n";
const sessionHeader = "session,session_id,model,responses,input,output,cost_usd\n";

it("exports raw UTC days newest first, quoting embedded commas, quotes and line breaks", () => {
  const rows = [
    { ...row, day: "2026-12-13", model: "a,b", kind: "" },
    { ...row, model: 'a"b', kind: "x\ny", cost: 0.12345678 },
    row,
  ];
  expect(usageCsv(rows, "day")).toBe(dayHeader
    + '2026-12-14,a,turn,1,10,4,1.250000\n'
    + '2026-12-14,"a""b","x\ny",1,10,4,0.123457\n'
    + '2026-12-13,"a,b",,1,10,4,1.250000\n');
  expect(rows[0].day).toBe("2026-12-13");
});

it("combines model lines, groups images and VM time, and keeps other kinds separate", () => {
  expect(usageCsv([
    row, { ...row, day: "2026-12-13", kind: "" },
    { ...row, kind: "vm", cost: 10 }, { ...row, model: "b", kind: "vm" },
    { ...row, kind: "image" }, { ...row, kind: "image", model: "b", cost: 0.75 },
    { ...row, kind: "batch" }, { ...row, model: "unused", ...zero },
  ], "model")).toBe(modelHeader
    + "a,2,20,8,2.500000\n"
    + "Image rendering,2,20,8,2.000000\n"
    + "a (batch),1,10,4,1.250000\n"
    + "Running time,2,20,8,11.250000\n");
});

it("exports each session model, deleted keys, the remainder and unattributed spend", () => {
  expect(sessionUsageCsv({
    sessions: [
      { sessionId: "s1", sessionKey: '=a,"b"', responses: 2, input: 20, output: 8, cost: 2.5,
        models: [model, { ...model, model: "@b" }] },
      { sessionId: "s2", sessionKey: null, ...model, models: [model] },
    ],
    otherSessions: { count: 3, ...zero, responses: 5, cost: 3.5 },
    unattributed: { ...zero, cost: 0.125 },
  })).toBe(sessionHeader
    + '"\'=a,""b""",s1,a,1,10,4,1.250000\n'
    + '"\'=a,""b""",s1,\'@b,1,10,4,1.250000\n'
    + "(deleted),s2,a,1,10,4,1.250000\n"
    + "(3 more sessions),,,5,0,0,3.500000\n"
    + "(not tied to a session),,,0,0,0,0.125000\n");
});

it.each(["=", "+", "-", "@", "\t", "\r"])("guards a model starting with %j", prefix => {
  const cell = prefix === "\r" ? '"\'\rx"' : "'" + prefix + "x";
  expect(usageCsv([{ ...row, model: prefix + "x" }], "model")).toBe(modelHeader + cell + ",1,10,4,1.250000\n");
});

it("keeps headers and the unattributed total for empty input", () => {
  expect(usageCsv([], "day")).toBe(dayHeader);
  expect(usageCsv([], "model")).toBe(modelHeader);
  expect(sessionUsageCsv({ sessions: [], otherSessions: null, unattributed: zero })).toBe(
    sessionHeader + "(not tied to a session),,,0,0,0,0.000000\n");
});

it("requests one UTC day more than the local length and keeps the UTC days the window touches", () => {
  const window = rangeWindow("90d", new Date(2026, 2, 10, 12));
  expect(usageDays(window)).toBe(91);
  expect(usageDays({ days: Array(366).fill("x") })).toBe(365);
  const { first, last } = utcSpan(window);
  expect(inWindow({ day: first }, window)).toBe(true);
  expect(inWindow({ day: last }, window)).toBe(true);
  expect(inWindow({ day: "2000-01-01" }, window)).toBe(false);
});
