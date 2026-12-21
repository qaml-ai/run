### Email verification and forgot password

Password accounts can now verify their email address and reset a forgotten password by email.

- Password signup sends a verification email right after the account is created. Signup and sign-in never wait for
  it. Until the address is verified, the console shows a quiet prompt with **Send link**
  (**Resend link** after a send), and **Settings → Account** shows
  the status. Google and GitHub accounts are already verified.
- The link verifies only in the browser that signed up, in a browser signed in to that account, or after the
  account's password. Anywhere else it asks for the password, with "Forgot password?". So if someone signs up with
  another person's address, the owner's click verifies nothing, the owner's Google or GitHub sign-in gets an account
  of its own, and a reset gives the owner the account and signs the other person out.
- "Forgot password?" on the sign-in form emails a reset link (30 minutes). The answer is the same whether or not an
  account exists; an account that signs in with Google or GitHub gets a note saying so. A reset signs the person in
  and signs out their other browsers. API keys, agent tokens and connected MCP clients keep working.
- A verified password account can now also sign in with Google or GitHub at the same address: the sign-in lands in
  the existing account.
- With Teams on, a password signup through an invite joins the team from its verification link, under the same
  rule: right away in the browser that signed up (or that signed in with the right password), and after the
  password anywhere else, or "Forgot password?" resets it and joins. A full team, the 50-team limit, or a brief
  service update leaves the email verified and says what to do. A reset signs the person out of every team's other
  browsers, and neither a hosted MCP connection nor a v1 account link can be approved from a browser that was signed
  out.
- Limits: one email a minute, 5 an hour and 10 a day per address, 20 requests an hour per IP, and 1,000 account
  emails a day across the deployment. Addresses and tokens are never logged.

Addresses V2-L5. Design: `docs/design/account-email.md`. Details: `v2/docs/SIGNUP_ABUSE.md`.

No config changes: account email uses the existing `EMAIL` binding and is off without it.
