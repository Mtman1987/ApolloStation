#!/usr/bin/env python3
"""Seed RESTREAM_SESSION_STATE Actions secret from stdin (never argv/file/chat).

Input: Playwright storageState JSON (or base64 of it) piped on stdin, captured
from a browser already signed in to Restream. Only *.restream.io cookies and
origins are kept. Value is sealed-box encrypted and PUT via the GitHub helper;
only cookie count / earliest expiry / presence are printed.

Usage (browser-task / MT machine with the SPMT GitHub helper + PyNaCl):
  <export storageState> | ~/workspace/.venv-secrets/bin/python \
      scripts/lounge/seed-restream-session.py [--dry-run]
"""
import base64, json, re, subprocess, sys
from nacl import encoding, public

HELPER = "/home/hatch/workspace/custom-connectors/custom.github-spmt/bin/gh_api.py"
REPO = "Mtman1987/ApolloStation"
DRY = "--dry-run" in sys.argv

raw = sys.stdin.read().strip()
assert raw, "no storageState on stdin"
text = raw if raw.startswith("{") else base64.b64decode(raw).decode()
state = json.loads(text)
cookies = [c for c in state.get("cookies", [])
           if c.get("name") and c.get("value")
           and re.search(r"(^|\.)restream\.io$", str(c.get("domain", "")).lstrip("."))]
assert cookies, "no restream.io cookies in input — browser not signed in to Restream?"
origins = [o for o in state.get("origins", [])
           if re.search(r"(^|\.)restream\.io$",
                        re.sub(r"^https?://", "", str(o.get("origin", ""))).split("/")[0])]
seed = base64.b64encode(json.dumps({"cookies": cookies, "origins": origins}).encode()).decode()
expiries = [c["expires"] for c in cookies if c.get("expires", 0) > 0]
print(f"restream cookies: {len(cookies)} origins: {len(origins)} "
      f"earliest_expiry_epoch: {min(expiries) if expiries else 'session'}")
if DRY:
    print("dry-run: valid seed, nothing written"); sys.exit(0)

def gh(method, path, body=None):
    cmd = ["python3", HELPER, method, path]
    if body is not None:
        cmd.append(json.dumps(body))
    r = subprocess.run(cmd, capture_output=True, text=True)
    return r.stdout.strip(), r.returncode

out, _ = gh("GET", f"/repos/{REPO}/actions/secrets/public-key")
pk = json.loads(out)
sealed = public.SealedBox(public.PublicKey(pk["key"].encode(), encoding.Base64Encoder))
enc = base64.b64encode(sealed.encrypt(seed.encode())).decode()
out, rc = gh("PUT", f"/repos/{REPO}/actions/secrets/RESTREAM_SESSION_STATE",
             {"encrypted_value": enc, "key_id": pk["key_id"]})
print("PUT RESTREAM_SESSION_STATE helper rc", rc)
out, _ = gh("GET", f"/repos/{REPO}/actions/secrets?per_page=100")
d = json.loads(out)
print("present:", "RESTREAM_SESSION_STATE" in [s["name"] for s in d["secrets"]],
      "| total secrets:", d["total_count"])
