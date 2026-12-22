#!/usr/bin/env python3
"""Compare a WRITE-probe snapshot against catalog.json and the v7 truth source.

Reports, per section:
  - WRITABLE fields confirmed by set=!done (should be in catalog)
  - READONLY fields confirmed by set=!trap 'unknown parameter' (maybe stats)
  - REAL-ONLY fields on the router not declared in catalog (candidates to add)
  - CATALOG-ONLY fields not seen on router (verify: write-only / default / wrong)
  - add/remove status and residue

Usage:
  python3 tools/ros_probe_report.py [--version 6|7] [--snapshot PATH]
"""
import argparse
import json
import os

CATALOG = os.path.join(os.path.dirname(__file__), "..", "data", "catalog.json")
V7 = os.path.join(os.path.dirname(__file__), "..", "data", "ros-schema", "v7.json")
DEFAULT_SNAP = os.path.join(os.path.dirname(__file__), "..", "data", "ros-schema", "snapshots", "v7-write-latest.json")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--version", default="7", choices=["6", "7"])
    ap.add_argument("--snapshot", default=None)
    args = ap.parse_args()

    snap_path = args.snapshot or os.path.join(os.path.dirname(CATALOG), "ros-schema", "snapshots", "v%s-write-latest.json" % args.version)
    truth_path = os.path.join(os.path.dirname(CATALOG), "ros-schema", "v%s.json" % args.version)
    snap = json.load(open(snap_path, encoding="utf-8"))
    cat = json.load(open(CATALOG, encoding="utf-8"))
    v7 = json.load(open(truth_path, encoding="utf-8"))
    sections = {s["id"]: s for s in cat["sections"]}
    v7secs = v7.get("sections", {})

    real_only_all = {}
    cat_only_all = {}
    readonly_all = {}
    write_confirmed = {}
    residue_sections = []
    add_failed = []
    no_body = []

    for sid, e in snap.get("sections", {}).items():
        cat_fields = {f["key"] for f in sections.get(sid, {}).get("fields", []) if f.get("key")}
        # real field keys = union of get keys + temp full keys + set_test keys
        real = set(e.get("get", {}).get("keys", []))
        real |= set(e.get("temp_full_keys", []))
        real.discard(".id")
        real.discard(".about")
        for k, v in e.get("set_results", {}).items():
            if k.startswith("_"):
                continue
            real.add(k)

        # writable confirmed = set !done
        confirmed = {k for k, v in e.get("set_results", {}).items()
                     if v.get("status") == "!done"}
        if confirmed:
            write_confirmed[sid] = sorted(confirmed)

        # readonly confirmed = set !trap with 'unknown parameter'
        ro = {k: v.get("message", "") for k, v in e.get("set_results", {}).items()
              if v.get("status") == "!trap" and "unknown parameter" in v.get("message", "")}
        if ro:
            readonly_all[sid] = sorted(ro)

        real_only = sorted(real - cat_fields)
        cat_only = sorted(cat_fields - real)
        if real_only:
            real_only_all[sid] = real_only
        if cat_only:
            cat_only_all[sid] = cat_only

        rm = e.get("remove", {})
        if rm.get("residue_after_cleanup", 0) or rm.get("status") == "error":
            residue_sections.append((sid, rm))
        if e.get("mode") == "add-set-remove" and not e.get("add", {}).get("ok"):
            add_failed.append((sid, e.get("add", {})))
        if e.get("mode") == "no-minimal-body":
            no_body.append(sid)

    print("=== ROS WRITE PROBE REPORT ===")
    print("sections:", len(snap.get("sections", {})))
    print("write-confirmed sections:", len(write_confirmed))
    print("residue sections:", len(residue_sections))
    print("add-failed sections:", len(add_failed))
    print("no-minimal-body sections:", len(no_body))

    if residue_sections:
        print("\n!!! RESIDUE (needs cleanup) !!!")
        for sid, rm in residue_sections:
            print("  ", sid, rm)

    print("\n=== REAL-ONLY (on router, not in catalog) — candidates to add ===")
    total_ro = 0
    for sid, ks in sorted(real_only_all.items()):
        # filter out obvious stats/readonly by name
        stats = {"bytes", "packets", "dynamic", "invalid", ".about", "creation-time",
                 "uptime", "rx-byte", "tx-byte", "rx-packet", "tx-packet", "rate",
                 "orig-bytes", "orig-packets", "repl-bytes", "repl-packets",
                 "seen-reply", "assured", "confirmed", "dying", "status"}
        cand = [k for k in ks if k not in stats]
        if cand:
            total_ro += len(cand)
            print("  %-18s %s" % (sid, ", ".join(cand)))
    print("  (excluding %d known stat fields)" % (sum(len(v) for v in real_only_all.values()) - total_ro))

    print("\n=== CATALOG-ONLY (in catalog, not seen on router) — verify ===")
    total_co = 0
    for sid, ks in sorted(cat_only_all.items()):
        total_co += len(ks)
        print("  %-18s %s" % (sid, ", ".join(ks)))
    print("  total:", total_co)

    print("\n=== READONLY confirmed by probe (set -> unknown parameter) ===")
    for sid, ks in sorted(readonly_all.items()):
        print("  %-18s %s" % (sid, ", ".join(ks)))

    print("\n=== ADD FAILED (need manual probe) ===")
    for sid, info in sorted(add_failed):
        print("  %-18s %s" % (sid, info.get("message", info.get("error", ""))))

    print("\n=== NO MINIMAL BODY (singleton-only or no creatable fields) ===")
    print("  ", ", ".join(sorted(no_body)))


if __name__ == "__main__":
    main()
