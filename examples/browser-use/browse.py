"""Runs inside the camelRun sandbox: one browser-use task on a local headless Chromium.

The agent calls it as `python browse.py "<task>"`. GEMINI_API_KEY in the sandbox is a camelRun placeholder; the
egress gateway swaps in the real key only on requests to generativelanguage.googleapis.com.
"""

import logging
import os
import subprocess
import sys
import time
from pathlib import Path

os.environ.setdefault("ANONYMIZED_TELEMETRY", "false")
# browser-use's step log, with UTC timestamps (browser-use keeps a handler it finds on its logger)
log = logging.StreamHandler()
log.setFormatter(logging.Formatter("%(asctime)s %(message)s", "%H:%M:%S"))
log.formatter.converter = time.gmtime
logging.getLogger("browser_use").addHandler(log)
print(time.strftime("%H:%M:%S", time.gmtime()), "browse.py started", flush=True)

# With vault variables every HTTPS request leaves through camelRun's egress gateway, which re-signs it with the
# platform's CA. curl and Python trust it via the system store; Chromium reads its own NSS database, so add it there.
CA = Path("/usr/local/share/ca-certificates/cloudflare-containers-ca.crt")
if CA.exists():
    os.environ["HOME"] = "/tmp/browser-home"  # keep Chromium's profile and NSS db out of /workspace
    nssdb = Path("/tmp/browser-home/.pki/nssdb")
    if not (nssdb / "cert9.db").exists():
        nssdb.mkdir(parents=True, exist_ok=True)
        subprocess.run(["certutil", "-d", f"sql:{nssdb}", "-N", "--empty-password"], check=True)
        subprocess.run(["certutil", "-d", f"sql:{nssdb}", "-A", "-t", "C,,", "-n", "camelrun-egress", "-i", str(CA)], check=True)

from browser_use import Agent, Browser, ChatGoogle  # noqa: E402

agent = Agent(
    sys.argv[1],
    llm=ChatGoogle("gemini-flash-latest"),
    browser=Browser("chromium", executable_path="/usr/bin/chromium-headless-shell", headless=True),
    extend_system_message="Read every page through the browser; do not call web APIs directly.",
    judge=False,
)
result = agent.run_sync(max_steps=25)
print("RESULT:", result.final_result())
print(f"BROWSER_USE: {result.duration_s:.1f}s, cost_usd={result.cost_usd}, usage={dict(result.usage)}")
