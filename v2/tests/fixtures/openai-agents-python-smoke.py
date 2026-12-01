"""The Python `openai` SDK against camelRun's /openai/v1 (run by openai-agents-compat.test.ts when OPENAI_PYTHON is set).

Creates an agent with a function tool, a session, and streams a turn whose function call the SDK's tool handler answers.
Prints one JSON line with what it saw.
"""

import json
import os
import sys

from openai import OpenAI

client = OpenAI(base_url=os.environ["CAMELRUN_BASE"] + "/openai/v1", api_key=os.environ["CAMELRUN_KEY"], max_retries=0)
agents = client.beta.agents

agent = agents.create(
    model="mock/default",
    name="py-helper",
    tools=[{"type": "function", "name": "add", "description": "Add two numbers",
            "parameters": {"type": "object", "properties": {"a": {"type": "number"}, "b": {"type": "number"}}}}],
)
session = agents.sessions.create(agent_id=agent.id, environment={"type": "none"})
calls = []


def add(args):
    calls.append(args)
    return {"sum": args["a"] + args["b"]}


with agents.sessions.stream(session.id, input='Add these [CALL:add {"a":2,"b":3}]', tool_handlers={"add": add}) as stream:
    result = stream.get_final_result()
items = [item.type for item in agents.sessions.items.list(session.id, order="asc")]
json.dump({"agent": agent.id, "session": session.id, "calls": calls, "text": result.output_text, "items": items}, sys.stdout)
print()
