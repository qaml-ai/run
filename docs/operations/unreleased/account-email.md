### Email verification and forgot password

Password accounts can now verify their email address and reset a forgotten password by email.

- Password signup sends a verification email right after the account is created. Signup and sign-in never wait for
  it. Until the address is verified, the console shows a quiet prompt with "send again", and the Account page shows
  the status. Google and GitHub accounts are already verified.
- "Forgot password?" on the sign-in form emails a reset link (30 minutes). The answer is the same whether or not an
  account exists; an account that signs in with Google or GitHub gets a note saying so. A reset signs the person in
  and signs out their other browsers. API keys, agent tokens and connected MCP clients keep working.
- A verified password account can now also sign in with Google or GitHub at the same address: the sign-in lands in
  the existing account.
- With Teams on, a password signup through an invite joins the team from its verification link, in the browser that
  signed up. Opened elsewhere, the link asks for the account's password first, or "Forgot password?" resets it and
  joins. A full team, the 50-team limit, or a brief service update leaves the email verified and says what to do.
  A reset signs the person out of every team's other browsers, and a hosted MCP connection can't be approved from a
  browser that was signed out.
- Limits: one email a minute, 5 an hour and 10 a day per address, 20 requests an hour per IP, and 1,000 account
  emails a day across the deployment. Addresses and tokens are never logged.

Addresses V2-L5. Design: `docs/design/account-email.md`. Details: `v2/docs/SIGNUP_ABUSE.md`.

No config changes: account email uses the existing `EMAIL` binding and is off without it.
