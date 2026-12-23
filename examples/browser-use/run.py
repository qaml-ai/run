"""A camelRun agent that browses with open-source browser-use, through camelRun's Claude Managed Agents API.

    pip install anthropic==2.17.0
    CAMELRUN_API_KEY=cr_live_... GEMINI_API_KEY=... python run.py ["<task>"]

camelRun builds an environment with Debian's headless Chromium and browser-use, uploads browse.py into the session,
holds the Gemini key in a vault (the sandbox only ever sees a placeholder), and streams the session to stdout.
"""

import os
import sys
import time
from pathlib import Path

import anthropic

TASK = sys.argv[1] if len(sys.argv) > 1 else (
    "Use the browser to open https://github.com/browser-use/browser-use/releases/latest and tell me the release tag, "
    "its publish date, and a one-line summary of what changed."
)
SYSTEM = (
    "You have a real web browser through browser-use. To browse, run in bash (timeout 600 seconds): "
    'python /workspace/mnt/session/uploads/browse.py "<task for the browser agent>". '
    "Give it one self-contained task, then answer from the line that starts with RESULT:."
)

client = anthropic.Anthropic(base_url="https://run.camelai.com/anthropic", api_key=os.environ["CAMELRUN_API_KEY"])

# Built once and snapshotted; later sessions with the same packages boot from the snapshot.
env = client.beta.environments.create(
    name="browser-use",
    config={
        "type": "cloud",
        "packages": {"apt": ["chromium-headless-shell", "libnss3-tools"], "pip": ["browser-use==1.0.9"]},
    },
)
# browser-use's own model key: the sandbox gets a camelrun_ph_… placeholder, swapped for the key only on HTTPS
# requests to Google's API.
vault = client.beta.vaults.create(display_name="browser-use")
client.beta.vaults.credentials.create(
    vault.id,
    auth={
        "type": "environment_variable",
        "secret_name": "GEMINI_API_KEY",
        "secret_value": os.environ["GEMINI_API_KEY"],
        "networking": {"type": "limited", "allowed_hosts": ["generativelanguage.googleapis.com"]},
        "injection_location": {"header": True},
    },
)
script = client.beta.files.upload(file=("browse.py", (Path(__file__).parent / "browse.py").read_bytes(), "text/x-python"))
agent = client.beta.agents.create(
    name="browser-use", model="claude-sonnet-5-5", system=SYSTEM, tools=[{"type": "agent_toolset_20260401"}]
)

try:
    t0, started = time.monotonic(), time.strftime("%H:%M:%S", time.gmtime())
    session = client.beta.sessions.create(
        agent=agent.id,
        environment_id=env.id,
        vault_ids=[vault.id],
        resources=[{"type": "file", "file_id": script.id, "mount_path": "browse.py"}],
    )
    print(started, f"session {session.id} (camelRun agent {getattr(session, 'camelrun_agent_key', '?')})")

    stream = client.beta.sessions.events.stream(session.id)
    client.beta.sessions.events.send(
        session.id, events=[{"type": "user.message", "content": [{"type": "text", "text": TASK}]}]
    )
    for ev in stream:
        t = f"[{time.monotonic() - t0:6.1f}s]"
        if ev.type == "agent.tool_use":
            print(t, "tool_use", ev.name, str(ev.input)[:300])
        elif ev.type == "agent.tool_result":
            text = "".join(getattr(b, "text", "") for b in (ev.content or []))
            print(t, "tool_result", ("error " if ev.is_error else "") + text[-3000:])
        elif ev.type == "agent.message":
            print(t, "agent:", "".join(getattr(b, "text", "") for b in ev.content))
        elif ev.type in ("session.error", "session.status_idle", "session.status_terminated"):
            print(t, ev.type, getattr(ev, "error", "") or getattr(ev, "stop_reason", ""))
            if ev.type != "session.error":
                break
    stream.close()
finally:
    client.beta.vaults.delete(vault.id)  # the key does not outlive the run
