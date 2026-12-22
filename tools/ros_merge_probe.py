#!/usr/bin/env python3
"""Merge WRITE-probe findings into the v6/v7 truth source (data/ros-schema/v{version}.json).

For each section, from v{version}-write-latest.json:
  - set each field's 'writable' from set probe:
      set !done                       -> writable true
      set !trap 'unknown parameter'   -> writable false (readonly/stat)
  - add REAL-ONLY fields discovered on the router (source=probe-write)
  - upgrade confidence to 'verified' for fields confirmed by set probe
  - record per-field 'probedAt' and 'setMessage' where relevant
Does NOT change catalog.json (UI behavior untouched).

Usage:
  python3 tools/ros_merge_probe.py [--version 6|7] [--apply]
  (default: dry-run prints what would change)
"""
import argparse
import json
import os
from datetime import datetime, timezone, timedelta

BASE = os.path.join(os.path.dirname(__file__), "..", "data", "ros-schema")
VERSION = "7"
V7 = os.path.join(BASE, "v7.json")
SNAP = os.path.join(BASE, "snapshots", "v7-write-latest.json")
STAT_FIELDS = {
    ".about", "bytes", "packets", "dynamic", "invalid", "creation-time",
    "uptime", "rx-byte", "tx-byte", "rx-packet", "tx-packet", "rate",
    "orig-bytes", "orig-packets", "repl-bytes", "repl-packets",
    "seen-reply", "assured", "confirmed", "dying", "status", "last-seen",
    "last-logged-out", "last-logged-in", "last-started", "run-count",
    "current-mac", "current-mac-src", "gmt-offset", "dst-active", "cache-used",
    "inactive", "active", "connect", "static", "ecmp", "dhcp", "slave",
    "immediate-gw", "actual-mtu", "running", "id", "ifindex", "ifname",
    "link-downs", "last-link-up-time", "flags", "caps", "expired",
}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--version", default="7", choices=["6", "7"])
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    target_path = os.path.join(BASE, "v%s.json" % args.version)
    snap_path = os.path.join(BASE, "snapshots", "v%s-write-latest.json" % args.version)
    snap = json.load(open(snap_path, encoding="utf-8"))
    v7 = json.load(open(target_path, encoding="utf-8"))
    probed_at = snap.get("meta", {}).get("probedAt", datetime.now(timezone(timedelta(hours=8))).isoformat())
    secs = v7.setdefault("sections", {})

    changes = {"writable_set": 0, "readonly_set": 0, "new_fields": 0, "confidence_up": 0}
    detail = []

    for sid, e in snap.get("sections", {}).items():
        target = secs.get(sid)
        if not target:
            # section not in v7 at all -> skip (catalog has no path for it)
            continue
        fields = target.setdefault("fields", {})
        setres = e.get("set_results", {})

        # 1) update writable verdict for fields that have a set result
        for k, v in setres.items():
            if k.startswith("_"):
                continue
            st = v.get("status")
            msg = v.get("message", "")
            meta = fields.get(k)
            if st == "!done":
                if meta is not None:
                    meta["writable"] = True
                    meta.setdefault("probedAt", probed_at)
                    if meta.get("confidence") != "high":
                        meta["confidence"] = "high"
                        changes["confidence_up"] += 1
                    changes["writable_set"] += 1
            elif st == "!trap" and "unknown parameter" in msg:
                if meta is not None:
                    meta["writable"] = False
                    meta["type"] = "readonly"
                    meta["probedAt"] = probed_at
                    meta["note"] = "set probe: " + msg[:80]
                    changes["readonly_set"] += 1

        # 2) add REAL-ONLY fields discovered on router but not in v7
        real = set(e.get("get", {}).get("keys", []))
        real |= set(e.get("temp_full_keys", []))
        real.discard(".id")
        for k in sorted(real):
            if k in fields:
                continue
            if k in STAT_FIELDS or k.startswith("."):
                ftype = "readonly"
            else:
                ftype = "unknown"
            fields[k] = {
                "type": ftype,
                "source": "probe-write",
                "verified": True,
                "confidence": "medium",
                "version": v7.get("meta", {}).get("routerosVersion", "7.x"),
                "probedAt": probed_at,
                "note": "discovered by write probe (real router)",
            }
            changes["new_fields"] += 1
            detail.append((sid, k, ftype))

        target["probeMode"] = e.get("mode")
        if e.get("add", {}).get("ok"):
            target["addConfirmed"] = True
        if e.get("remove", {}).get("residue_after_cleanup") == 0:
            target["removeConfirmed"] = True

    # update meta
    meta = v7.setdefault("meta", {})
    meta["status"] = "verified-v%s" % args.version
    meta["note"] = "Merged from curated catalog, probe and full WRITE probe (add/set/remove) on ROS %s. Field writable verdicts come from set probe." % (
        snap.get("meta", {}).get("routerosVersion", args.version + ".x"))
    src = meta.setdefault("sources", [])
    writeref = "data/ros-schema/snapshots/v%s-write-latest.json" % args.version
    if writeref not in src:
        src.append(writeref)

    print("=== MERGE (dry-run) ===" if not args.apply else "=== MERGE (applied) ===")
    print("writable set:", changes["writable_set"])
    print("readonly set:", changes["readonly_set"])
    print("new fields:", changes["new_fields"])
    print("confidence upgraded:", changes["confidence_up"])
    print("\nnew field samples (first 25):")
    for sid, k, t in detail[:25]:
        print("  %-18s %-28s %s" % (sid, k, t))

    if args.apply:
        with open(target_path, "w", encoding="utf-8") as fh:
            json.dump(v7, fh, ensure_ascii=False, indent=2, sort_keys=True)
            fh.write("\n")
        print("\nsaved:", target_path)


if __name__ == "__main__":
    main()
