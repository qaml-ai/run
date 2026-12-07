#!/usr/bin/env python3
"""SPIKE (do not merge): upload a --dry-run ingress bundle to a throwaway pilot Worker the way wrangler would.

The CLOUDFLARE_API_TOKEN stays on the operator's machine (sprites never get it), so the bundles are built on a sprite
(scripts/spike-varlock-build.sh) and this script sends the same multipart upload `wrangler deploy` sends, with the
bindings varlock-wrangler computed (its --var flags and --secrets-file, captured by the build's shim). Only DUMMY
pilot values are involved; the script never prints a binding value.

  spike-varlock-upload.py <out-dir> <variant: base|varlock|leaktest> <script-name>

base:      the vars and the dummy secrets as separate bindings, keep_vars=true (today's deploy)
varlock:   + __VARLOCK_ENV, and keep_bindings without plain_text/json (varlock-wrangler passes --keep-vars=false)
leaktest:  as varlock, with the /__spike/* leak routes
Prints the upload's startup_time_ms.
"""
import json
import os
import pathlib
import sys

import requests

ACCOUNT = "85bbd288051330fb51ee1c86031a299b"
API = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/workers/scripts"


def main() -> None:
    out, variant, name = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
    token = os.environ["CLOUDFLARE_API_TOKEN"]
    bundle = out / {"base": "base", "varlock": "vw", "leaktest": "leaktest"}[variant]
    main_module = next(p.name for p in bundle.glob("*.js"))

    args = (out / "vw-args.txt").read_text().splitlines()
    vars_ = dict(a.split(":", 1) for prev, a in zip(args, args[1:]) if prev == "--var")
    secrets = json.loads((out / "vw-secrets.json").read_text())
    if variant == "base":
        secrets = {k: v for k, v in secrets.items() if not k.startswith(("__VARLOCK_ENV", "_VARLOCK_ENV_KEY"))}

    bindings = [{"type": "service", "name": "V2", "service": "camelrun-v2-pilot"}]
    bindings += [{"type": "plain_text", "name": k, "text": v} for k, v in vars_.items()]
    bindings += [{"type": "secret_text", "name": k, "text": v} for k, v in secrets.items()]
    keep = ["secret_text", "secret_key"] + (["plain_text", "json"] if variant == "base" else [])
    metadata = {
        "main_module": main_module,
        "compatibility_date": "2026-11-05",
        "bindings": bindings,
        "keep_bindings": keep,
        "observability": {"enabled": True, "logs": {"enabled": True, "head_sampling_rate": 1, "invocation_logs": True}},
    }
    files = [("metadata", (None, json.dumps(metadata), "application/json"))]
    for p in sorted(bundle.iterdir()):
        if p.suffix == ".js":
            files.append((p.name, (p.name, p.read_bytes(), "application/javascript+module")))
        elif p.suffix in (".md", ".txt") and p.name != "README.md":
            files.append((p.name, (p.name, p.read_bytes(), "text/plain")))
    r = requests.put(f"{API}/{name}", params={"excludeScript": "true", "bindings_inherit": "strict"}, headers={"Authorization": f"Bearer {token}"}, files=files, timeout=120)
    body = r.json()
    if not body.get("success"):
        sys.exit(f"upload failed: HTTP {r.status_code} {body.get('errors')}")
    print(json.dumps({"variant": variant, "startup_time_ms": body["result"].get("startup_time_ms")}))


if __name__ == "__main__":
    main()
