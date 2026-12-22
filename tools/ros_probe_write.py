#!/usr/bin/env python3
"""Full RouterOS field probe including add/set/remove (WRITE operations).

WARNING: This tool CREATES and DELETES temporary items on the target router.
It is intended ONLY for a disposable test router, NEVER production.
It never touches DHCP client IPs (keeps management connectivity).

Usage:
  ROS_HOST=10.0.0.222 ROS_USER=Backspace ROS_PASSWORD=xxx \
    python3 tools/ros_probe_write.py --version 7 --only firewallFilter,dnsStatic

  ROS_HOST=... ROS_USER=... ROS_PASSWORD=... \
    python3 tools/ros_probe_write.py --version 7

Strategy per section:
  - readonly / dynamic sections: GET only (no write).
  - singleton sections: set every field to its CURRENT value (no-op, safe),
    record which set succeeded => writable, failed => readonly. No add/remove.
  - normal writable sections:
      1. GET /print  -> current keys + sample
      2. add a minimal temp item (disabled where possible) -> get .id
      3. print temp item -> full field set (defaults filled by ROS)
      4. set each candidate field to a probe value -> record writable/readonly
      5. remove temp item -> verify no residue by name marker
  - DHCP clients (dhcpClients/6): add temp with disabled=true only, no set on
    existing items, never modify the management client's IP.

Output: data/ros-schema/snapshots/v{version}-write-latest.json plus a timestamped copy.
"""
import argparse
import hashlib
import json
import os
import re
import socket
import sys
import time
from datetime import datetime, timezone, timedelta

CATALOG = os.path.join(os.path.dirname(__file__), "..", "data", "catalog.json")
SNAP_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "ros-schema", "snapshots")
MARK = "__wbprobe__"

# Sections we never add/remove on; either dynamic/readonly or would break mgmt.
GET_ONLY = {
    "connections", "connections6", "neighbors", "arp", "ipv6Neighbors",
    "wifiRemote", "wifiReg", "pppActive", "activeUsers", "systemPackage", "netwatch",
}
# DHCP clients: keep management connection. Only add a disabled temp item.
DHCP_CLIENTS = {"dhcpClients", "dhcpClients6"}


