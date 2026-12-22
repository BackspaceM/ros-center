#!/usr/bin/env python3
"""Generate, verify and diff the local RouterOS field schema (v6/v7).

Usage:
  python3 tools/ros_schema.py gen
  python3 tools/ros_schema.py check
  python3 tools/ros_schema.py diff [--version 7] [--snapshot PATH]

The schema is generated from data/catalog.json plus a trusted probe snapshot
(data/ros-schema/snapshots/v<version>-latest.json, legacy /tmp/ros_probe.json
also accepted). It is a local source of truth for field names/paths; it does
not contact any live router. Use tools/ros_probe.py to create snapshots.
"""
import argparse
import json
import os
import re
import sys
from datetime import date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATALOG = os.path.join(ROOT, "data", "catalog.json")
PROBE = "/tmp/ros_probe.json"
SCHEMA_DIR = os.path.join(ROOT, "data", "ros-schema")
V7 = os.path.join(SCHEMA_DIR, "v7.json")
V6 = os.path.join(SCHEMA_DIR, "v6.json")
CAPS = os.path.join(SCHEMA_DIR, "capabilities.json")
SNAP_DIR = os.path.join(SCHEMA_DIR, "snapshots")

PROBE_VERSION = "7.25.2"


def load(path):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def dump(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=2, sort_keys=True)
        fh.write("\n")


def infer_type(key, value):
    if key.startswith("."):
        return "id"
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, (int, float)):
        return "number"
    return "text"


def generate():
    catalog = load(CATALOG)
    probe = {}
    if os.path.exists(PROBE):
        for item in load(PROBE):
            probe[item["sid"]] = item

    sections = {}
    path_warnings = []
    for sec in catalog["sections"]:
        sid = sec["id"]
        path = sec.get("path")
        if not path:
            continue
        probed = probe.get(sid, {})
        probe_keys = set(probed.get("keys", []))
        sample = probed.get("sample", {})
        probe_path = probed.get("path")
        if probe_path and probe_path != path:
            path_warnings.append("%s: catalog=%s probe=%s" % (sid, path, probe_path))

        fields = {}
        for field in sec.get("fields", []):
            key = field["key"]
            verified = key in probe_keys
            fields[key] = {
                "type": field.get("type", "text"),
                "source": "both" if verified else "catalog",
                "verified": verified,
                "confidence": "high" if verified else "medium",
                "version": PROBE_VERSION if verified else None,
            }
        for key in probe_keys:
            if key not in fields:
                fields[key] = {
                    "type": infer_type(key, sample.get(key)),
                    "source": "probe-rest",
                    "verified": True,
                    "confidence": "high",
                    "version": PROBE_VERSION,
                }

        sections[sid] = {"path": path, "fields": fields}
        if probe_path and probe_path != path:
            sections[sid]["probePath"] = probe_path

    # Preserve WRITE-probe findings from an existing v7.json so that `gen`
    # never discards verified writable/readonly verdicts and probe-only fields.
    write_probed = 0
    if os.path.exists(V7):
        try:
            old = load(V7)
        except (ValueError, OSError):
            old = {}
        old_secs = old.get("sections", {})
        for sid, sec in sections.items():
            prev = old_secs.get(sid)
            if not prev:
                continue
            prev_fields = prev.get("fields", {})
            for key, pmeta in prev_fields.items():
                # keep fields discovered only by write probe, or any metadata
                # produced by set probe (writable/probedAt/note/source=probe-write)
                is_write = (isinstance(pmeta, dict) and (
                    pmeta.get("source") == "probe-write" or
                    "writable" in pmeta or "probedAt" in pmeta))
                if is_write:
                    sec["fields"][key] = pmeta
                    write_probed += 1
            for extra in ("probeMode", "addConfirmed", "removeConfirmed"):
                if extra in prev:
                    sec[extra] = prev[extra]

    old_meta_note = ""
    old_sources = []
    if os.path.exists(V7):
        try:
            _m = load(V7).get("meta", {})
            if _m.get("status") == "verified-v7":
                old_meta_note = _m.get("note", "")
                old_sources = [s for s in _m.get("sources", []) if "write-latest" in s]
        except (ValueError, OSError):
            pass

    v7 = {
        "meta": {
            "schemaVersion": "1.0",
            "routerosVersion": PROBE_VERSION,
            "generatedAt": date.today().isoformat(),
            "status": "verified-v7" if old_meta_note else "seed",
            "sources": ["data/catalog.json", "/tmp/ros_probe.json"] + old_sources,
            "note": old_meta_note or (
                "Merged from curated catalog fields and trusted REST probe keys. "
                "REST omits default values; hidden/default-only fields still need "
                "API probe before this schema can be considered complete."),
        },
        "sections": sections,
    }
    v6 = {
        "meta": {
            "schemaVersion": "1.0",
            "routerosVersion": "6.x",
            "status": "not-probed",
            "inherits": "v7",
            "note": "No ROS v6 probe has been performed. Do not use for field "
                    "validation until a v6 snapshot is generated.",
        },
        "sections": {},
    }
    # capabilities.json is hand-curated (fieldRules encode generation differences);
    # preserve any existing fieldRules/meta.note instead of overwriting them.
    existing_caps = {}
    if os.path.exists(CAPS):
        try:
            existing_caps = load(CAPS)
        except (ValueError, OSError):
            existing_caps = {}
    caps = {
        "meta": {
            "schemaVersion": "1.0",
            "status": "seed",
            "generatedAt": date.today().isoformat(),
            "note": existing_caps.get("meta", {}).get("note", ""),
        },
        "capabilities": {
            "api-8728": {
                "versions": ["6.x", "7.x"],
                "note": "RouterOS API service; available on both generations.",
            },
            "rest-api": {
                "versions": ["7.x"],
                "note": "REST /rest endpoint; v7 only and returns non-default fields only.",
            },
            "doh": {
                "versions": ["7.x"],
                "sections": ["dns"],
                "note": "DNS over HTTPS fields present in v7 dns section; introduced in RouterOS 7.",
            },
        },
    }
    if existing_caps.get("fieldRules"):
        caps["fieldRules"] = existing_caps["fieldRules"]

    dump(V7, v7)
    dump(V6, v6)
    dump(CAPS, caps)
    print("generated %d sections in data/ros-schema/" % len(sections))
    print("preserved %d write-probed field metadata from existing v7.json" % write_probed)
    print("v7 probe source: %s (%s)" % (PROBE, "present" if os.path.exists(PROBE) else "missing"))
    for warning in path_warnings:
        print("  PATH DIFF " + warning)
    return 0


