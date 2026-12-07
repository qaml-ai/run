import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "../web/components/account-menu";
import type { InviteResult, Team, TeamSummary } from "../web/lib/team";
import { TeamPage } from "../web/pages/team";
import { TEAM_NOW, pendingInvite, teamFixture, teamMe } from "./team-fixtures";

const TEAM_URL = "/console/v2/team";
const memberUrl = `${TEAM_URL}/members/acct_sam`;
const inviteUrl = `${TEAM_URL}/invites/${pendingInvite.id}`;

function renderTeam(team: Team, inviteResult?: InviteResult) {
  let current = team;
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === TEAM_URL && init.method === "GET") return Response.json(current);
    if (path === `${TEAM_URL}/invites` && init.method === "POST" && inviteResult) {
      current = { ...current, invites: [...current.invites, ...inviteResult.invites] };
      return Response.json(inviteResult);
    }
    if (path === inviteUrl && init.method === "DELETE") {
      current = { ...current, invites: current.invites.filter(invite => invite.id !== pendingInvite.id) };
      return new Response(null, { status: 204 });
    }
    if (path === memberUrl && init.method === "DELETE") {
      current = { ...current, members: current.members.filter(member => member.accountId !== "acct_sam") };
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${init.method} ${path}`);
  });
  vi.stubGlobal("fetch", fetch);
  const user = userEvent.setup();
  render(<TeamPage me={teamMe(team.you.role)} />);
  return { fetch, user };
}

async function openInvites(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Invite people" }));
  return within(await screen.findByRole("dialog", { name: "Invite people to Northwind" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Team settings", () => {
  beforeEach(() => vi.useFakeTimers({ now: TEAM_NOW, toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  it("shows people, open invites and invite controls to an admin", async () => {
    const { fetch } = renderTeam(teamFixture());
    const people = within(await screen.findByRole("region", { name: "People" }));
    expect(fetch).toHaveBeenCalledWith(TEAM_URL, expect.objectContaining({ method: "GET" }));
    expect(people.getByRole("row", { name: /Maya Okafor \(you\)/ })).toBeTruthy();
    expect(people.getByRole("row", { name: /Sam Lee/ })).toBeTruthy();
    const invites = within(screen.getByRole("region", { name: "Invites" }));
    expect(invites.getByRole("row", { name: /taylor@example\.com.*Emailed/ })).toBeTruthy();
    expect(invites.getByRole("button", { name: "Copy invite link for taylor@example.com" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Invite people" })).toBeTruthy();
  });

  it("names the admins a member can ask and hides admin actions", async () => {
    renderTeam(teamFixture("member"));
    expect(await screen.findByText("Admins manage people and billing. To invite someone, ask Maya Okafor or Jo Park.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^(Invite people|Rename team)$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Actions for (Maya Okafor|Jo Park|the invite)/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Copy invite link/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Actions for Sam Lee" })).toBeTruthy();
  });

  it("offers to invite coworkers when the admin is alone", async () => {
    const team = teamFixture();
    renderTeam({ ...team, members: team.members.filter(member => member.you), invites: [] });
    expect(await screen.findByText("It's just you so far")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Invite people" })).toBeTruthy();
  });

  it("makes chips from typed and pasted addresses and blocks an invalid address", async () => {
    const { fetch, user } = renderTeam(teamFixture());
    const dialog = await openInvites(user);
    const input = dialog.getByLabelText("Email addresses");
    await user.type(input, "pat@example.com{Enter}");
    await user.paste("Alex@example.com; PAT@example.com\ninvalid");
    for (const email of ["pat@example.com", "alex@example.com", "invalid"]) {
      expect(dialog.getByRole("button", { name: `Remove ${email}` })).toBeTruthy();
    }
    await user.click(dialog.getByRole("button", { name: "Send 2 invites" }));
    expect(dialog.getByRole("alert").textContent).toBe("One address doesn't look right. Fix or remove it.");
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
  });

  it("posts the selected role and shows each skipped address with its reason", async () => {
    const invite = { ...pendingInvite, id: "inv_pat", email: "pat@example.com", role: "admin" } as const;
    const { fetch, user } = renderTeam(teamFixture(), {
      invites: [invite],
      skipped: [
        { email: "sam@example.com", reason: "already_member" },
        { email: "taylor@example.com", reason: "already_invited" },
      ],
    });
    const dialog = await openInvites(user);
    await user.click(dialog.getByLabelText("Email addresses"));
    await user.paste("pat@example.com, sam@example.com, taylor@example.com");
    await user.click(dialog.getByRole("radio", { name: /^Admin\b/ }));
    await user.click(dialog.getByRole("button", { name: "Send 3 invites" }));

    const results = within(await screen.findByRole("dialog", { name: "Invited 1 person" }));
    expect(fetch).toHaveBeenCalledWith(`${TEAM_URL}/invites`, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ emails: ["pat@example.com", "sam@example.com", "taylor@example.com"], role: "admin" }),
    }));
    expect(within(results.getByRole("list", { name: "Invited" })).getByText("pat@example.com")).toBeTruthy();
    const [member, pending] = within(results.getByRole("list", { name: "Not invited" })).getAllByRole("listitem");
    expect(within(member).getByText("sam@example.com")).toBeTruthy();
    expect(within(member).getByText("Already on the team")).toBeTruthy();
    expect(within(pending).getByText("taylor@example.com")).toBeTruthy();
    expect(within(pending).getByText("Already invited")).toBeTruthy();
  });

  it("creates invite links and offers a copy button for each when email is unavailable", async () => {
    const invites = ["pat", "alex"].map(person => ({
      ...pendingInvite,
      id: `inv_${person}`,
      email: `${person}@example.com`,
      url: `https://run.camelai.com/console/invite/${person}`,
      emailStatus: "not_configured" as const,
    }));
    const { fetch, user } = renderTeam({ ...teamFixture(), emailEnabled: false }, { invites, skipped: [] });
    const dialog = await openInvites(user);
    await user.click(dialog.getByLabelText("Email addresses"));
    await user.paste("pat@example.com; alex@example.com");
    await user.click(dialog.getByRole("button", { name: "Create 2 links" }));

    const results = within(await screen.findByRole("dialog", { name: "Send these links" }));
    expect(fetch).toHaveBeenCalledWith(`${TEAM_URL}/invites`, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ emails: ["pat@example.com", "alex@example.com"], role: "member" }),
    }));
    for (const invite of invites) {
      expect(results.getByRole("button", { name: `Copy invite link for ${invite.email}` })).toBeTruthy();
    }
  });

  it("deletes a revoked invite and refreshes the list", async () => {
    const { fetch, user } = renderTeam(teamFixture());
    await user.click(await screen.findByRole("button", { name: "Actions for the invite to taylor@example.com" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Revoke invite/ }));
    expect(fetch).toHaveBeenCalledWith(inviteUrl, expect.objectContaining({ method: "DELETE" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Invites" })).toBeNull());
  });

  it("removes a member only after confirming", async () => {
    const { fetch, user } = renderTeam(teamFixture());
    await user.click(await screen.findByRole("button", { name: "Actions for Sam Lee" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Remove from team/ }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Remove Sam Lee?" }));
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
    await user.click(dialog.getByRole("button", { name: "Remove" }));
    expect(fetch).toHaveBeenCalledWith(memberUrl, expect.objectContaining({ method: "DELETE" }));
    await waitFor(() => expect(screen.queryByRole("row", { name: /Sam Lee/ })).toBeNull());
  });

  it("disables Leave team for the last admin", async () => {
    const team = teamFixture();
    const { fetch, user } = renderTeam({ ...team, members: team.members.filter(member => member.you || member.role !== "admin") });
    await user.click(await screen.findByRole("button", { name: "Actions for Maya Okafor" }));
    const leave = await screen.findByRole("menuitem", { name: /^Leave team/ });
    expect(leave.getAttribute("aria-disabled")).toBe("true");
    expect(within(leave).getByText("Make someone else an admin first.")).toBeTruthy();
    await user.click(leave);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
  });
});

describe("account menu team switcher", () => {
  it("omits the team list and makes no request for a one-team account", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const user = userEvent.setup();
    render(<AccountMenu me={teamMe()} />);
    await user.click(screen.getByRole("button", { name: /Maya Okafor/ }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getByRole("menuitem", { name: "Settings" })).toBeTruthy();
    expect(menu.queryByText("Teams")).toBeNull();
    expect(menu.queryAllByRole("menuitemradio")).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loads the teams on open and switches to the selected team", async () => {
    const me = { ...teamMe(), teamCount: 3 };
    const teams: TeamSummary[] = [
      { id: me.tenantId, name: me.tenant, role: "admin", memberCount: 3, active: true },
      { id: "tnt_atlas", name: "Atlas", role: "member", memberCount: 2, active: false },
      { id: "tnt_acme", name: "Acme", role: "admin", memberCount: 1, active: false },
    ];
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
      if (path === "/console/auth/teams" && init.method === "GET") return Response.json({ teams });
      if (path === "/console/auth/teams/switch" && init.method === "POST") return Response.json({ team: teams[1] });
      throw new Error(`Unexpected request: ${init.method} ${path}`);
    });
    const assign = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("location", Object.assign(new URL(location.href), { assign }));
    const user = userEvent.setup();
    render(<AccountMenu me={me} />);
    expect(fetch).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Maya Okafor.*Northwind/ }));

    const menu = within(await screen.findByRole("menu"));
    const atlas = await menu.findByRole("menuitemradio", { name: /Atlas/ });
    expect(menu.getByRole("menuitemradio", { name: /Northwind/, checked: true })).toBeTruthy();
    expect(menu.getByRole("menuitemradio", { name: /Acme/ })).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith("/console/auth/teams", expect.objectContaining({ method: "GET" }));
    await user.click(atlas);

    expect(fetch).toHaveBeenCalledWith("/console/auth/teams/switch", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ teamId: "tnt_atlas" }),
    }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith("/console/"));
  });
});
