### Gmail forwarding to an email channel can be confirmed

Gmail starts forwarding to an address only after the owner enters a code that Gmail mails there. An email channel
dropped that mail: as automatic mail, or at the access check, since Google is nobody's paired owner. On a channel open
to anyone it became a billed agent turn on Google's mail, with the code visible only in the transcript (#1420).

Now the email adapter recognises Gmail's forwarding confirmation before either rule, when it is from
`forwarding-noreply@google.com` and Cloudflare's `Authentication-Results` says DMARC passed for `google.com`. It starts
no run and sends no reply. The channel's event log gets an `adapter` / `forwarding_confirmation` row whose `detail` is
`{ provider: "gmail", address, code }`, and the console's Activity shows "Gmail asks to confirm forwarding from
x@gmail.com" with the code. Only the numeric code and the address are kept, never a link from the mail, so a forged
confirmation can't put a link in the console; a look-alike that isn't verified for `google.com` takes the normal path.

The change is in the email adapter, which runs inside each channel's ChannelDO, so a channel picks it up when its
object next updates, within 24 hours of the deploy. No storage, RPC or API shape changes. An older console shows
nothing for the new row.

Not covered: Cloudflare Email Routing's "Send to an email" verification, which is a link rather than a code.
