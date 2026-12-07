import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeHtml, linkLifetime, oneLine } from "../worker/src/email/templates/layout.ts";
import { renderPasswordResetOAuthEmail } from "../worker/src/email/templates/password-reset-oauth.ts";
import { renderPasswordResetEmail } from "../worker/src/email/templates/password-reset.ts";
import { renderVerifyEmail, shortName } from "../worker/src/email/templates/verify-email.ts";

const now = Date.UTC(2026, 11, 7, 12, 0, 0);
const verifyUrl = "https://run.camelai.com/console/verify-email/tok_Verify-123";
const resetUrl = "https://run.camelai.com/console/reset-password/tok_Reset-456";
const signInUrl = "https://run.camelai.com/console/";
const email = "maya@example.com";

const verify = () => renderVerifyEmail({ url: verifyUrl, email, expiresAt: now + 24 * 3_600_000, now });
const reset = () => renderPasswordResetEmail({ url: resetUrl, email, expiresAt: now + 30 * 60_000, now });
const oauth = (providers: ("google" | "github")[] = ["google"]) => renderPasswordResetOAuthEmail({ email, providers, signInUrl });

test("every account email has a subject, HTML and text, with its link in both", () => {
  for (const [mail, url] of [[verify(), verifyUrl], [reset(), resetUrl], [oauth(), signInUrl]] as const) {
    assert.ok(mail.subject.length > 0);
    assert.match(mail.html, /^<!DOCTYPE html>/);
    assert.ok(mail.html.includes(`href="${url}"`), "the button and the plain link carry the URL");
    assert.ok(mail.text.includes(`\n${url}\n`), "the text version has the link on its own line");
    assert.ok(mail.html.includes(email) && mail.text.includes(email), "both name the address");
    assert.ok(!/\n\n\n/.test(mail.text), "never two blank lines in a row");
    // No tracking: no images, no pixels, no query strings added to the link.
    assert.ok(!/<img\b/i.test(mail.html));
    assert.ok(!/utm_|[?&]ref=/.test(mail.html));
  }
});

test("the verification email says how long its link works", () => {
  const mail = verify();
  assert.equal(mail.subject, "Verify your email for camelRun");
  assert.match(mail.text, /^Verify your email\n/);
  assert.match(mail.text, /Verify email:\nhttps:/);
  assert.match(mail.text, /The link works for 24 hours\./);
  assert.match(mail.html, /The link works for 24 hours\./);
});

