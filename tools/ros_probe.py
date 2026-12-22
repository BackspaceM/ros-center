#!/usr/bin/env python3
"""Read-only RouterOS field probe.

Collects the real field inventory of every configured section from a live
RouterOS device and writes a snapshot to data/ros-schema/snapshots/.

SAFETY:
  * READ-ONLY. Only GET (REST) and /print (API) are issued. No add/set/remove.
  * Credentials come from env vars or CLI flags - never stored in the snapshot.
  * Two transports: 'rest' (v7, Basic Auth) and 'api' (v6/v7, port 8728).

Usage:
  export ROS_HOST=10.0.0.222 ROS_USER=Backspace ROS_PASSWORD=xxx
  python3 tools/ros_probe.py --version 7 --mode rest
  python3 tools/ros_probe.py --version 6 --mode api --host 10.0.0.223 --port 8728

The snapshot format matches the historical /tmp/ros_probe.json so the diff
command and schema generator can consume it directly.
"""
import argparse
import base64
import hashlib
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATALOG = os.path.join(ROOT, "data", "catalog.json")
SNAP_DIR = os.path.join(ROOT, "data", "ros-schema", "snapshots")


# ------------------------- RouterOS API (8728) -------------------------

def enc_word(s):
    b = s.encode() if isinstance(s, str) else s
    n = len(b)
    if n < 0x80:
        return bytes([n]) + b
    if n < 0x4000:
        return bytes([0x80 | (n >> 8), n & 0xFF]) + b
    if n < 0x200000:
        return bytes([0xC0 | (n >> 16), (n >> 8) & 0xFF, n & 0xFF]) + b
    if n < 0x1000000:
        return bytes([0xE0 | (n >> 24), (n >> 16) & 0xFF, (n >> 8) & 0xFF, n & 0xFF]) + b
    return bytes([0xF0, 0, 0, 0, len(b).to_bytes(4, "big")]) + b


def read_word(f):
    c = f.read(1)
    if not c:
        return None
    n = c[0]
    if n & 0x80 == 0:
        L = n
    elif n & 0xC0 == 0x80:
        L = ((n & 0x3F) << 8) | f.read(1)[0]
    elif n & 0xE0 == 0xC0:
        L = ((n & 0x1F) << 16) | (f.read(1)[0] << 8) | f.read(1)[0]
    elif n & 0xF0 == 0xE0:
        L = ((n & 0x0F) << 24) | (f.read(1)[0] << 16) | (f.read(1)[0] << 8) | f.read(1)[0]
    else:
        L = int.from_bytes(f.read(4), "big")
    return f.read(L).decode("utf-8", "replace")


def read_reply(f):
    status, attrs, records = None, {}, []
    while True:
        w = read_word(f)
        if w is None:
            break
        if w in ("!done", "!trap", "!fatal"):
            status = w
            while True:
                a = read_word(f)
                if a is None or a == "":
                    break
                if a.startswith("=") and "=" in a[1:]:
                    k, v = a[1:].split("=", 1)
                    attrs[k] = v
            break
        if w == "!re":
            rec = {}
            while True:
                a = read_word(f)
                if a is None or a == "":
                    break
                if a.startswith("=") and "=" in a[1:]:
                    k, v = a[1:].split("=", 1)
                    rec[k] = v
            records.append(rec)
        else:
            while True:
                a = read_word(f)
                if a is None or a == "":
                    break
    return status, attrs, records


class ApiClient:
    def __init__(self, host, port, user, password, timeout):
        self.s = socket.create_connection((host, port), timeout=timeout)
        self.s.settimeout(timeout)
        self.f = self.s.makefile("rb")
        # 这台 CHR 只接受明文 /login；部分 v6 需要 MD5，失败时回退。
        st, at, _ = self.cmd("/login", "=name=" + user, "=password=" + password)
        if st != "!done":
            st, at, _ = self.cmd("/login", "=name=" + user)
            if st == "!done" and at.get("ret"):
                chal = at["ret"]
                digest = hashlib.md5(("\x00" + password + bytes.fromhex(chal)).encode()).hexdigest()
                st, at, _ = self.cmd("/login", "=name=" + user, "=response=00" + digest)
        if st != "!done":
            raise RuntimeError("API login failed: %s %s" % (st, at))

    def cmd(self, *parts):
        for p in parts:
            self.s.sendall(enc_word(p))
        self.s.sendall(b"\x00")
        return read_reply(self.f)

    def print_path(self, path):
        st, at, recs = self.cmd(path + "/print")
        return st, at, recs

    def close(self):
        try:
            self.f.close()
        except Exception:
            pass
        try:
            self.s.close()
        except Exception:
            pass