def check():
    catalog = load(CATALOG)
    if not os.path.exists(V7):
        print("ERROR: v7 schema missing; run 'gen' first", file=sys.stderr)
        return 1
    v7 = load(V7)
    schema = v7.get("sections", {})
    errors = []
    warnings = []
    checked = 0

    caps_doc = load(CAPS) if os.path.exists(CAPS) else {}
    known_capabilities = set(caps_doc.get("capabilities", {}))
    for rule in caps_doc.get("fieldRules", []):
        cap = rule.get("capability")
        if cap and cap not in known_capabilities:
            errors.append("fieldRules: capability %s not declared" % cap)
        for sid in rule.get("sections", []):
            if sid not in schema:
                errors.append("fieldRules: section %s missing in schema" % sid)
                continue
            field_keys = set(schema[sid].get("fields", {}))
            for key in rule.get("fields", []):
                if key not in field_keys:
                    errors.append("fieldRules: %s.%s missing in schema" % (sid, key))

    by_id = {sec["id"]: sec for sec in catalog["sections"]}
    for sid, sec in by_id.items():
        path = sec.get("path")
        if not path:
            continue
        checked += 1
        if sid not in schema:
            errors.append("%s: section missing in v7 schema" % sid)
            continue
        entry = schema[sid]
        if entry.get("path") != path:
            errors.append("%s: path mismatch catalog=%s schema=%s" % (sid, path, entry.get("path")))
        keys = set(entry.get("fields", {}))
        for field in sec.get("fields", []):
            if field["key"] not in keys:
                errors.append("%s: field %s missing in schema" % (sid, field["key"]))
            requires = field.get("requires")
            if requires and requires not in known_capabilities:
                errors.append("%s: field %s requires unknown capability %s" % (sid, field["key"], requires))
        for column in sec.get("columns", []):
            if column not in keys:
                warnings.append("%s: column %s not defined in fields" % (sid, column))

    section_map = catalog.get("sectionMap", {})
    for sid, sec in by_id.items():
        if sid in section_map and section_map[sid].get("fields") != sec.get("fields"):
            errors.append("%s: sectionMap fields differ from sections" % sid)

    # ros-caps.js 内联 FIELD_RULES 必须与 capabilities.json 的 fieldRules 一致，
    # 否则前端过滤规则与真值源漂移。
    js_path = os.path.join(ROOT, "data", "public", "ros-caps.js")
    if os.path.exists(js_path):
        with open(js_path, "r", encoding="utf-8") as fh:
            js_text = fh.read()
        m = re.search(r"var\s+FIELD_RULES\s*=\s*(\[[\s\S]*?\]);", js_text)
        if not m:
            errors.append("ros-caps.js: FIELD_RULES block not found")
        else:
            try:
                js_rules = json.loads(m.group(1))
            except ValueError as exc:
                errors.append("ros-caps.js: FIELD_RULES is not valid JSON: %s" % exc)
            else:
                canonical = lambda rs: sorted(
                    [
                        (
                            r.get("capability"),
                            r.get("introducedIn"),
                            tuple(sorted(r.get("sections", []))),
                            tuple(sorted(r.get("fields", []))),
                        )
                        for r in rs
                    ],
                    key=lambda x: str(x),
                )
                if canonical(js_rules) != canonical(caps_doc.get("fieldRules", [])):
                    errors.append("ros-caps.js: FIELD_RULES differ from capabilities.json fieldRules")
    else:
        errors.append("ros-caps.js missing")

    if os.path.exists(V6):
        v6 = load(V6)
        if v6.get("meta", {}).get("status") == "not-probed":
            warnings.append("v6 schema not probed; checks use v7 only")
        else:
            v6secs = v6.get("sections", {})
            for sid, entry in v6secs.items():
                if sid not in schema:
                    errors.append("v6: section %s missing in v7 schema" % sid)
                elif entry.get("path") != schema[sid].get("path"):
                    errors.append("v6: path mismatch %s" % sid)
            # verify fieldRules' v7-only fields are indeed absent from v6
            for rule in caps_doc.get("fieldRules", []):
                if rule.get("introducedIn", 0) > 6:
                    for sid in rule.get("sections", []):
                        if sid in v6secs:
                            for key in rule.get("fields", []):
                                if key in v6secs[sid].get("fields", {}):
                                    errors.append("v6: rule conflict %s.%s present in v6" % (sid, key))
            print("v6 schema: %d sections verified" % len(v6secs))
    else:
        warnings.append("v6 schema missing")

    print("schema check: %d sections, %d errors, %d warnings" % (checked, len(errors), len(warnings)))
    for item in errors:
        print("  ERROR " + item)
    for item in warnings:
        print("  WARN  " + item)
    return 1 if errors else 0


