### On a shared channel, only the owner and approvers approve

A channel open beyond its owner (`access.mode` `allowlist`, `workspace` or `anyone`, or `owner` with `allow` or
`approvers`) let the person whose message started a turn approve that turn's own approval-gated tool calls. A customer
writing to a support inbox with a refund tool marked `requiresApproval` could tap Approve on their own refund. Now:

- On such a channel an approval is answered only by the owner or an `access.approvers` entry: in the console, with
  `POST /v2/agents/:idOrKey/inputs/:inputId`, or on Slack and Telegram with a tap or a `yes` / `no` reply in the
  thread.
- The person who started the turn gets a plain note ("Waiting for approval from the team…") instead of Approve/Deny.
  Their taps are refused ("Only the owner or an approver can approve this.") and their `yes` is not an answer; the
  event log records `denied` with `not_owner_or_approver`. A new message from them waits behind the approval instead
  of cancelling it.
- `ask_human` questions still go to the person who asked, as before: that is how the agent asks a customer something.
- On email, a sender that failed DMARC (or SPF and DKIM) is never taken for the owner or an approver, so a forged From
  can't approve either.
- The owner and approvers can now answer someone else's turn at all. Before, the agent refused any answer to a channel
  turn but the asker's (`403 input_actor_mismatch`): on the channel ("That request could not be answered") and in the
  console. Now the channel answers for the turn after its own check, recording who answered (an approval's `by.id` is
  the owner's or approver's channel id), and a tenant credential that names no `actor` (the console) answers a channel
  turn's input as `account`. Runs that are not channel turns keep the old rule.
- Owner-only channels are unchanged.

ChannelDO adds two columns to its `turns` table (`asker_handle`, `asker_verified`), with guarded `ALTER TABLE`. A turn
started before the deploy decides from its asker's id alone. While the deferred rollout runs, a ChannelDO on the new
code talking to an AgentDO on the old one gets `input_actor_mismatch` for an owner's or approver's answer, as before;
the asker is refused by the channel either way.
