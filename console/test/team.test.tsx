import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "../web/components/account-menu";
import type { ApiToken } from "../web/lib/api";
import type { InviteResult, Team, TeamSummary } from "../web/lib/team";
import { TeamPage } from "../web/pages/team";
import { TEAM_NOW, pendingInvite, samKey, teamFixture, teamMe } from "./team-fixtures";

const TEAM_URL = "/console/v2/team";
const memberUrl = `${TEAM_URL}/members/acct_sam`;
const inviteUrl = `${TEAM_URL}/invites/${pendingInvite.id}`;
const tokensUrl = "/console/v2/tokens";

function renderTeam(team: Team, { inviteResult, joinedMeanwhile = [], resendResponse, tokens = [], failFirstLoad = false, failTokens = false, roleSaves }: {
  inviteResult?: InviteResult;
  /** People who joined while the invite dialog was open (the team fills up between the room check and the send). */
  joinedMeanwhile?: Team["members"];
  resendResponse?: Response;
  tokens?: ApiToken[];
  failFirstLoad?: boolean;
  failTokens?: boolean;
  roleSaves?: Record<string, Promise<void>>;
} = {}) {
  let current = team;
  let loadFailed = false;
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === TEAM_URL && init.method === "GET") {
      if (failFirstLoad && !loadFailed) {
        loadFailed = true;
        return Response.json({ error: "Team service unavailable" }, { status: 503 });
      }
      return Response.json(current);
    }
    if (path === TEAM_URL && init.method === "PATCH") {
      current = { ...current, team: { ...current.team, name: JSON.parse(String(init.body)).name } };
      return Response.json({ team: current.team });
    }
    if (path === tokensUrl && init.method === "GET") {
      return failTokens ? Response.json({ error: "API keys unavailable" }, { status: 503 }) : Response.json({ tokens });
    }
    if (path === `${TEAM_URL}/invites` && init.method === "POST" && inviteResult) {
      current = { ...current, members: [...current.members, ...joinedMeanwhile], invites: [...current.invites, ...inviteResult.invites] };
      return Response.json(inviteResult);
    }
    if (path === `${inviteUrl}/resend` && init.method === "POST" && resendResponse) {
      return resendResponse;
    }
    if (path === inviteUrl && init.method === "DELETE") {
      current = { ...current, invites: current.invites.filter(invite => invite.id !== pendingInvite.id) };
      return new Response(null, { status: 204 });
    }
    const accountId = path.startsWith(`${TEAM_URL}/members/`) ? path.slice(`${TEAM_URL}/members/`.length) : "";
    const roleSave = roleSaves?.[accountId];
    if (init.method === "PATCH" && roleSave) {
      await roleSave;
      const { role } = JSON.parse(String(init.body));
      const members = current.members.map(member => member.accountId === accountId ? { ...member, role } : member);
      current = { ...current, members };
      return Response.json({ member: members.find(member => member.accountId === accountId) });
    }
    if ((path === memberUrl || path === `${memberUrl}?revokeKeys=true`) && init.method === "DELETE") {
      current = { ...current, members: current.members.filter(member => member.accountId !== "acct_sam") };
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${init.method} ${path}`);
  });
  vi.stubGlobal("fetch", fetch);
  const user = userEvent.setup();
  render(<TeamPage me={teamMe(team.you?.role ?? "admin")} />);
  return { fetch, user };
}

async function openInvites(user: ReturnType<typeof userEvent.setup>, title = "Invite people to Northwind") {
  await user.click(await screen.findByRole("button", { name: "Invite people" }));
  return within(await screen.findByRole("dialog", { name: title }));
}

async function openRemoval(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Actions for Sam Lee" }));
  await user.click(await screen.findByRole("menuitem", { name: "Remove from team They lose access to the team right away." }));
  return within(await screen.findByRole("alertdialog", { name: "Remove Sam Lee?" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Team settings", () => {
  beforeEach(() => vi.useFakeTimers({ now: TEAM_NOW, toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  it("shows admin controls from the session when the team response has no current member", async () => {
    const { fetch } = renderTeam({ ...teamFixture(), you: null });
    const people = within(await screen.findByRole("region", { name: "People" }));
    expect(fetch).toHaveBeenCalledWith(TEAM_URL, expect.objectContaining({ method: "GET" }));
    expect(people.getByRole("row", { name: /Maya Okafor \(you\)/ })).toBeTruthy();
    expect(people.getByRole("row", { name: /Sam Lee/ })).toBeTruthy();
    const invites = within(screen.getByRole("region", { name: "Invites" }));
    expect(invites.getByText(/Each link works once, for 7\s+days, and only for the address it was sent to\./)).toBeTruthy();
    expect(invites.getByRole("row", { name: /taylor@example\.com.*Emailed/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Invite people" })).toBeTruthy();
  });

  it("names the admins a member can ask and hides invites and admin actions", async () => {
    renderTeam(teamFixture("member"));
    expect(await screen.findByText("Admins manage people and billing. To invite someone, ask Maya Okafor or Jo Park.")).toBeTruthy();
    expect(screen.getByRole("region", { name: "People" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Invites" })).toBeNull();
    expect(screen.queryByText(pendingInvite.email)).toBeNull();
    expect(screen.queryByRole("region", { name: "Name" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Invite people" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Actions for (Maya Okafor|Jo Park|the invite)/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Actions for Sam Lee" })).toBeTruthy();
  });

  it("shows the invited address on its own line below the member's account email", async () => {
    const team = teamFixture();
    team.members = team.members.map(member => member.accountId === "acct_sam"
      ? { ...member, invitedEmail: "sam@northwind.dev" } : member);
    renderTeam(team);

    const sam = within(await screen.findByRole("row", { name: /Sam Lee/ }));
    expect(sam.getByText("sam@example.com").nextElementSibling).toBe(sam.getByText("Invited as sam@northwind.dev"));
    const jo = within(screen.getByRole("row", { name: /Jo Park/ }));
    expect(jo.getByText("jo@example.com")).toBeTruthy();
    expect(jo.queryByText(/Invited as/)).toBeNull();
  });

  it("opens Rename from the Name section", async () => {
    const { user } = renderTeam(teamFixture());
    const name = within(await screen.findByRole("region", { name: "Name" }));
    expect(name.getByText("Northwind")).toBeTruthy();
    await user.click(name.getByRole("button", { name: "Rename" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Rename team" }));
    expect(dialog.getByRole<HTMLInputElement>("textbox", { name: "Team name" }).value).toBe("Northwind");
  });

  it("offers to name a team still named after one of its members", async () => {
    const team = teamFixture();
    team.team = { ...team.team, name: "Ana" };
    team.members = team.members.map(member => member.accountId === "acct_jo" ? { ...member, name: "Ana Ruiz" } : member);
    const { user } = renderTeam(team);
    const name = within(await screen.findByRole("region", { name: "Name" }));

    expect(name.getByText((_, element) => element?.textContent === "Ana Ruiz's team · not named yet")).toBeTruthy();
    expect(screen.getByText("The people who share this team's agents, API keys and credit.")).toBeTruthy();
    await user.click(name.getByRole("button", { name: "Name team" }));
    expect(await screen.findByRole("dialog", { name: "Name your team" })).toBeTruthy();
  });

  it("shows the team's member limit in the page info", async () => {
    const team = teamFixture();
    const { user } = renderTeam({ ...team, limits: { ...team.limits, maxMembers: 17 } });
    await screen.findByRole("region", { name: "People" });
    await user.click(screen.getByRole("button", { name: "About team" }));
    expect(await screen.findByText("Adding people is free. A team can have up to 17 people.")).toBeTruthy();
  });

  it("puts the retry action in the team load error alert", async () => {
    const { fetch, user } = renderTeam(teamFixture(), { failFirstLoad: true });
    const alert = within(await screen.findByRole("alert"));
    expect(alert.getByText("The team didn't load")).toBeTruthy();
    expect(alert.getByText("Team service unavailable")).toBeTruthy();
    await user.click(alert.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "People" })).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("offers to invite coworkers when the admin is alone", async () => {
    const team = teamFixture();
    renderTeam({ ...team, members: team.members.filter(member => member.you), invites: [] });
    expect(await screen.findByText("It's just you so far")).toBeTruthy();
    expect(screen.getByText("Invite coworkers by email. Adding people is free.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Invite people" })).toBeTruthy();
  });

  it.each([
    { emailEnabled: true, invalidLabel: "Send invites", validLabel: "Send 2 invites" },
    { emailEnabled: false, invalidLabel: "Create links", validLabel: "Create 2 links" },
  ])("validates typed and pasted addresses with email enabled=$emailEnabled", async ({ emailEnabled, invalidLabel, validLabel }) => {
    const { fetch, user } = renderTeam({ ...teamFixture(), emailEnabled });
    const dialog = await openInvites(user);
    if (emailEnabled) {
      expect(dialog.getByText("Each person gets an email with a link to join. Adding people is free; what they run uses the team's credit.")).toBeTruthy();
    }
    const input = dialog.getByLabelText("Email addresses");
    await user.type(input, "pat@example.com{Enter}");
    expect(dialog.getByRole("radiogroup", { name: "Role" })).toBeTruthy();
    await user.paste("Alex@example.com; PAT@example.com\ninvalid");
    for (const email of ["pat@example.com", "alex@example.com", "invalid"]) {
      expect(dialog.getByRole("button", { name: `Remove ${email}` })).toBeTruthy();
    }
    expect(dialog.getByRole("radiogroup", { name: "Role for everyone" })).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: invalidLabel }));
    expect(dialog.getByRole("alert").textContent).toBe("One address doesn't look right. Fix or remove it.");
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
    await user.click(dialog.getByRole("button", { name: "Remove invalid" }));
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.getByRole("button", { name: validLabel })).toBeTruthy();
    expect(dialog.getByRole("radiogroup", { name: "Role for everyone" })).toBeTruthy();
  });

  it.each([
    { scenario: "unnamed team", name: teamFixture().team.id, email: "maya@northwind.dev", placeholder: "For example, Northwind" },
    { scenario: "unnamed team with personal email", name: teamFixture().team.id, email: "maya@gmail.com", placeholder: "Your company or group" },
    { scenario: "team named after you", name: "Maya", email: "maya@northwind.dev", placeholder: "For example, Northwind" },
    { scenario: "team named after you with personal email", name: "Maya", email: "maya@gmail.com", placeholder: "Your company or group" },
    { scenario: "team named after you with a surname domain", name: "Maya", email: "maya@okafor.dev", placeholder: "Your company or group" },
  ])("offers an empty team name field for a $scenario and focuses email", async ({ name, email, placeholder }) => {
    const team = teamFixture();
    team.team = { ...team.team, name };
    team.members = team.members.map(member => member.you ? { ...member, email } : member);
    const { user } = renderTeam(team);
    const dialog = await openInvites(user, "Invite people");
    const nameInput = dialog.getByRole<HTMLInputElement>("textbox", { name: "Team name" });
    expect(nameInput.value).toBe("");
    expect(nameInput.placeholder).toBe(placeholder);
    await waitFor(() => expect(document.activeElement).toBe(dialog.getByRole("textbox", { name: "Email addresses" })));
  });

  it("requires a name before sending invites for an unnamed team", async () => {
    const team = teamFixture();
    team.team = { ...team.team, name: team.team.id };
    const { fetch, user } = renderTeam(team);
    const dialog = await openInvites(user, "Invite people");
    await user.type(dialog.getByLabelText("Email addresses"), "pat@example.com");
    await user.click(dialog.getByRole("button", { name: "Send invite" }));
    expect(dialog.getByRole("alert").textContent).toBe("Give the team a name.");
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
  });

  it.each([
    { scenario: "keeps the name", edit: undefined, expectedName: undefined },
    { scenario: "changes the name", edit: "  Atlas  ", expectedName: "Atlas" },
  ])("$scenario when inviting from a founder-named team", async ({ edit, expectedName }) => {
    const team = teamFixture();
    team.team = { ...team.team, name: "Maya" };
    const invite = { ...pendingInvite, id: "inv_pat", email: "pat@example.com" };
    const { fetch, user } = renderTeam(team, { inviteResult: { invites: [invite], skipped: [] } });
    const dialog = await openInvites(user, "Invite people");
    expect(dialog.getByText(`Invites say "Maya Okafor's team" until you name it.`)).toBeTruthy();
    if (edit) await user.type(dialog.getByRole("textbox", { name: "Team name" }), edit);
    await user.type(dialog.getByLabelText("Email addresses"), invite.email);
    await user.click(dialog.getByRole("button", { name: "Send invite" }));
    expect(await screen.findByRole("row", { name: /pat@example\.com/ })).toBeTruthy();

    const writes = fetch.mock.calls.filter(([, init]) => init.method !== "GET");
    expect(writes).toEqual([
      ...(expectedName ? [[TEAM_URL, expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: expectedName }) })]] : []),
      [`${TEAM_URL}/invites`, expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ emails: [invite.email], role: "member" }),
      })],
    ]);
  });

  it.each([
    { emails: ["pat@example.com"], submit: "Send invite", title: "Invited 1 person" },
    { emails: ["pat@example.com", "alex@example.com"], submit: "Send 2 invites", title: "Invited 2 people" },
  ])("shows a dismissible '$title' notice after the first send on a named team", async ({ emails, submit, title }) => {
    const team = teamFixture();
    team.members = team.members.filter(member => member.you);
    team.invites = [];
    const invites = emails.map((email, index) => ({ ...pendingInvite, id: `inv_${index}`, email }));
    const { user } = renderTeam(team, { inviteResult: { invites, skipped: [] } });
    const dialog = await openInvites(user);
    expect(dialog.queryByRole("textbox", { name: "Team name" })).toBeNull();
    await user.type(dialog.getByLabelText("Email addresses"), emails.join(";"));
    await user.click(dialog.getByRole("button", { name: submit }));

    const section = within(await screen.findByRole("region", { name: "Invites" }));
    const status = within(await section.findByRole("status"));
    expect(status.getByText(title)).toBeTruthy();
    expect(status.getByText("They'll get an email with a link to join.")).toBeTruthy();
    await user.click(status.getByRole("button", { name: "Dismiss" }));
    expect(section.queryByRole("status")).toBeNull();
    for (const email of emails) expect(section.getByText(email)).toBeTruthy();
  });

  it("tells the admin how many addresses to remove when only some invites fit", async () => {
    const team = teamFixture();
    team.limits = { ...team.limits, maxPendingInvites: 2 };
    const { fetch, user } = renderTeam(team);
    const dialog = await openInvites(user);
    await user.click(dialog.getByLabelText("Email addresses"));
    await user.paste("pat@example.com, alex@example.com, casey@example.com");
    await user.click(dialog.getByRole("button", { name: "Send 3 invites" }));
    expect(dialog.getByRole("alert").textContent).toBe("There's room for 1 more invite right now. Remove 2 addresses, or revoke an open invite.");
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
  });

  it("posts the selected role and shows each skipped address with its reason", async () => {
    const invite = { ...pendingInvite, id: "inv_pat", email: "pat@example.com", role: "admin" } as const;
    const team = teamFixture();
    team.limits = { ...team.limits, maxMembers: 8 };
    const joinedMeanwhile = ["lee", "ravi", "noor"].map(person => ({ ...team.members[2], accountId: `acct_${person}`, email: `${person}@example.com` }));
    const { fetch, user } = renderTeam(team, { joinedMeanwhile, inviteResult: {
      invites: [invite],
      skipped: [
        { email: "sam@example.com", reason: "already_member" },
        { email: "taylor@example.com", reason: "already_invited" },
        { email: "alex@example.com", reason: "limit" },
      ],
    } });
    const dialog = await openInvites(user);
    await user.click(dialog.getByLabelText("Email addresses"));
    await user.paste("pat@example.com, sam@example.com, taylor@example.com, alex@example.com");
    await user.click(dialog.getByRole("radio", { name: /^Admin\b/ }));
    await user.click(dialog.getByRole("button", { name: "Send 4 invites" }));

    const results = within(await screen.findByRole("dialog", { name: "Invited 1 person" }));
    expect(fetch).toHaveBeenCalledWith(`${TEAM_URL}/invites`, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ emails: ["pat@example.com", "sam@example.com", "taylor@example.com", "alex@example.com"], role: "admin" }),
    }));
    expect(within(results.getByRole("list", { name: "Invited" })).getByText("pat@example.com")).toBeTruthy();
    const [member, pending, limit] = within(results.getByRole("list", { name: "Not invited" })).getAllByRole("listitem");
    expect(within(member).getByText("sam@example.com")).toBeTruthy();
    expect(within(member).getByText("Already on the team")).toBeTruthy();
    expect(within(pending).getByText("taylor@example.com")).toBeTruthy();
    expect(within(pending).getByText("Already invited")).toBeTruthy();
    expect(within(limit).getByText("No room: a team can have 8 people, counting open invites")).toBeTruthy();
  });

  it("says no invites were sent when every address hit the team's email limit", async () => {
    const { user } = renderTeam(teamFixture(), { inviteResult: {
      invites: [],
      skipped: [{ email: "pat@example.com", reason: "limit" }, { email: "alex@example.com", reason: "limit" }],
    } });
    const dialog = await openInvites(user);
    await user.click(dialog.getByLabelText("Email addresses"));
    await user.paste("pat@example.com, alex@example.com");
    await user.click(dialog.getByRole("button", { name: "Send 2 invites" }));
    const results = within(await screen.findByRole("dialog", { name: "No invites sent" }));
    expect(results.getAllByText("Too many invites sent recently: try again later")).toHaveLength(2);
  });

  it("says the team has sent too many invites when one is skipped for a limit with room left", async () => {
    const { user } = renderTeam(teamFixture(), { inviteResult: {
      invites: [{ ...pendingInvite, id: "inv_pat", email: "pat@example.com" }],
      skipped: [{ email: "alex@example.com", reason: "limit" }],
    } });
    const dialog = await openInvites(user);
    await user.click(dialog.getByLabelText("Email addresses"));
    await user.paste("pat@example.com, alex@example.com");
    await user.click(dialog.getByRole("button", { name: "Send 2 invites" }));
    const results = within(await screen.findByRole("dialog", { name: "Invited 1 person" }));
    const [limit] = within(results.getByRole("list", { name: "Not invited" })).getAllByRole("listitem");
    expect(within(limit).getByText("Too many invites sent recently: try again later")).toBeTruthy();
  });

  it.each([
    { retryAfter: 45, message: "Wait a minute before sending this invite again." },
    { retryAfter: 1800, message: "Your team has sent a lot of invites recently. Try again later." },
  ])("explains a resend refused with Retry-After $retryAfter", async ({ retryAfter, message }) => {
    const { user } = renderTeam(teamFixture(), {
      resendResponse: Response.json(
        { error: { code: "team_invite_rate_limited", message: "Invite send limit reached" } },
        { status: 429, headers: { "Retry-After": String(retryAfter) } },
      ),
    });
    await user.click(await screen.findByRole("button", { name: "Actions for the invite to taylor@example.com" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Resend invite/ }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByText("Invite send limit reached")).toBeNull();
  });

  it("creates invite links and offers a copy button for each when email is unavailable", async () => {
    const invites = ["pat", "alex"].map(person => ({
      ...pendingInvite,
      id: `inv_${person}`,
      email: `${person}@example.com`,
      url: `https://run.camelai.com/console/invite/${person}`,
      emailStatus: "not_configured" as const,
    }));
    const { fetch, user } = renderTeam({ ...teamFixture(), emailEnabled: false }, { inviteResult: { invites, skipped: [] } });
    const section = within(await screen.findByRole("region", { name: "Invites" }));
    expect(section.getByText(/^Email isn't set up/).textContent).toBe(
      "Email isn't set up on this server, so copy each link and send it yourself. Each works once, for 7\u00a0days, and only for its address.",
    );
    const dialog = await openInvites(user);
    await user.click(dialog.getByLabelText("Email addresses"));
    await user.paste("pat@example.com; alex@example.com");
    await user.click(dialog.getByRole("button", { name: "Create 2 links" }));

    const results = within(await screen.findByRole("dialog", { name: "Send these links" }));
    expect(results.getByText(/^Email isn't set up/).textContent).toBe(
      "Email isn't set up on this server, so send each person their link yourself. They join with a Google or GitHub account that uses the address you invited. Each link works once, for 7\u00a0days.",
    );
    expect(fetch).toHaveBeenCalledWith(`${TEAM_URL}/invites`, expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ emails: ["pat@example.com", "alex@example.com"], role: "member" }),
    }));
    for (const invite of invites) {
      expect(results.getByRole("button", { name: `Copy invite link for ${invite.email}` })).toBeTruthy();
    }
  });

  it.each([
    { emailEnabled: true, emailStatus: "sent", status: "pending", label: "Emailed", inline: null },
    { emailEnabled: true, emailStatus: "sending", status: "pending", label: "Sending", inline: null },
    { emailEnabled: true, emailStatus: "failed", status: "pending", label: "Email failed", inline: "Copy link" },
    { emailEnabled: false, emailStatus: "not_configured", status: "pending", label: "Not emailed", inline: "Copy link" },
    { emailEnabled: true, emailStatus: "sent", status: "expired", label: "Expired", inline: "Resend" },
    { emailEnabled: false, emailStatus: "not_configured", status: "expired", label: "Expired", inline: "New link" },
  ] as const)("shows actions for $label with email enabled=$emailEnabled", async ({ emailEnabled, emailStatus, status, label, inline }) => {
    const invite = { ...pendingInvite, emailStatus, status };
    const { user } = renderTeam({ ...teamFixture(), emailEnabled, invites: [invite] });
    const row = within(await screen.findByRole("row", { name: new RegExp(label) }));
    if (label === "Email failed") {
      for (const state of row.getAllByText(label)) {
        expect(state.classList.contains("text-destructive")).toBe(true);
        expect(state.closest('[data-slot="status-badge"]')).toBeNull();
      }
    }
    const menuButton = row.getByRole("button", { name: `Actions for the invite to ${invite.email}` });
    const inlineActions = row.getAllByRole("button").filter(button => button !== menuButton);
    expect(inlineActions.map(button => button.textContent)).toEqual(inline ? [inline] : []);
    if (status === "expired") expect(row.getByRole("button", { name: `${inline} for ${invite.email}` })).toBe(inlineActions[0]);
    await user.click(menuButton);
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getByRole("menuitem", { name: /^Resend invite/ })).toBeTruthy();
    expect(menu.getByRole("menuitem", { name: /^Revoke invite/ })).toBeTruthy();
    if (status === "pending") {
      const copy = within(menu.getByRole("menuitem", { name: /^Copy link/ }));
      expect(copy.getByText("To send it yourself. Only this address can join with it.")).toBeTruthy();
    } else {
      expect(menu.queryByRole("menuitem", { name: /^Copy link/ })).toBeNull();
    }
  });

  it("calls the inviter 'you' only when the account IDs match", async () => {
    const otherInvite = {
      ...pendingInvite,
      id: "inv_pat",
      email: "pat@example.com",
      invitedBy: { ...pendingInvite.invitedBy, accountId: "acct_other" },
    };
    renderTeam({ ...teamFixture(), invites: [pendingInvite, otherInvite] });

    const yourRow = within(await screen.findByRole("row", { name: /taylor@example\.com/ }));
    const otherRow = within(screen.getByRole("row", { name: /pat@example\.com/ }));
    expect(yourRow.getByText("Invited by you ·")).toBeTruthy();
    expect(otherRow.getByText("Invited by Maya Okafor ·")).toBeTruthy();
  });

  it("deletes a revoked invite and refreshes the list", async () => {
    const { fetch, user } = renderTeam(teamFixture());
    await user.click(await screen.findByRole("button", { name: "Actions for the invite to taylor@example.com" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Revoke invite/ }));
    expect(fetch).toHaveBeenCalledWith(inviteUrl, expect.objectContaining({ method: "DELETE" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Invites" })).toBeNull());
  });

  it("shows Saving in the role cell until the role change settles", async () => {
    const save = Promise.withResolvers<void>();
    const { fetch, user } = renderTeam(teamFixture(), { roleSaves: { acct_sam: save.promise } });
    const row = within(await screen.findByRole("row", { name: /Sam Lee/ }));
    await user.click(row.getByRole("button", { name: "Actions for Sam Lee" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Make admin/ }));
    expect(await row.findByRole("cell", { name: "Saving" })).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(memberUrl, expect.objectContaining({ method: "PATCH", body: JSON.stringify({ role: "admin" }) }));

    save.resolve();
    expect(await row.findByRole("cell", { name: "Admin" })).toBeTruthy();
    expect(row.queryByRole("cell", { name: "Saving" })).toBeNull();
  });

  it("keeps Saving on the later role change when an earlier change settles first", async () => {
    const samSave = Promise.withResolvers<void>();
    const joSave = Promise.withResolvers<void>();
    const { user } = renderTeam(teamFixture(), { roleSaves: { acct_sam: samSave.promise, acct_jo: joSave.promise } });
    const sam = within(await screen.findByRole("row", { name: /Sam Lee/ }));
    const jo = within(screen.getByRole("row", { name: /Jo Park/ }));
    await user.click(sam.getByRole("button", { name: "Actions for Sam Lee" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Make admin/ }));
    expect(sam.getByRole("cell", { name: "Saving" })).toBeTruthy();

    await user.click(jo.getByRole("button", { name: "Actions for Jo Park" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Make member/ }));
    expect(jo.getByRole("cell", { name: "Saving" })).toBeTruthy();

    samSave.resolve();
    expect(await sam.findByRole("cell", { name: "Admin" })).toBeTruthy();
    expect(jo.getByRole("cell", { name: "Saving" })).toBeTruthy();
    joSave.resolve();
    expect(await jo.findByRole("cell", { name: "Member" })).toBeTruthy();
    expect(jo.queryByRole("cell", { name: "Saving" })).toBeNull();
  });

  it("keeps Saving on the first member when another member's role change starts before it settles", async () => {
    const samSave = Promise.withResolvers<void>();
    const joSave = Promise.withResolvers<void>();
    const { user } = renderTeam(teamFixture(), { roleSaves: { acct_sam: samSave.promise, acct_jo: joSave.promise } });
    const sam = within(await screen.findByRole("row", { name: /Sam Lee/ }));
    const jo = within(screen.getByRole("row", { name: /Jo Park/ }));
    await user.click(sam.getByRole("button", { name: "Actions for Sam Lee" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Make admin/ }));
    expect(sam.getByRole("cell", { name: "Saving" })).toBeTruthy();

    await user.click(jo.getByRole("button", { name: "Actions for Jo Park" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Make member/ }));
    expect(jo.getByRole("cell", { name: "Saving" })).toBeTruthy();
    expect(sam.getByRole("cell", { name: "Saving" })).toBeTruthy();

    joSave.resolve();
    expect(await jo.findByRole("cell", { name: "Member" })).toBeTruthy();
    expect(sam.getByRole("cell", { name: "Saving" })).toBeTruthy();
    samSave.resolve();
    expect(await sam.findByRole("cell", { name: "Admin" })).toBeTruthy();
    expect(sam.queryByRole("cell", { name: "Saving" })).toBeNull();
  });

  it("shows Saving in the narrow people row while a role change is in flight", async () => {
    const save = Promise.withResolvers<void>();
    const { user } = renderTeam(teamFixture(), { roleSaves: { acct_sam: save.promise } });
    const row = within(await screen.findByRole("row", { name: /Sam Lee/ }));
    const nameCell = within(row.getByRole("cell", { name: /^Sam Lee/ }));
    await user.click(row.getByRole("button", { name: "Actions for Sam Lee" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Make admin/ }));
    expect(nameCell.getByText("· Saving").classList.contains("sm:hidden")).toBe(true);

    save.resolve();
    expect(await nameCell.findByText("· Admin")).toBeTruthy();
    expect(nameCell.queryByText("· Saving")).toBeNull();
  });

  it("removes a member without API keys only after confirming", async () => {
    const { fetch, user } = renderTeam(teamFixture());
    const dialog = await openRemoval(user);
    expect(fetch.mock.calls.map(([path, init]) => [path, init.method])).toEqual([[TEAM_URL, "GET"], [tokensUrl, "GET"]]);
    expect(dialog.getByText(/Agents and everything else they made stay with the team\./)).toBeTruthy();
    expect(dialog.queryByRole("checkbox")).toBeNull();
    await user.click(dialog.getByRole("button", { name: "Remove" }));
    expect(fetch).toHaveBeenCalledWith(memberUrl, expect.objectContaining({ method: "DELETE" }));
    await waitFor(() => expect(screen.queryByRole("row", { name: /Sam Lee/ })).toBeNull());
  });

  it.each([
    { scenario: "keeps both keys by default", revokeKeys: false, one: false },
    { scenario: "deletes both keys when checked", revokeKeys: true, one: false },
    { scenario: "deletes one key when checked", revokeKeys: true, one: true },
  ])("removes a member and $scenario", async ({ revokeKeys, one }) => {
    const tokens = [
      samKey,
      ...(one ? [] : [{ ...samKey, id: "key_ci", name: "CI" }]),
      { ...samKey, id: "key_legacy", name: "Legacy", createdBy: null },
      { ...samKey, id: "key_maya", name: "Production", createdBy: { accountId: "acct_maya", name: "Maya Okafor" } },
    ];
    const { fetch, user } = renderTeam(teamFixture(), { tokens });
    const dialog = await openRemoval(user);
    const checkbox = await dialog.findByRole("checkbox", { name: new RegExp(`^Also delete the ${one ? "1 API key" : "2 API keys"} Sam made`), checked: false });
    const keepText = one
      ? "The key Build server keeps working for anyone who has a copy, Sam included. To lock Sam out without breaking anything, use Rotate key on API keys to replace it."
      : "The keys Build server and CI keep working for anyone who has a copy, Sam included. To lock Sam out without breaking anything, use Rotate key on API keys to replace them.";
    const deleteText = one
      ? "The key Build server stops working, and so does anything that uses it."
      : "The keys Build server and CI stop working, and so does anything that uses them.";
    const keep = dialog.getByText((_, element) => element?.textContent?.replace(/\s+/g, " ").trim() === keepText);
    const remove = dialog.getByText((_, element) => element?.textContent?.replace(/\s+/g, " ").trim() === deleteText);
    expect(keep.classList.contains("invisible")).toBe(false);
    expect(remove.classList.contains("invisible")).toBe(true);
    expect(within(keep).getByRole("link", { name: "API keys" }).getAttribute("href")).toBe("/console/settings/api-keys");
    if (revokeKeys) {
      await user.click(checkbox);
      expect(keep.classList.contains("invisible")).toBe(true);
      expect(remove.classList.contains("invisible")).toBe(false);
    }
    await user.click(dialog.getByRole("button", { name: revokeKeys ? "Remove and delete keys" : "Remove" }));
    const deletes = fetch.mock.calls.filter(([, init]) => init.method === "DELETE").map(([path]) => path);
    expect(deletes).toEqual([revokeKeys ? `${memberUrl}?revokeKeys=true` : memberUrl]);
    await waitFor(() => expect(screen.queryByRole("row", { name: /Sam Lee/ })).toBeNull());
  });

  it("links to API keys when the remove dialog cannot check who made them", async () => {
    const { fetch, user } = renderTeam(teamFixture(), { failTokens: true });
    const dialog = await openRemoval(user);
    const link = await dialog.findByRole("link", { name: "API keys" });
    expect(link.closest("p")?.textContent).toBe("Couldn't check which API keys Sam made. After removing them, review the keys on API keys.");
    expect(link.getAttribute("href")).toBe("/console/settings/api-keys");
    expect(dialog.queryByRole("checkbox")).toBeNull();
    await user.click(dialog.getByRole("button", { name: "Remove" }));
    expect(fetch.mock.calls.filter(([, init]) => init.method === "DELETE")).toEqual([
      [memberUrl, expect.objectContaining({ method: "DELETE" })],
    ]);
  });

  it("explains what happens when someone leaves their only team", async () => {
    const { user } = renderTeam(teamFixture("member"));
    await user.click(await screen.findByRole("button", { name: "Actions for Sam Lee" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Leave team/ }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Leave Northwind?" }));
    expect(dialog.getByText("You'll lose access to its agents, API keys and credit right away. You keep your camelRun account: you'll be signed out, and the next time you sign in you'll start a team of your own.")).toBeTruthy();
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
  it.each([
    { name: "Northwind", teamCount: 1, line: "Northwind" },
    { name: "Maya Okafor", teamCount: 1, line: undefined },
    { name: "Maya", teamCount: 1, line: undefined },
    { name: "Maya", teamCount: 2, line: "Maya" },
    { name: teamMe().tenantId, teamCount: 1, line: undefined },
    { name: teamMe().tenantId, teamCount: 2, line: "Unnamed team" },
  ])("shows the right account button text for $name with $teamCount team(s)", ({ name, teamCount, line }) => {
    const me = teamMe();
    render(<AccountMenu me={{ ...me, team: { ...me.team!, name }, teamCount }} />);
    const label = line ? `Maya Okafor ${line}` : "Maya Okafor";
    expect(screen.getByRole("button", { name: label })).toBeTruthy();
  });

  it("omits the team list and makes no request for a one-team account", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const user = userEvent.setup();
    render(<AccountMenu me={teamMe()} />);
    await user.click(screen.getByRole("button", { name: /Maya Okafor/ }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getByRole("menuitem", { name: "Settings" })).toBeTruthy();
    expect(menu.getByRole("menuitem", { name: "Invite people" })).toBeTruthy();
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
