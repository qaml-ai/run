from __future__ import annotations

import hashlib
import hmac
import json

import pytest

from camelai_run import CamelRun, WebhookVerificationError, compute_signature, verify_webhook
from camelai_run._sse import SSEDecoder, event_from_message, iter_sse, normalize_event

SECRET = "whsec_test_secret"
NOW = 1_760_000_000
ENVELOPE = {
    "id": "evt_1a2b3c4d",
    "type": "run_completed",
    "tenantId": "ten_1",
    "createdAt": NOW * 1000,
    "data": {"runId": "run_1", "agentId": "agt_1", "status": "completed"},
}
BODY = json.dumps(ENVELOPE, separators=(",", ":")).encode("utf-8")


def sign(body: bytes, ts: int = NOW, secret: str = SECRET) -> str:
    mac = hmac.new(secret.encode("utf-8"), f"{ts}.".encode() + body, hashlib.sha256).hexdigest()
    return f"t={ts},v1={mac}"


def test_valid_signature_returns_envelope() -> None:
    event = verify_webhook(BODY, sign(BODY), SECRET, now=NOW + 10)
    assert event == ENVELOPE
    assert verify_webhook(BODY.decode(), sign(BODY), SECRET, now=NOW)["type"] == "run_completed"


def test_compute_signature_matches_worker_format() -> None:
    assert f"t={NOW},v1={compute_signature(BODY, SECRET, NOW)}" == sign(BODY)


def test_header_with_spaces_and_extra_signatures() -> None:
    header = f"t={NOW}, v1={'0' * 64}, v1={sign(BODY).split('v1=')[1]}"
    assert verify_webhook(BODY, header, SECRET, now=NOW)["id"] == "evt_1a2b3c4d"


def test_client_verify_alias() -> None:
    with CamelRun(api_key="cr_live_x") as client:
        assert client.webhooks.verify(BODY, sign(BODY), SECRET, now=NOW)["tenantId"] == "ten_1"


@pytest.mark.parametrize(
    "body,header",
    [
        (BODY, sign(BODY, secret="wrong")),
        (BODY + b" ", sign(BODY)),
        (BODY, sign(BODY).replace(f"t={NOW}", f"t={NOW + 1}")),
        (BODY, sign(BODY)[:-2] + "zz"),
        (BODY, sign(BODY)[:-2] + "éé"),
    ],
)
def test_bad_signature(body: bytes, header: str) -> None:
    with pytest.raises(WebhookVerificationError, match="does not match"):
        verify_webhook(body, header, SECRET, now=NOW)


def test_stale_and_future_timestamps() -> None:
    with pytest.raises(WebhookVerificationError, match="tolerance"):
        verify_webhook(BODY, sign(BODY), SECRET, now=NOW + 301)
    with pytest.raises(WebhookVerificationError, match="tolerance"):
        verify_webhook(BODY, sign(BODY), SECRET, now=NOW - 301)
    with pytest.raises(WebhookVerificationError, match="tolerance"):
        verify_webhook(BODY, sign(BODY), SECRET, tolerance_seconds=5, now=NOW + 6)
    assert verify_webhook(BODY, sign(BODY), SECRET, tolerance_seconds=None, now=0)["id"] == "evt_1a2b3c4d"


def test_default_now_is_current_time() -> None:
    with pytest.raises(WebhookVerificationError, match="tolerance"):
        verify_webhook(BODY, sign(BODY), SECRET)


@pytest.mark.parametrize(
    "header",
    [
        "",
        "garbage",
        f"v1={'a' * 64}",
        f"t={NOW}",
        f"t=abc,v1={'a' * 64}",
        f"t={NOW},t={NOW},v1={'a' * 64}",
        f"t=-{NOW},v1={'a' * 64}",
    ],
)
def test_malformed_header(header: str) -> None:
    with pytest.raises(WebhookVerificationError):
        verify_webhook(BODY, header, SECRET, now=NOW)


def test_missing_header_or_secret() -> None:
    with pytest.raises(WebhookVerificationError, match="Missing"):
        verify_webhook(BODY, None, SECRET, now=NOW)
    with pytest.raises(WebhookVerificationError, match="secret"):
        verify_webhook(BODY, sign(BODY), "", now=NOW)


@pytest.mark.parametrize("body", [b"not json", b"[1,2]", json.dumps({"id": "x", "type": "t"}).encode()])
def test_signed_but_malformed_body(body: bytes) -> None:
    with pytest.raises(WebhookVerificationError):
        verify_webhook(body, sign(body), SECRET, now=NOW)


# ---- SSE decoder ----


def test_sse_decoder_rules() -> None:
    lines = [
        ": comment",
        "retry: 1000",
        "id: 5",
        "event: text_delta",
        "data: line one",
        "data:line two",
        "",
        "",
        "data: no event name",
        "",
        "event: ignored-without-data",
        "",
        "data: tail without blank line",
    ]
    msgs = list(iter_sse(lines))
    assert [(m.event, m.data, m.id) for m in msgs] == [
        ("text_delta", "line one\nline two", "5"),
        ("message", "no event name", "5"),
        ("message", "tail without blank line", "5"),
    ]


def test_sse_decoder_strips_crlf() -> None:
    dec = SSEDecoder()
    assert dec.decode("data: x\r\n") is None
    msg = dec.decode("\r\n")
    assert msg is not None and msg.data == "x"


def test_event_normalization() -> None:
    dec = SSEDecoder()
    dec.decode("id: 12")
    dec.decode("event: tool_call")
    dec.decode("data: not-json")
    msg = dec.flush()
    assert msg is not None
    assert event_from_message(msg) == {"seq": 12, "type": "tool_call", "data": "not-json"}
    assert normalize_event({"type": "x", "data": {}}, sse_id="3")["seq"] == 3
    assert normalize_event({"seq": 4, "data": {}}, sse_event="run_completed")["type"] == "run_completed"