def enc_word(s):
    b = s.encode() if isinstance(s, str) else s
    n = len(b)
    if n < 0x80:
        return bytes([n]) + b
    if n < 0x4000:
        return bytes([0x80 | (n >> 8), n & 0xff]) + b
    if n < 0x200000:
        return bytes([0xC0 | (n >> 16), (n >> 8) & 0xff, n & 0xff]) + b
    if n < 0x1000000:
        return bytes([0xE0 | (n >> 24), (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]) + b
    return bytes([0xF0, 0, 0, 0, len(b).to_bytes(4, "big")]) + b


def read_word(f):
    c = f.read(1)
    if not c:
        return None
    n = c[0]
    if n & 0x80 == 0:
        L = n
    elif n & 0xC0 == 0x80:
        L = ((n & 0x3f) << 8) | f.read(1)[0]
    elif n & 0xE0 == 0xC0:
        L = ((n & 0x1f) << 16) | (f.read(1)[0] << 8) | f.read(1)[0]
    elif n & 0xF0 == 0xE0:
        L = ((n & 0x0f) << 24) | (f.read(1)[0] << 16) | (f.read(1)[0] << 8) | f.read(1)[0]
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
                if "=" in a:
                    k, v = a[1:].split("=", 1) if a.startswith("=") else a.split("=", 1)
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


class Conn:
    def __init__(self, host, port, user, password):
        self.s = socket.create_connection((host, port), timeout=10)
        self.s.settimeout(10)
        self.f = self.s.makefile("rb")
        st, at, _ = self.cmd("/login", "=name=" + user, "=password=" + password)
        if st != "!done":
            # RouterOS v6 requires MD5 challenge login. Use a FRESH connection
            # because a !trap on the same connection can lose =ret= on CHR.
            self.close()
            self.s = socket.create_connection((host, port), timeout=10)
            self.s.settimeout(10)
            self.f = self.s.makefile("rb")
            st0, at0, _ = self.cmd("/login")
            if st0 == "!done" and "ret" in at0:
                ch = bytes.fromhex(at0["ret"])
                resp = hashlib.md5(b"\x00" + ch + password.encode()).hexdigest()
                st, at, _ = self.cmd("/login", "=name=" + user, "=response=" + resp)
        if st != "!done":
            raise RuntimeError("login failed: %s %s" % (st, at))

    def cmd(self, *parts):
        for p in parts:
            self.s.sendall(enc_word(p))
        self.s.sendall(b"\x00")
        return read_reply(self.f)

    def print_all(self, path):
        return self.cmd("/" + path.strip("/") + "/print")

    def close(self):
        try:
            self.f.close()
        except Exception:
            pass
        try:
            self.s.close()
        except Exception:
            pass


def new_conn(args):
    return Conn(args.host, args.port, args.user, args.password)


def probe_value(field, sid):
    """Return a safe probe value for a field key."""
    k = field.get("key", "")
    if k in (".id",):
        return None
    t = field.get("type", "")
    if t == "bool" or k in ("disabled", "enabled", "comment-disabled"):
        return "false"
    if k == "name":
        return MARK + "n"
    if k == "comment":
        return MARK
    opts = field.get("options") or field.get("enum")
    if isinstance(opts, list) and opts:
        return str(opts[0])
    if t in ("int", "number", "integer"):
        return "1"
    if "address" in k or k in ("from", "to"):
        return "10.254.254.1"
    if "port" in k:
        return "65000"
    return MARK


def minimal_body(fields, sid, dhcp=False):
    """Minimal safe body to create a temp item; None if not creatable."""
    keys = {f.get("key") for f in fields}
    body = {}
    if "name" in keys:
        body["name"] = MARK + sid[:10]
    if "disabled" in keys:
        body["disabled"] = "true"
    if "enabled" in keys:
        body["enabled"] = "false"
    if "comment" in keys:
        body["comment"] = MARK
    # include all catalog-marked required fields with valid values
    for f in fields:
        if f.get("required") and f.get("key") and f["key"] != "name":
            v = value_for_required(f["key"], fields)
            if v is not None:
                body[f["key"]] = v
    # section-specific overrides AFTER required loop (loop may overwrite address)
    if sid == "ipv6Addresses" and "address" in body:
        body["address"] = "2001:db8::1/64"
    if sid == "dhcpNetworks" and "address" in body:
        body["address"] = "10.254.254.0/24"
    if sid in ("dnsStatic", "dhcpLeases") and "address" in body:
        body["address"] = "10.254.254.10"
    if dhcp:
        body["disabled"] = "true"
        body["comment"] = MARK
        return body
    if not body:
        return None
    return body


def value_for_required(key, fields):
    """Pick a safe, VALID value for a required key."""
    # explicit, known-valid values by key name (order matters)
    explicit = {
        "chain": "input", "list": MARK + "list", "action": "accept",
        "interface": "ether1", "connect-to": "10.254.254.1",
        "user": MARK + "user", "ranges": "10.254.254.10-10.254.254.20",
        "target": "10.254.254.1/32", "allowed-address": "10.254.254.1/32",
        "parent": "global", "options": MARK + "opt",
        "address": "10.254.254.1/24", "dst-address": "10.254.254.1/32",
        "gateway": "10.254.254.1", "local-address": "10.254.254.1",
        "remote-address": "10.254.254.2", "bridge": "bridge1",
        "radio-mac": "00:11:22:33:44:55", "code": "80", "vlan-id": "100",
    }
    if key in explicit:
        return explicit[key]
    for f in fields:
        if f.get("key") == key:
            opts = f.get("options") or f.get("enum")
            if isinstance(opts, list) and opts:
                return str(opts[0])
    if "port" in key:
        return "65000"
    return MARK + "v"


def add_with_required(args, path, body, fields, max_rounds=4):
    """add temp; on 'missing =x=' trap, fill required keys and retry.
    Each attempt uses a FRESH connection: reusing a connection after a !trap
    loses the =ret= attribute on RouterOS CHR (observed). Fresh conn is safe.
    """
    cur = dict(body)
    last = {"status": "?ok"}
    for _ in range(max_rounds):
        parts = ["/" + path.strip("/") + "/add"] + ["=" + k + "=" + v for k, v in cur.items()]
        c = None
        try:
            c = new_conn(args)
            st, at, _ = c.cmd(*parts)
            last = {"status": st, "message": at.get("message", "")}
            if st == "!done" and "ret" in at:
                return True, at["ret"], last, cur
            msg = at.get("message", "")
            # v7 style: missing =key=
            mm = re.search(r"missing\s+=([^=]+)=", msg)
            if mm:
                need = mm.group(1)
                if need in cur:
                    break
                cur[need] = value_for_required(need, fields)
                continue
            # v6 style: "failure: no <key> specified"
            mv = re.search(r"(?:no|missing)\s+([a-z0-9-]+)\s+specified", msg)
            if mv:
                need = mv.group(1)
                if need in cur:
                    break
                cur[need] = value_for_required(need, fields)
                continue
            # unknown parameter (v7 names it, v6 often does not)
            mu = re.search(r"unknown parameter\s+([^\s,]+)", msg)
            if mu:
                bad = mu.group(1)
                if bad in cur:
                    del cur[bad]
                    continue
            if "unknown parameter" in msg:
                # v6: strip optional body keys one at a time (comment, disabled, ...)
                for opt in ("comment", "disabled", "enabled", "name"):
                    if opt in cur:
                        del cur[opt]
                        break
                else:
                    break
                continue
            # v6 bad value -> fix known keys
            if "vlan-id bad" in msg and "vlan-id" in cur:
                cur["vlan-id"] = "10"
                continue
            if "invalid user group" in msg and "group" in cur:
                cur["group"] = "full"
                continue
            break
        except Exception as e:
            last = {"status": "error", "error": str(e)[:120]}
            break
        finally:
            if c:
                c.close()
    return False, None, last, cur


def find_temp(recs, rid):
    for r in recs:
        if r.get(".id") == rid:
            return r
    for r in recs:
        if MARK in str(r.get("name", "")) or MARK in str(r.get("comment", "")):
            return r
    return None


def do_section(sid, sec, args):
    path = sec["path"]
    fields = sec.get("fields", [])
    singleton = bool(sec.get("singleton"))
    writable = sec.get("writable") is not False
    entry = {
        "path": path, "writable": writable, "singleton": singleton,
        "mode": "get", "get": {}, "set_results": {},
    }
    c = None
    try:
        c = new_conn(args)
        st, at, recs = c.print_all(path)
        get_keys = sorted({k for r in recs for k in r.keys()})
        entry["get"] = {"status": st, "count": len(recs), "keys": get_keys,
                        "sample": recs[0] if recs else {}}
    except Exception as e:
        entry["get"] = {"status": "error", "error": str(e)[:200]}
        return entry
    finally:
        if c:
            c.close()

    if not writable or sid in GET_ONLY:
        entry["mode"] = "get-only"
        return entry

    # Candidate field keys: catalog fields + observed keys (minus .id).
    cand = []
    seen = set()
    for f in fields:
        k = f.get("key")
        if k and k != ".id" and k not in seen:
            cand.append(f)
            seen.add(k)
    for k in get_keys:
        if k not in seen and k != ".id":
            cand.append({"key": k})
            seen.add(k)

    if singleton:
        # Safe: set every candidate field to its CURRENT value (no-op).
        entry["mode"] = "singleton-set-noop"
        cur = entry["get"].get("sample", {})
        for f in cand:
            k = f["key"]
            if k not in cur:
                # field not in print (maybe default) -> cannot safely no-op set
                entry["set_results"][k] = {"status": "skip", "reason": "not-in-print"}
                continue
            val = cur[k]
            c = None
            try:
                c = new_conn(args)
                st, at, _ = c.cmd("/" + path.strip("/") + "/set", "=" + k + "=" + val)
                entry["set_results"][k] = {"status": st, "value": val,
                                           "message": at.get("message", "")}
            except Exception as e:
                entry["set_results"][k] = {"status": "error", "error": str(e)[:120]}
            finally:
                if c:
                    c.close()
            time.sleep(0.05)
        return entry

    # Normal writable: add temp item.
    body = minimal_body(fields, sid, dhcp=(sid in DHCP_CLIENTS))
    if not body:
        entry["mode"] = "no-minimal-body"
        return entry
    entry["mode"] = "add-set-remove"
    entry["temp_body"] = body
    rid = None
    ok, ret, addinfo, used_body = add_with_required(args, path, body, fields)
    entry["add"] = addinfo
    entry["add"]["ok"] = ok
    entry["temp_body"] = used_body
    if not ok:
        return entry
    rid = ret
    entry["add"]["ret"] = rid
    # read back temp item's full fields on a fresh connection
    c = None
    try:
        c = new_conn(args)
        st2, at2, recs2 = c.print_all(path)
        temp = find_temp(recs2, rid)
        if temp:
            entry["temp_full_keys"] = sorted(temp.keys())
            entry["temp_full_sample"] = temp
    except Exception as e:
        entry["temp_read"] = {"error": str(e)[:200]}
    finally:
        if c:
            c.close()

    # Set each candidate field on the temp item (temp item: safe to modify).
    if rid:
        if sid in DHCP_CLIENTS:
            # Never set fields on existing DHCP clients; skip set probe entirely.
            entry["set_results"] = {"_skipped": {"status": "skip", "reason": "dhcp-client-safety"}}
        else:
            for f in cand:
                k = f["key"]
                val = probe_value(f, sid)
                if val is None:
                    continue
                c = None
                try:
                    c = new_conn(args)
                    st, at, _ = c.cmd("/" + path.strip("/") + "/set", "=.id=" + rid, "=" + k + "=" + val)
                    msg = at.get("message", "")
                    entry["set_results"][k] = {
                        "status": st,
                        "writable": (st == "!done"),
                        "value": val,
                        "message": msg[:120],
                    }
                except Exception as e:
                    entry["set_results"][k] = {"status": "error", "error": str(e)[:120]}
                finally:
                    if c:
                        c.close()
                time.sleep(0.03)

    # Remove temp item and verify no residue.
    if rid:
        c = None
        try:
            c = new_conn(args)
            st, at, _ = c.cmd("/" + path.strip("/") + "/remove", "=.id=" + rid)
            entry["remove"] = {"status": st, "message": at.get("message", "")}
            st3, at3, recs3 = c.print_all(path)
            residue = [r for r in recs3 if r.get(".id") == rid or MARK in str(r.get("name", "")) or MARK in str(r.get("comment", ""))]
            if residue:
                for r in residue:
                    c.cmd("/" + path.strip("/") + "/remove", "=.id=" + r.get(".id", ""))
                st4, at4, recs4 = c.print_all(path)
                residue2 = [r for r in recs4 if MARK in str(r.get("name", "")) or MARK in str(r.get("comment", ""))]
                entry["remove"]["residue_after_cleanup"] = len(residue2)
            else:
                entry["remove"]["residue_after_cleanup"] = 0
        except Exception as e:
            entry["remove"] = {"status": "error", "error": str(e)[:200]}
        finally:
            if c:
                c.close()
    return entry


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--version", default="7", choices=["6", "7"])
    ap.add_argument("--host", default=os.environ.get("ROS_HOST", "10.0.0.222"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("ROS_PORT", "8728")))
    ap.add_argument("--user", default=os.environ.get("ROS_USER", ""))
    ap.add_argument("--password", default=os.environ.get("ROS_PASSWORD", ""))
    ap.add_argument("--only", default="", help="comma-separated section ids")
    ap.add_argument("--delay", type=float, default=0.2, help="delay between sections")
    args = ap.parse_args()
    if not args.user or not args.password:
        print("ERROR: set ROS_USER and ROS_PASSWORD", file=sys.stderr)
        return 2

    cat = json.load(open(CATALOG, encoding="utf-8"))
    secs = [s for s in cat["sections"] if s.get("path")]
    if args.only:
        wanted = {x.strip() for x in args.only.split(",") if x.strip()}
        secs = [s for s in secs if s["id"] in wanted]
        missing = wanted - {s["id"] for s in secs}
        if missing:
            print("WARN unknown sections:", sorted(missing), file=sys.stderr)

    result = {}
    for i, s in enumerate(secs, 1):
        sid = s["id"]
        print("[%d/%d] %s ..." % (i, len(secs), sid), flush=True)
        result[sid] = do_section(sid, s, args)
        e = result[sid]
        print("    mode=%s getkeys=%d set=%d add=%s remove=%s" % (
            e.get("mode"), len(e.get("get", {}).get("keys", [])),
            len(e.get("set_results", {})),
            e.get("add", {}).get("ok"),
            e.get("remove", {}).get("residue_after_cleanup")), flush=True)
        time.sleep(args.delay)

    os.makedirs(SNAP_DIR, exist_ok=True)
    now = datetime.now(timezone(timedelta(hours=8))).strftime("%Y%m%d-%H%M%S")
    doc = {
        "meta": {
            "version": args.version,
            "host": args.host,
            "probedAt": datetime.now(timezone(timedelta(hours=8))).isoformat(),
            "sectionCount": len(result),
            "note": "WRITE probe (add/set/remove). Disposable test router only. DHCP clients kept safe.",
        },
        "sections": result,
    }
    ts = os.path.join(SNAP_DIR, "v%s-write-%s.json" % (args.version, now))
    latest = os.path.join(SNAP_DIR, "v%s-write-latest.json" % args.version)
    for p in (ts, latest):
        with open(p, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2, sort_keys=True)
            fh.write("\n")
    print("\nsaved:", ts, "and", latest)
    return 0


if __name__ == "__main__":
    sys.exit(main())