def load_snapshot(path):
    """Accept both the new {meta, sections} format and the legacy flat list."""
    doc = load(path)
    if isinstance(doc, list):
        return doc, {}
    return doc.get("sections", []), doc.get("meta", {})


def diff(version, snapshot_path):
    path = snapshot_path or os.path.join(SNAP_DIR, "v%s-latest.json" % version)
    if not os.path.exists(path):
        print("ERROR: snapshot not found: %s" % path, file=sys.stderr)
        print("       create one with: python3 tools/ros_probe.py --version %s" % version, file=sys.stderr)
        return 2
    rows, meta = load_snapshot(path)
    catalog = load(CATALOG)
    by_id = {s["id"]: s for s in catalog["sections"]}

    real_only_total = 0
    cat_only_total = 0
    empty_sections = 0
    bad_sections = 0
    print("=== schema diff: catalog vs v%s snapshot ===" % version)
    if meta:
        print("snapshot: %s (mode=%s, ok=%s/%s)" % (
            meta.get("probedAt", "?"), meta.get("mode", "?"),
            meta.get("okCount", "?"), meta.get("sectionCount", "?")))

    for r in rows:
        sid = r.get("sid")
        sec = by_id.get(sid)
        if not sec:
            print("\n--- %s: NOT IN CATALOG (path=%s) ---" % (sid, r.get("path")))
            real_only_total += len([k for k in r.get("keys", []) if k != ".id"])
            continue
        if not r.get("ok"):
            bad_sections += 1
            print("\n--- %s: probe FAILED: %s ---" % (sid, r.get("error", "?")))
            continue
        if r.get("count", 0) == 0 or not r.get("keys"):
            empty_sections += 1
            continue  # empty table -> no keys, cannot infer fields

        cat_keys = set(f["key"] for f in sec.get("fields", []) if f["key"] != ".id")
        real_keys = set(k for k in r.get("keys", []) if k != ".id")
        real_only = sorted(real_keys - cat_keys)
        cat_only = sorted(cat_keys - real_keys)
        if r.get("path") and sec.get("path") and r["path"] != sec["path"]:
            print("\n--- %s: PATH DIFF catalog=%s snapshot=%s ---" % (sid, sec["path"], r["path"]))
        if real_only or cat_only:
            print("\n--- %s (rows=%s) ---" % (sid, r.get("count")))
            if real_only:
                print("  REAL-ONLY   (in router, missing in catalog): " + ", ".join(real_only))
                real_only_total += len(real_only)
            if cat_only:
                print("  CATALOG-ONLY (in catalog, not returned):     " + ", ".join(cat_only))
                cat_only_total += len(cat_only)

    print("\nsummary: REAL-ONLY=%d  CATALOG-ONLY=%d  empty=%d  failed=%d" % (
        real_only_total, cat_only_total, empty_sections, bad_sections))
    print("note: CATALOG-ONLY may be write-only, computed, default, or v6/v7 specific - review before removing.")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["gen", "check", "diff"])
    parser.add_argument("--version", default="7", help="RouterOS major version for diff (default: 7)")
    parser.add_argument("--snapshot", default="", help="snapshot path for diff (default: snapshots/v<version>-latest.json)")
    args = parser.parse_args()
    if args.command == "gen":
        return generate()
    if args.command == "diff":
        return diff(args.version, args.snapshot)
    return check()


if __name__ == "__main__":
    sys.exit(main())