test("the reset email says it works once for 30 minutes and what a new password does", () => {
  const mail = reset();
  assert.equal(mail.subject, "Reset your camelRun password");
  assert.match(mail.text, /Choose a new password:\nhttps:/);
  assert.match(mail.text, /The link works once, for the next 30 minutes\./);
  assert.match(mail.text, /signs you out of camelRun in other browsers\. Your API keys and agents keep working\./);
  assert.match(mail.text, /If you didn't ask for this, you can ignore this email\. Your password stays the same\./);
});

test("the Google or GitHub email names the provider and has nothing to reset", () => {
  const google = oauth(["google"]);
  assert.equal(google.subject, "You sign in to camelRun with Google");
  assert.match(google.text, /This account has no password, so there's nothing to reset\./);
  assert.match(google.text, /choose Continue with Google\./);
  assert.match(google.text, /Go to sign-in:\nhttps:\/\/run\.camelai\.com\/console\//);

  const both = oauth(["github", "google", "github"]);
  assert.equal(both.subject, "You sign in to camelRun with GitHub or Google");
  assert.match(both.text, /choose Continue with GitHub or Continue with Google\./);

  // Only a bug sends none; the email still reads true.
  assert.equal(oauth([]).subject, "You sign in to camelRun with Google or GitHub");
});

test("user text is escaped and kept to one line", () => {
  const hostile = `"><script>alert(1)</script>@example.com`;
  for (const mail of [
    renderVerifyEmail({ url: verifyUrl, email: hostile, expiresAt: now + 3_600_000, now }),
    renderPasswordResetEmail({ url: resetUrl, email: hostile, expiresAt: now + 1_800_000, now }),
    renderPasswordResetOAuthEmail({ email: hostile, providers: ["github"], signInUrl }),
  ]) {
    assert.ok(!mail.html.includes("<script>"), "no markup from the address");
    assert.ok(mail.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(mail.text.includes(hostile), "the text version keeps the address as typed");
  }
  const split = renderVerifyEmail({ url: verifyUrl, email: "maya@example.com\r\nBcc: x@evil.example", expiresAt: now + 3_600_000, now });
  assert.ok(!/maya@example\.com\r?\n/.test(split.text), "an address never breaks a line");
  assert.equal(oneLine("a b\u0000  c", 100), "a b c");
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  // A URL's own characters are escaped in attributes too.
  const quoted = renderPasswordResetEmail({ url: `${resetUrl}?a=1&b="2"`, email, expiresAt: now + 1_800_000, now });
  assert.ok(quoted.html.includes("?a=1&amp;b=%222%22"));
});

test("links must be absolute http(s) without credentials; an address and expiry are required", () => {
  const base = { email, expiresAt: now + 1_800_000, now };
  assert.throws(() => renderPasswordResetEmail({ ...base, url: "/console/reset-password/x" }), /absolute URL/);
  assert.throws(() => renderPasswordResetEmail({ ...base, url: "javascript:alert(1)" }), /http\(s\) URL/);
  assert.throws(() => renderPasswordResetEmail({ ...base, url: "https://user:pw@run.camelai.com/x" }), /without credentials/);
  assert.throws(() => renderVerifyEmail({ ...base, url: verifyUrl, email: "  " }), /email/);
  assert.throws(() => renderVerifyEmail({ ...base, url: verifyUrl, expiresAt: "not a date" }), /expiry/);
  assert.throws(() => renderPasswordResetOAuthEmail({ email, providers: ["google"], signInUrl: "ftp://run.camelai.com/" }), /http\(s\) URL/);
});

test("a link's lifetime reads the way people say it", () => {
  assert.equal(linkLifetime(now + 30 * 60_000, "x", now), "30 minutes");
  assert.equal(linkLifetime(now + 30 * 60_000 - 4_000, "x", now), "30 minutes");
  assert.equal(linkLifetime(now + 60_000, "x", now), "1 minute");
  assert.equal(linkLifetime(now - 60_000, "x", now), "1 minute");
  assert.equal(linkLifetime(now + 24 * 3_600_000, "x", now), "24 hours");
  assert.equal(linkLifetime(new Date(now + 7 * 86_400_000).toISOString(), "x", now), "7 days");
});

test("an address that fits stays whole; a longer one may wrap", () => {
  assert.match(verify().html, /white-space:nowrap;">maya@example\.com<\/strong>/);
  const long = renderVerifyEmail({ url: verifyUrl, email: "maya.okafor.platform-team@northwind-labs.example.com", expiresAt: now + 3_600_000, now });
  assert.match(long.html, /word-break:break-word;">maya\.okafor\.platform-team@/);
});

test("the button's fallback link sits on its own line, after what the link does", () => {
  const html = reset().html;
  const note = html.indexOf("The link works once");
  const fallback = html.indexOf("If the button doesn't work");
  assert.ok(note > 0 && fallback > note);
  assert.ok(html.slice(note, fallback).includes("</p>"), "the fallback starts its own paragraph");
});

test("the footer names the host the link goes to (self-hosted consoles name their own)", () => {
  const mail = renderVerifyEmail({ url: "https://agents.example.org/console/verify-email/t", email, expiresAt: now + 3_600_000, now });
  assert.match(mail.html, /href="https:\/\/agents\.example\.org"[^>]*>agents\.example\.org<\/a>/);
  assert.match(mail.text, /runs AI agents\. https:\/\/agents\.example\.org$/);
});

test("an invite signup's verification email names the team and what verifying does", () => {
  const mail = renderVerifyEmail({ url: verifyUrl, email, expiresAt: now + 24 * 3_600_000, now, teamName: "Northwind Labs", inviterName: "Ana Ruiz" });
  assert.equal(mail.subject, "Verify your email to join Northwind Labs on camelRun");
  assert.match(mail.text, /^Verify your email to join Northwind Labs\n/);
  assert.match(mail.text, /Ana Ruiz invited you to join the team\. Confirm that maya@example\.com is your email address, and you're in\./);
  assert.match(mail.text, /Verify and join:\nhttps:/);
  assert.match(mail.text, /The link works for 24 hours\./);
  assert.match(mail.text, /If you didn't sign up for camelRun, ignore this email and don't click the link\./);
  assert.ok(mail.html.includes(`href="${verifyUrl}"`));
  assert.match(mail.html, /One step left: confirm your email to join Northwind Labs on camelRun\./, "the preheader says it too");
  assert.equal(mail.text.split("Northwind Labs").length - 1, 1, "the body doesn't repeat the team");

  // Without the inviter's name, it still says it's an invite.
  const anonymous = renderVerifyEmail({ url: verifyUrl, email, expiresAt: now + 3_600_000, now, teamName: "Northwind Labs", inviterName: null });
  assert.match(anonymous.text, /\n\nYou were invited to join the team\. Confirm that maya@example\.com is your email address, and you're in\./);
  // Without a team, the plain email.
  const plain = renderVerifyEmail({ url: verifyUrl, email, expiresAt: now + 3_600_000, now, teamName: null, inviterName: "Ana Ruiz" });
  assert.equal(plain.subject, "Verify your email for camelRun");
  assert.ok(!plain.text.includes("Ana Ruiz"));
  // Only a bug sends an empty name; the email still reads true.
  assert.equal(renderVerifyEmail({ url: verifyUrl, email, expiresAt: now + 3_600_000, now, teamName: "  " }).subject, "Verify your email to join your team on camelRun");
});

test("team and inviter names are escaped, kept to one line and cut at a word", () => {
  const hostile = renderVerifyEmail({
    url: verifyUrl, email, expiresAt: now + 3_600_000, now,
    teamName: `<img src=x onerror=alert(1)>\r\nBcc: x@evil.example`,
    inviterName: `"><script>alert(2)</script>`,
  });
  assert.ok(!/<img\b|<script>/i.test(hostile.html), "no markup from names");
  assert.ok(hostile.html.includes("&lt;img src=x onerror=alert(1)&gt; Bcc: x@evil.example"));
  assert.ok(hostile.html.includes("&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt; invited you"));
  assert.ok(!/[\r\n]/.test(hostile.subject), "a name never breaks the subject line");

  const long = renderVerifyEmail({
    url: verifyUrl, email, expiresAt: now + 3_600_000, now,
    teamName: "Northwind Labs Platform Engineering and Developer Experience Group",
  });
  assert.equal(long.subject, "Verify your email to join Northwind Labs Platform Engineering and Developer… on camelRun");
  assert.equal(shortName("x".repeat(70), 60), `${"x".repeat(59)}…`, "one long word is cut where it is");
  assert.equal(shortName("Northwind Labs, Platform Group", 20), "Northwind Labs…", "no stray comma before the cut");
  assert.equal(shortName("Northwind Labs", 60), "Northwind Labs");
});
