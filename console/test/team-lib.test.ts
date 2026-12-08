import { afterEach, describe, expect, it, vi } from "vitest";
import { inviteRoom } from "../web/components/team-invite";
import {
  expiryLabel, isAdmin, isEmail, joinWords, namedAfter, ownsInvite, removeMember, roleOf, sendingPoll, setRole, splitEmails, teamErrorMessage, teamLabel,
  teamNameError, teamsOn,
} from "../web/lib/team";
import { ApiError } from "../web/lib/api";
import { TEAM_NOW, pendingInvite, teamFixture, teamMe } from "./team-fixtures";

describe("team helpers", () => {
  it("splits comma, semicolon and newline lists and normalizes addresses in order", () => {
    expect(splitEmails(" A@b.co, mailto:B@b.co; <C@b.co>\na@B.CO;\r\n, ; ")).toEqual([
      "a@b.co", "b@b.co", "c@b.co",
    ]);
    expect(splitEmails(" ;,\n ")).toEqual([]);
  });

  it('keeps only the email when pasting a contact such as "Name <a@b.co>"', () => {
    expect(splitEmails("Ana Ruiz <Ana@ruiz.studio>, Sam <sam@b.co>; jo@b.co")).toEqual([
      "ana@ruiz.studio", "sam@b.co", "jo@b.co",
    ]);
    expect(splitEmails("a@b.co c@d.co\nAna Ruiz <ana@ruiz.studio>")).toEqual(["a@b.co", "c@d.co", "ana@ruiz.studio"]);
  });

  it.each(["name@example.com", "first.last+tag@sub.example.com"])("accepts %s as an email", email => {
    expect(isEmail(email)).toBe(true);
  });

  it.each(["", "name", "name@example", "two words@example.com", "name@@example.com", "<name@example.com>"])(
    "rejects %j as an email",
    email => expect(isEmail(email)).toBe(false),
  );

  it("joins names with and by default, or with or", () => {
    expect(joinWords([])).toBe("");
    expect(joinWords(["Maya"], "or")).toBe("Maya");
    expect(joinWords(["Maya", "Jo"])).toBe("Maya and Jo");
    expect(joinWords(["Maya", "Jo", "Sam"])).toBe("Maya, Jo and Sam");
    expect(joinWords(["Maya", "Jo", "Sam"], "or")).toBe("Maya, Jo or Sam");
  });

  it.each([
    ["2026-12-07T11:59:59.999Z", "Expired"],
    ["2026-12-07T12:00:00.000Z", "Expired"],
    ["2026-12-07T12:00:00.001Z", "Expires today"],
    ["2026-12-08T11:59:59.999Z", "Expires today"],
    ["2026-12-08T12:00:00.000Z", "Expires tomorrow"],
    ["2026-12-09T11:59:59.999Z", "Expires tomorrow"],
    ["2026-12-09T12:00:00.000Z", "Expires in 2 days"],
    ["not a date", "Expired"],
  ])("labels an expiry of %s as %s", (expiry, label) => {
    expect(expiryLabel(expiry, TEAM_NOW.getTime())).toBe(label);
  });

  it("validates team names and omits tenant ids from team labels", () => {
    expect(teamNameError(" \t ")).toBe("Give the team a name.");
    expect(teamNameError("x".repeat(61))).toBe("Use 60 characters or fewer.");
    expect(teamNameError("x".repeat(60))).toBeUndefined();
    for (const name of ["https://example.com", "<Northwind", "Northwind>"]) {
      expect(teamNameError(name)).toBe("Use a name without “://”, “<” or “>”.");
    }
    const id = "tnt_0123456789abcdef";
    expect(teamNameError(id)).toBe("Choose a name people will recognize.");
    expect(teamLabel(` ${id} `)).toBeUndefined();
    expect(teamLabel(undefined)).toBeUndefined();
    expect(teamLabel(" Northwind ")).toBe("Northwind");
    expect(teamNameError(" Northwind ")).toBeUndefined();
  });

  it("treats sessions from before team roles as admins", () => {
    expect(roleOf({})).toBe("admin");
    expect(isAdmin({})).toBe(true);
    expect(roleOf(teamMe("member"))).toBe("member");
    expect(isAdmin(teamMe("member"))).toBe(false);
    expect(isAdmin(teamMe("admin"))).toBe(true);
  });

  it("enables teams when the session names an active team", () => {
    expect(teamsOn({})).toBe(false);
    expect(teamsOn(teamMe("member"))).toBe(true);
  });

  it("uses the server's ownership decision even when the primary email suggests otherwise", () => {
    const email = "pat@example.com";
    expect(ownsInvite({ email, signedIn: { name: "Pat", email: "other@example.com", matches: true } })).toBe(true);
    expect(ownsInvite({ email, signedIn: { name: "Pat", email, matches: false } })).toBe(false);
  });

  it("falls back to comparing addresses when the server omits matches", () => {
    const email = "pat@example.com";
    const signedIn = { name: "Pat", email: " PAT@Example.com " };
    expect(ownsInvite({ email, signedIn })).toBe(true);
    expect(ownsInvite({ email: "other@example.com", signedIn })).toBe(false);
    expect(ownsInvite({ signedIn })).toBe(false);
    expect(ownsInvite({ email, signedIn: { name: "Pat", email: null } })).toBe(false);
    expect(ownsInvite({ email, signedIn: null })).toBe(false);
  });

  it.each([
    ["  maya OKAFOR ", "Maya Okafor", true],
    ["Maya", "maya okafor", true],
    ["mokafor", "MOKAFOR@example.com", true],
    ["Northwind", "Maya Okafor", false],
    ["May", "Maya Okafor", false],
    ["", "Maya Okafor", false],
    [null, "Maya Okafor", false],
    ["Maya", undefined, false],
  ] as const)("matches the team name %j against the person %j as %s", (team, person, matches) => {
    expect(namedAfter(team, person)).toBe(matches);
  });
});

