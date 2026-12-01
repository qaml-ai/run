"""Verifying camelRun webhook deliveries.

camelRun signs each delivery with the endpoint's secret::

    X-CamelRun-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">

The key is the secret's UTF-8 bytes. ``X-CamelRun-Timestamp``, ``X-CamelRun-Event`` and
``X-CamelRun-Delivery`` carry the timestamp, event type and delivery id.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import Any, List, Optional, Union, cast

from ._errors import WebhookVerificationError
from ._types import WebhookEvent

SIGNATURE_HEADER = "X-CamelRun-Signature"
DEFAULT_TOLERANCE_SECONDS = 300


def _parse_signature_header(header: str) -> tuple[int, List[str]]:
    timestamp: Optional[int] = None
    signatures: List[str] = []
    for part in header.split(","):
        key, sep, value = part.strip().partition("=")
        if not sep:
            raise WebhookVerificationError(f"Malformed {SIGNATURE_HEADER} header: {part.strip()!r} is not key=value")
        key, value = key.strip(), value.strip()
        if key == "t":
            if timestamp is not None:
                raise WebhookVerificationError(f"Malformed {SIGNATURE_HEADER} header: more than one t=")
            if not value.isdigit():
                raise WebhookVerificationError(f"Malformed {SIGNATURE_HEADER} header: t is not a unix timestamp")
            timestamp = int(value)
        elif key == "v1":
            signatures.append(value.lower())
    if timestamp is None:
        raise WebhookVerificationError(f"Malformed {SIGNATURE_HEADER} header: no t= timestamp")
    if not signatures:
        raise WebhookVerificationError(f"Malformed {SIGNATURE_HEADER} header: no v1= signature")
    return timestamp, signatures


def compute_signature(payload: Union[bytes, str], secret: str, timestamp: int) -> str:
    """The ``v1`` value camelRun sends for ``payload`` at ``timestamp`` (hex HMAC-SHA256)."""
    body = payload.encode("utf-8") if isinstance(payload, str) else payload
    return hmac.new(secret.encode("utf-8"), f"{timestamp}.".encode("ascii") + body, hashlib.sha256).hexdigest()


def verify_webhook(
    payload: Union[bytes, str],
    signature_header: Optional[str],
    secret: str,
    tolerance_seconds: Optional[float] = DEFAULT_TOLERANCE_SECONDS,
    now: Optional[float] = None,
) -> WebhookEvent:
    """Verify a webhook delivery and return its parsed envelope.

    ``payload`` must be the raw request body exactly as received (verify before parsing it).
    ``signature_header`` is the ``X-CamelRun-Signature`` header. A timestamp further than
    ``tolerance_seconds`` from ``now`` (default: the current time) is rejected; pass
    ``tolerance_seconds=None`` to skip that check. Raises ``WebhookVerificationError`` on any
    failure.
    """
    if not secret:
        raise WebhookVerificationError("A webhook secret is required to verify a delivery")
    if not signature_header:
        raise WebhookVerificationError(f"Missing {SIGNATURE_HEADER} header")
    timestamp, signatures = _parse_signature_header(signature_header)

    if tolerance_seconds is not None:
        current = time.time() if now is None else now
        if abs(current - timestamp) > tolerance_seconds:
            raise WebhookVerificationError(
                f"Webhook timestamp {timestamp} is outside the {tolerance_seconds}s tolerance"
            )

    expected = compute_signature(payload, secret, timestamp).encode("ascii")
    if not any(hmac.compare_digest(expected, sig.encode("utf-8")) for sig in signatures):
        raise WebhookVerificationError("Webhook signature does not match")

    try:
        text = payload.decode("utf-8") if isinstance(payload, bytes) else payload
        envelope: Any = json.loads(text)
    except (UnicodeDecodeError, ValueError) as exc:
        raise WebhookVerificationError("Webhook body is not valid JSON") from exc
    if not isinstance(envelope, dict):
        raise WebhookVerificationError("Webhook body is not a JSON object")
    for field, kind in (("id", str), ("type", str), ("tenantId", str), ("createdAt", int), ("data", dict)):
        if not isinstance(envelope.get(field), kind):
            raise WebhookVerificationError(f"Webhook envelope is missing {field!r}")
    return cast(WebhookEvent, envelope)
