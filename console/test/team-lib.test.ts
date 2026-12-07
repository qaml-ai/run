import { describe, expect, it } from "vitest";
import { inviteRoom } from "../web/components/team-invite";
import { expiryLabel, isAdmin, isEmail, joinWords, roleOf, splitEmails, teamLabel, teamNameError } from "../web/lib/team";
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
