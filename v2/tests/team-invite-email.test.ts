import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderTeamInviteEmail, type TeamInviteEmailInput } from "../worker/src/email/templates/team-invite.ts";

const input: TeamInviteEmailInput = {
  inviterName: "Maya Okafor",
  inviterEmail: "maya@example.com",
  teamName: "Northwind",
  role: "member",
  url: "https://run.camelai.com/console/invite/token_123",
  expiresAt: "2026-12-14T00:15:00Z",
};

describe("team invite email", () => {
  it("names the inviter and team in the subject", () => {
    const { subject } = renderTeamInviteEmail(input);
    assert.equal(subject, "Maya Okafor invited you to Northwind on camelRun");
  });

  it("uses the inviter's name and a generic button for a founder-named team", () => {
    const { subject, html, text } = renderTeamInviteEmail({ ...input, teamName: "Maya" });
    assert.equal(subject, "Maya Okafor invited you to their team on camelRun");
    assert.match(html, />Join Maya Okafor&#39;s team on camelRun<\/h1>/);
    assert.match(html, /invited you to join their team as a member/);
    assert.match(html, />Join the team<\/a>/);
    assert.match(text, /invited you to join their team on camelRun as a member/);
    assert.match(text, /^Join the team:$/m);
  });

  it("HTML-escapes the team and inviter names", () => {
    const { html } = renderTeamInviteEmail({
      ...input,
      teamName: "<script>Team & Co</script>",
      inviterName: `<script>"Maya's"</script>`,
    });
    assert.match(html, />Join &lt;script&gt;Team &amp; Co&lt;\/script&gt; on camelRun<\/h1>/);
    assert.match(html, /&lt;script&gt;&quot;Maya&#39;s&quot;&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<\/?script\b/i);
  });

  it("breaks up names that mail clients might autolink", () => {
    const { html } = renderTeamInviteEmail({
      ...input,
      teamName: "pay.example.com",
      inviterName: "person@example.org",
    });
    assert.match(html, /pay\.&#8203;example\.&#8203;com on camelRun<\/h1>/);
    assert.match(html, /person@&#8203;example\.&#8203;org <span/);
    assert.match(html, /\(maya@example\.com\)/);
  });

  it("caps long team names and uses the shorter button label", () => {
    const { subject, html, text } = renderTeamInviteEmail({ ...input, teamName: "N".repeat(80) });
    const capped = `${"N".repeat(59)}…`;
    assert.equal(subject, `Maya Okafor invited you to ${capped} on camelRun`);
    assert.ok(html.includes(`>Join ${capped} on camelRun</h1>`));
    assert.match(html, />Join the team<\/a>/);
    assert.match(text, /^Join the team:$/m);
  });

  it("describes the admin role in both versions", () => {
    const { html, text } = renderTeamInviteEmail({ ...input, role: "admin" });
    const role = /as an admin, so you can also invite people and manage billing/;
    assert.match(html, role);
    assert.match(text, role);
  });

  it("explains the cost, link expiry and what camelRun does in both versions", () => {
    const { html, text } = renderTeamInviteEmail(input);
    for (const version of [html, text]) {
      assert.match(version, /You'll use the team's AI agents and API keys, and its credit pays for what you run\. Joining is free\./);
      assert.match(version, /camelRun, by camelAI, runs AI agents for teams\./);
    }
    assert.match(html, /Opening the link doesn&#39;t join you; you&#39;ll confirm first\. It expires on December 14, 2026\./);
    assert.match(text, /^Opening the link doesn't join you; you'll confirm first\. It expires on December 14, 2026\.$/m);
    assert.ok(text.split("\n").includes(input.url));
    assert.ok(html.includes('<a class="cr-muted" href="' + input.url + '"'));
  });

  it("includes a preheader that summarizes what joining gives you and when the link expires", () => {
    const { html } = renderTeamInviteEmail(input);
    assert.match(html, />Use the team&#39;s AI agents and API keys, paid from its credit\. Joining is free\. The link expires on December 14, 2026\./);
  });

  it("makes the join button full width on phones", () => {
    const { html } = renderTeamInviteEmail(input);
    assert.match(html, /<table [^>]*class="cr-button-row"[^>]*>[\s\S]*?<td class="cr-button"[^>]*>\s*<a [^>]*>Join Northwind<\/a>/);
    const mobileCss = html.match(/@media \(max-width: 600px\)\s*\{([^@]*)/)?.[1];
    assert.ok(mobileCss);
    assert.match(mobileCss, /\.cr-button-row\s*\{\s*width: 100% !important;\s*\}/);
    assert.match(mobileCss, /\.cr-button a\s*\{\s*display: block !important;\s*\}/);
  });

  it("rejects non-HTTP and non-absolute URLs", () => {
    for (const url of ["ftp://example.com/invite", "mailto:maya@example.com"]) {
      assert.throws(() => renderTeamInviteEmail({ ...input, url }), /needs an http\(s\) invite URL/);
    }
    assert.throws(() => renderTeamInviteEmail({ ...input, url: "/console/invite/token_123" }), /needs an absolute invite URL/);
  });

  it("rejects an invalid expiry", () => {
    assert.throws(() => renderTeamInviteEmail({ ...input, expiresAt: "not a date" }), /needs a valid expiry/);
  });

  it("only offers to reply when an inviter email is present", () => {
    const withEmail = renderTeamInviteEmail(input);
    const withoutEmail = renderTeamInviteEmail({ ...input, inviterEmail: undefined });
    const reply = /Reply to this email to reach Maya Okafor\./;
    for (const format of ["html", "text"] as const) {
      assert.match(withEmail[format], reply);
      assert.doesNotMatch(withoutEmail[format], reply);
    }
    assert.match(withEmail.text, /reach Maya Okafor\.\nIf you weren't expecting this invite/);
  });
});
