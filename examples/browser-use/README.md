# Browser Use on camelRun

A camelRun agent that browses the web with [browser-use](https://github.com/browser-use/browser-use), the
open-source Python browser agent, on a headless Chromium inside the agent's own sandbox. No Browser Use Cloud key is
needed.

It uses camelRun's Claude Managed Agents API with the official `anthropic` Python SDK:

- an **environment** with Debian's `chromium-headless-shell` and `libnss3-tools` (apt) and `browser-use==1.0.9`
  (pip), built once and snapshotted;
- a **vault** `environment_variable` credential for browser-use's own model key (`GEMINI_API_KEY`). The sandbox sees
  only a `camelrun_ph_…` placeholder, and camelRun's egress gateway puts the real key in its place only on HTTPS
  requests to `generativelanguage.googleapis.com`;
- `browse.py`, uploaded as a session file, runs one browser-use task (Gemini `gemini-flash-latest`) and prints
  `RESULT: …`;
- a Claude agent (`claude-sonnet-5-5`, billed by camelRun) that decides what to browse, runs `browse.py` with its
  bash tool and answers from the result.

## Run it

```sh
pip install anthropic==2.17.0
export CAMELRUN_API_KEY=cr_live_...   # a camelRun key with agent:admin and agent:run
export GEMINI_API_KEY=...             # for browser-use's model; stored in a camelRun vault, deleted at the end
python run.py                         # or: python run.py "Use the browser to ..."
```

The default task opens the latest browser-use release on GitHub and reports its tag, date and changes. Output, from a
run on 2026-12-07 against production:

```text
13:46:43 session sesn_01VV6w4MyB1V91G03NFGZV9C (camelRun agent cma_sesn_01VV6w4MyB1V91G03NFGZV9C)
[   3.7s] tool_use bash {'command': 'python /workspace/mnt/session/uploads/browse.py "Open https://github.com/browser-use/browser-use/releases/latest and report the release tag, its publish date, and …
[ 106.4s] tool_result 13:47:06 browse.py started
BROWSER_USE: 70.4s, cost_usd=0.031979925, usage={'input': 43956, 'output': 2847, 'cache_read': 17279, 'cache_write': 0, 'requests': 9}
13:47:27 step 1: goto_url("https://github.com/browser-use/browser-use/releases/latest")
13:47:31 step 2: page_content = js("""
…
13:48:28 completed in 9 steps, 70s

[ 108.0s] agent: The latest release of browser-use is:

- **Tag:** 1.0.11
- **Published:** December 2, 2026
- **What changed:** It updates browser-harness to 0.1.14, which adds captcha handling in the CLI and MCP. …
```

(Lines trimmed: `…`. The release details match GitHub's API for that release.)

## What to expect

Measured on production camelRun on 2026-12-07, four runs of the GitHub task:

- **Time:** 76 to 162 s from session create to the final answer (median 98 s). browser-use itself took 61 to 135 s.
  The first browser action came 19 to 44 s after session create.
- **First build:** the environment's first build adds about 95 s to the first session (once per account and package
  set). Later sessions boot from its snapshot.
- **Cost per run:** about $0.01 on camelRun (the Claude agent and the VM), plus $0.02 to $0.04 of Gemini on your own
  key (browser-use's estimate).

## Limits

- **Sites that block cloud traffic.** The sandbox's HTTPS leaves through Cloudflare's network. On 2026-12-07
  `news.ycombinator.com` answered every request (browser and curl) with HTTP 419 "Sorry". Sites with bot walls or
  CAPTCHAs fail the same way. No stealth or CAPTCHA solving is included; the agent reports the block.
- **Chromium and the egress CA.** With a vault credential, every HTTPS request goes through camelRun's egress gateway,
  which re-signs it with the platform's CA. curl and Python trust it through the system store, but Chromium reads its
  own NSS database, so `browse.py` adds the CA there with `certutil`. That is why `libnss3-tools` is in the packages.
- **One process per task.** Each `browse.py` call starts a fresh browser. Cookies and logins do not carry over.
- **Headless only.** There is no live view. For a browser a person can watch or take over, use camelRun's `browser`
  builtin ([docs/guides/browser.md](../../docs/guides/browser.md)) instead.
- **Version pin.** browser-use asks to be pinned exactly. On 2026-12-07 PyPI's newest release was 1.0.9; GitHub's
  1.0.11 tag was not on PyPI.
- **Leftovers.** Each run creates an environment, an agent, a file and a session in your account (the vault is deleted
  at the end). Reuse `env.id` and `agent.id` in your own code.
