"""Consumer of the installed camelai-run wheel: upsert -> run -> stream -> history against the v2 API stub.

CAMELRUN_API_KEY and CAMELRUN_URL come from the environment (scripts/sdk-smoke.sh starts the stub).
"""
import asyncio
import os
import time

import camelai_run
from camelai_run import v3
from camelai_run import AsyncCamelRun, CamelRun, WebhookVerificationError, compute_signature, verify_webhook

BASE = os.environ["CAMELRUN_URL"]
assert camelai_run.__file__ and "site-packages" in camelai_run.__file__, camelai_run.__file__
assert camelai_run.__version__.startswith("2."), camelai_run.__version__

with v3.CamelRun(base_url=BASE) as v3_client:
    assert v3_client.get_session("smoke")["id"] == "agt_smoke"

with CamelRun(base_url=BASE) as client:
    agent = client.agents.upsert("smoke-py", instructions="Be brief.")
    assert agent.key == "smoke-py"
    run = agent.run("hello")
    assert run["status"] == "completed" and run["text"] == "echo: hello", run
    stream = agent.stream("stream")
    types = [event["type"] for event in stream]
    assert types[-1] == "run_completed", types
    assert stream.text == "echo: stream", stream.text
    assert stream.result["status"] == "completed"
    roles = [m["role"] for m in agent.history()]
    assert roles == ["user", "assistant", "user", "assistant"], roles
    assert client.decisions.decide("refund?", ["billing", "technical"])["choice"] == "billing"
    assert client.runs.create("once")["text"] == "echo: once"
    assert all(m["available"] for m in client.models.list())
    agent.delete()


async def main() -> None:
    async with v3.AsyncCamelRun(base_url=BASE) as v3_client:
        assert (await v3_client.get_session("smoke"))["status"] == "idle"
    async with AsyncCamelRun(base_url=BASE) as client:
        agent = await client.agents.upsert("smoke-py-async")
        run = await agent.run("async")
        assert run["text"] == "echo: async", run
        stream = agent.stream("async stream")
        async for _ in stream:
            pass
        assert (await stream.final_run())["status"] == "completed"
        assert len(await agent.history()) == 4
        await agent.delete()


asyncio.run(main())

body = '{"id":"evt_1","type":"run_completed","tenantId":"tnt_1","createdAt":1,"data":{}}'
now = int(time.time())
event = verify_webhook(body, f"t={now},v1={compute_signature(body, 'whsec_x', now)}", "whsec_x")
assert event["type"] == "run_completed"
try:
    verify_webhook(body, f"t={now},v1={compute_signature(body, 'whsec_other', now)}", "whsec_x")
except WebhookVerificationError:
    pass
else:
    raise AssertionError("a wrong secret verified")
print("python ok")