# ------------------------- REST -------------------------

def rest_get(base, path, user, password, timeout):
    url = base.rstrip("/") + "/rest" + path
    token = base64.b64encode(("%s:%s" % (user, password)).encode()).decode()
    req = urllib.request.Request(url, headers={"Authorization": "Basic " + token})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", "replace")
    return json.loads(raw) if raw.strip() else []


# ------------------------- probe -------------------------

def load_sections():
    with open(CATALOG, "r", encoding="utf-8") as fh:
        doc = json.load(fh)
    return [(s["id"], s.get("path")) for s in doc.get("sections", []) if s.get("path")]


def probe_rest(host, port, user, password, timeout, sections):
    base = "http://%s:%d" % (host, port)
    out = []
    for sid, path in sections:
        rec = {"sid": sid, "path": path, "ok": False, "count": 0, "keys": [], "sample": {}, "error": ""}
        try:
            rows = rest_get(base, path, user, password, timeout)
            if isinstance(rows, dict):
                rows = [rows]
            keys = []
            seen = set()
            for row in rows:
                for k in row:
                    if k not in seen:
                        seen.add(k)
                        keys.append(k)
            rec.update(ok=True, count=len(rows), keys=keys, sample=rows[0] if rows else {})
        except urllib.error.HTTPError as exc:
            rec["error"] = "HTTP %s" % exc.code
        except Exception as exc:
            rec["error"] = str(exc)[:200]
        out.append(rec)
    return out


def probe_api(host, port, user, password, timeout, sections):
    client = ApiClient(host, port, user, password, timeout)
    out = []
    try:
        for sid, path in sections:
            rec = {"sid": sid, "path": path, "ok": False, "count": 0, "keys": [], "sample": {}, "error": ""}
            try:
                st, at, rows = client.print_path(path)
                if st == "!trap":
                    rec["error"] = at.get("message", "trap")
                else:
                    keys = []
                    seen = set()
                    for row in rows:
                        for k in row:
                            if k not in seen:
                                seen.add(k)
                                keys.append(k)
                    rec.update(ok=True, count=len(rows), keys=keys, sample=rows[0] if rows else {})
            except Exception as exc:
                rec["error"] = str(exc)[:200]
            out.append(rec)
    finally:
        client.close()
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--version", choices=["6", "7"], required=True, help="RouterOS major version (labels the snapshot)")
    ap.add_argument("--mode", choices=["rest", "api"], default="rest", help="transport; api works on both v6 and v7")
    ap.add_argument("--host", default=os.environ.get("ROS_HOST", ""))
    ap.add_argument("--port", type=int, default=0, help="default: 80 for rest, 8728 for api")
    ap.add_argument("--user", default=os.environ.get("ROS_USER", ""))
    ap.add_argument("--password", default=os.environ.get("ROS_PASSWORD", ""))
    ap.add_argument("--timeout", type=int, default=10)
    ap.add_argument("--out", default="", help="snapshot path (default: snapshots/v<version>-<timestamp>.json)")
    args = ap.parse_args()

    if not args.host or not args.user or not args.password:
        print("ERROR: set ROS_HOST/ROS_USER/ROS_PASSWORD env vars or pass --host/--user/--password", file=sys.stderr)
        return 2
    port = args.port or (80 if args.mode == "rest" else 8728)
    sections = load_sections()
    print("probing %s:%d (%s) as v%s, %d sections, READ-ONLY ..." % (args.host, port, args.mode, args.version, len(sections)))

    if args.mode == "rest":
        rows = probe_rest(args.host, port, args.user, args.password, args.timeout, sections)
    else:
        rows = probe_api(args.host, port, args.user, args.password, args.timeout, sections)

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    os.makedirs(SNAP_DIR, exist_ok=True)
    out_path = args.out or os.path.join(SNAP_DIR, "v%s-%s.json" % (args.version, stamp))
    doc = {
        "meta": {
            "version": args.version,
            "mode": args.mode,
            "host": args.host,
            "probedAt": datetime.now().isoformat(timespec="seconds"),
            "sectionCount": len(rows),
            "okCount": sum(1 for r in rows if r["ok"]),
            "note": "Read-only snapshot. No credentials stored. REST omits default fields; empty tables yield no keys.",
        },
        "sections": rows,
    }
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=2, sort_keys=True)
        fh.write("\n")

    latest = os.path.join(SNAP_DIR, "v%s-latest.json" % args.version)
    with open(latest, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=2, sort_keys=True)
        fh.write("\n")

    print("wrote %s" % out_path)
    print("wrote %s" % latest)
    print("ok=%d/%d sections" % (doc["meta"]["okCount"], len(rows)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