describe("team member changes", () => {
  const path = "/console/v2/team/members/acct_sam";
  const pending = () => Response.json({ error: { code: "team_change_pending", message: "Team change pending" } }, { status: 503 });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retries a role change twice and returns the updated member", async () => {
    vi.useFakeTimers();
    const member = { ...teamFixture().members.find(person => person.accountId === "acct_sam")!, role: "admin" };
    const fetch = vi.fn().mockImplementationOnce(pending).mockImplementationOnce(pending)
      .mockResolvedValueOnce(Response.json({ member }));
    vi.stubGlobal("fetch", fetch);

    const change = setRole("acct_sam", "admin");
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(800);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(fetch).toHaveBeenCalledTimes(3);
    await expect(change).resolves.toEqual({ member });
    expect(fetch.mock.calls).toEqual(Array.from({ length: 3 }, () => [path, expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ role: "admin" }),
    })]));
  });

  it("retries removal at most twice and keeps revokeKeys on each request", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(pending);
    vi.stubGlobal("fetch", fetch);

    const change = expect(removeMember("acct_sam", { revokeKeys: true })).rejects.toMatchObject({
      status: 503, code: "team_change_pending",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(800);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_600);
    await change;
    expect(fetch.mock.calls).toEqual(Array.from({ length: 3 }, () => [
      `${path}?revokeKeys=true`, expect.objectContaining({ method: "DELETE" }),
    ]));
  });

  it("surfaces a 503 with a different error code immediately", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => Response.json({ error: { code: "unavailable" } }, { status: 503 }));
    vi.stubGlobal("fetch", fetch);

    await expect(removeMember("acct_sam")).rejects.toMatchObject({ status: 503, code: "unavailable" });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({ method: "DELETE" }));
  });
});

describe("invite room", () => {
  it("counts members and open invites toward capacity and frees places at expiry", () => {
    const team = teamFixture();
    team.limits = { maxMembers: 5, maxPendingInvites: 4 };
    team.invites.push({ ...pendingInvite, id: "inv_expired", expiresAt: TEAM_NOW.toISOString() });

    expect(inviteRoom(team, TEAM_NOW.getTime() - 1)).toEqual({ left: 0, full: "people" });
    expect(inviteRoom(team, TEAM_NOW.getTime())).toEqual({ left: 1, full: "people" });
  });

  it("clamps the room to zero when the pending invite limit is exceeded", () => {
    const team = teamFixture();
    team.limits.maxPendingInvites = 1;
    expect(inviteRoom(team, TEAM_NOW.getTime())).toEqual({ left: 0, full: "invites" });
    expect(inviteRoom({ ...team, invites: [] }, TEAM_NOW.getTime())).toEqual({ left: 1, full: "invites" });
  });
});

describe("invite email limits and progress", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const sentAt = Date.parse(pendingInvite.expiresAt) - 7 * DAY;
  const sending = { ...pendingInvite, emailStatus: "sending" as const };

  it("asks again often just after a send, then now and then while retries run", () => {
    expect(sendingPoll([pendingInvite], sentAt)).toBeUndefined();
    expect(sendingPoll([sending], sentAt + 5_000)).toBe(2000);
    expect(sendingPoll([sending], sentAt + 60_000)).toBe(30_000);
    expect(sendingPoll([sending, { ...sending, id: "inv_new", expiresAt: new Date(sentAt + 7 * DAY + 90_000).toISOString() }], sentAt + 100_000)).toBe(2000);
    expect(sendingPoll([sending], sentAt + 7 * DAY + 1)).toBeUndefined();
  });

  it("puts the invite send limits in words and passes other refusals through", () => {
    expect(teamErrorMessage(new ApiError(429, "Invite send limit reached", "team_invite_rate_limited", 30))).toBe("Wait a minute before sending this invite again.");
    expect(teamErrorMessage(new ApiError(429, "Invite send limit reached", "team_invite_rate_limited"))).toBe("Wait a minute before sending this invite again.");
    expect(teamErrorMessage(new ApiError(429, "Invite send limit reached", "team_invite_rate_limited", 900))).toBe("Your team has sent a lot of invites recently. Try again later.");
    expect(teamErrorMessage(new ApiError(409, "The team must keep at least one admin", "team_last_admin"))).toBe("The team must keep at least one admin");
  });
});
