# Upload a probe Worker (all .js modules in a dir) via the Cloudflare API; enable its workers.dev route.
import json, os, sys, uuid, urllib.request
ACCOUNT = "85bbd288051330fb51ee1c86031a299b"
name, d = sys.argv[1], sys.argv[2]
bindings = json.loads(sys.argv[3]) if len(sys.argv) > 3 else []
first = os.environ.get("FIRST") == "1"
meta = {"main_module": "index.js", "compatibility_date": "2026-11-05",
        "compatibility_flags": ["nodejs_compat", "enhanced_error_serialization"], "bindings": bindings}
if first: meta["migrations"] = {"new_tag": "v1", "new_sqlite_classes": ["ProbeDO"]}
b = uuid.uuid4().hex
parts = [(f'--{b}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n').encode() + json.dumps(meta).encode() + b"\r\n"]
for f in sorted(os.listdir(d)):
    if not f.endswith(".js"): continue
    parts.append((f'--{b}\r\nContent-Disposition: form-data; name="{f}"; filename="{f}"\r\nContent-Type: application/javascript+module\r\n\r\n').encode() + open(os.path.join(d, f), "rb").read() + b"\r\n")
body = b"".join(parts) + f"--{b}--\r\n".encode()
H = {"Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"]}
def call(method, path, data=None, ctype=None):
    h = dict(H)
    if ctype: h["Content-Type"] = ctype
    r = urllib.request.Request(f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}{path}", data=data, method=method, headers=h)
    try:
        return json.load(urllib.request.urlopen(r))
    except urllib.error.HTTPError as e:
        return json.load(e)
r = call("PUT", f"/workers/scripts/{name}", body, f"multipart/form-data; boundary={b}")
print(name, "upload", r.get("success"), r.get("errors"), (r.get("result") or {}).get("startup_time_ms"))
if first:
    r = call("POST", f"/workers/scripts/{name}/subdomain", json.dumps({"enabled": True, "previews_enabled": False}).encode(), "application/json")
    print(name, "subdomain", r.get("success"), r.get("errors"))
