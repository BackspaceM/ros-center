/* ============================================================
 * ros-caps.js — RouterOS 版本能力过滤（离线兜底，保守，零误伤）
 * ------------------------------------------------------------
 * 正常情况下后端 /api/schema?version= 已按设备主版本下发裁剪后的
 * 目录并附带 _compat 元信息；本脚本仅在后端未打包 capabilities.json
 * 或返回原始目录时接管过滤，保证旧镜像/离线部署行为一致。
 * 目标：按当前连接的 RouterOS 主版本，隐藏该版本不存在的字段。
 *
 * 设计原则：
 *   1. 只隐藏有确凿依据的字段（FIELD_RULES 与 data/ros-schema/capabilities.json
 *      的 fieldRules 保持一致，由 tools/ros_schema.py check 校验）。
 *   2. 未标注字段一律保留；规则来自 ROS 6.49.22 / 7.25.2 全量写探查实测。
 *   3. 幂等：缓存每个 section 的原始 fields，重复 apply 不会累积丢失。
 *   4. 版本未知 / 解析失败时不过滤任何字段（保守回退）。
 *
 * 暴露：window.RosCaps = { majorOf, currentMajor, apply, hiddenSummary }
 * ============================================================ */
(function () {
  'use strict';

  /* 与 capabilities.json 的 fieldRules 同步；改动须同步更新两处并通过校验脚本。
     保持为合法 JSON（键带双引号、无尾逗号），tools/ros_schema.py check 会提取比对。 */
  var FIELD_RULES = [
    {"capability": "v7-fields", "fields": ["comment", "vrf"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["interfaces"]},
    {"capability": "v7-fields", "fields": ["vrf"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["ipAddresses"]},
    {"capability": "v7-fields", "fields": ["auto-link-local", "vrf"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["ipv6Addresses"]},
    {"capability": "v7-fields", "fields": ["add-dns-entries-suffix", "address-lists", "comment", "use-reconfigure"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["dhcpServers"]},
    {"capability": "v7-fields", "fields": ["agent-circuit-id", "agent-remote-id", "host-name", "routes"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["dhcpLeases"]},
    {"capability": "v7-fields", "fields": ["comment", "force"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["dhcpOptions"]},
    {"capability": "v7-fields", "fields": ["address-list-extra-time", "doh-max-concurrent-queries", "doh-max-server-connections", "doh-timeout", "mdns-repeat-ifaces", "vrf"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["dns"]},
    {"capability": "v7-fields", "fields": ["routing-table"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["routes"]},
    {"capability": "v7-fields", "fields": ["comment", "vrf"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["arp"]},
    {"capability": "v7-fields", "fields": ["comment", "port", "protocol"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["servicePorts"]},
    {"capability": "v7-fields", "fields": ["connection-nat-state"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["firewall6Filter"]},
    {"capability": "v7-fields", "fields": ["comment", "port", "protocol"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["servicePorts6"]},
    {"capability": "v7-fields", "fields": ["disabled", "enable-tun-ipv6", "ipv6-prefix-len", "name", "protocol", "push-routes", "push-routes-ipv6", "redirect-gateway", "reneg-sec", "tls-version", "tun-server-ipv6", "user-auth-method", "vrf"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["ovpnServers"]},
    {"capability": "v7-fields", "fields": ["ciphers"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["sstpServers"]},
    {"capability": "v7-fields", "fields": ["protocol", "route-nopull", "tls-version"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["ovpnClients"]},
    {"capability": "v7-fields", "fields": ["add-sni", "ciphers", "port", "proxy-port"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["sstpClients"]},
    {"capability": "v7-fields", "fields": ["l2tp-proto-version", "l2tpv3-digest-hash", "random-source-port"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["l2tpClients"]},
    {"capability": "v7-fields", "fields": ["accept-proto-version", "accept-pseudowire-type", "l2tpv3-circuit-id", "l2tpv3-cookie-length", "l2tpv3-digest-hash"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["l2tpServers"]},
    {"capability": "v7-fields", "fields": ["freq-drift", "servers", "vrf"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["ntp"]},
    {"capability": "v7-fields", "fields": ["back-to-home-vpn", "public-address"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["cloud"]},
    {"capability": "v7-fields", "fields": ["password"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["users"]},
    {"capability": "v7-fields", "fields": ["available-from", "comment", "max-sessions", "proto", "vrf"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["services"]},
    {"capability": "v7-fields", "fields": ["last-started"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["scripts"]},
    {"capability": "v7-fields", "fields": ["enabled"], "introducedIn": 7, "note": "Fields absent on ROS v6 (6.49.22 write probe).", "sections": ["systemPackage"]},
    {"capability": "v7-sections", "fields": [], "hideSection": true, "introducedIn": 7, "note": "Paths do not exist on ROS v6 (6.49.22 probe).", "sections": ["capsmanCtl", "vethIfaces", "wgPeers", "wifi", "wifiCap", "wifiConfig", "wifiProv", "wifiReg", "wifiRemote", "wireguard", "wirelessSec"]},
    {"capability": "v7-fields", "introducedIn": 7, "sections": ["firewallMangle", "firewall6Mangle"], "fields": ["sniff-target-port"], "note": "Fields absent on ROS v6 (6.49.22 write probe)."}
  ];

  /* 缓存原始 fields 数组：key 是 section 对象本身（WeakMap 随对象回收自动失效） */
  var originalFields = new WeakMap();
  var originalSections = null;
  var lastHidden = [];
  var lastHiddenSections = [];

  function majorOf(version) {
    var m = String(version == null ? '' : version).match(/(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  }

  function currentMajor() {
    try {
      var st = window.state || {};
      var list = st.devices || [];
      var id = st.deviceId;
      var dev = null;
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].id === id) { dev = list[i]; break; }
      }
      if (!dev) {
        for (var j = 0; j < list.length; j++) {
          if (list[j] && list[j].enabled !== false) { dev = list[j]; break; }
        }
      }
      if (!dev) return 0;
      var status = dev.status || {};
      return majorOf(status.version || dev.version);
    } catch (e) {
      return 0;
    }
  }

  /* 计算某个主版本下被排除的字段集合：sectionId -> Set(fieldKey) */
  function excludedFor(major) {
    var out = {};
    if (!major) return out;
    for (var i = 0; i < FIELD_RULES.length; i++) {
      var rule = FIELD_RULES[i];
      if (major >= (rule.introducedIn || 0)) continue;
      for (var s = 0; s < (rule.sections || []).length; s++) {
        var sid = rule.sections[s];
        if (!out[sid]) out[sid] = {};
        for (var f = 0; f < (rule.fields || []).length; f++) {
          out[sid][rule.fields[f]] = rule.capability;
        }
      }
    }
    return out;
  }

  /* 计算某主版本下被隐藏的整个 section 集合 */
  function hiddenSectionsFor(major) {
    var out = {};
    if (!major) return out;
    for (var i = 0; i < FIELD_RULES.length; i++) {
      var rule = FIELD_RULES[i];
      if (!rule.hideSection || major >= (rule.introducedIn || 0)) continue;
      for (var s = 0; s < (rule.sections || []).length; s++) {
        out[rule.sections[s]] = rule.capability;
      }
    }
    return out;
  }

  /* 对 state.schema.sections 应用过滤（幂等、可逆）。
     关键：始终基于缓存的原始字段/原始 sections 重算，因此版本回退（v6→v7）
     或版本未知时会恢复此前隐藏的字段与 section，不会累积丢失。 */
  function apply() {
    lastHidden = [];
    lastHiddenSections = [];
    var schema = (window.state || {}).schema;
    if (!schema || !Array.isArray(schema.sections)) return lastHidden;
    var major = currentMajor();
    var excluded = excludedFor(major); // major=0（未知）时为空 -> 全部恢复
    var hideSec = hiddenSectionsFor(major);

    /* 先恢复完整 sections 列表（若之前被隐藏过），再按当前版本过滤 */
    if (originalSections && originalSections.schema === schema) {
      schema.sections = originalSections.list.slice();
    } else {
      originalSections = { schema: schema, list: schema.sections.slice() };
    }

    for (var i = 0; i < schema.sections.length; i++) {
      var sec = schema.sections[i];
      var fields = Array.isArray(sec.fields) ? sec.fields : [];
      /* 仅在首次见到该 section 时缓存原始字段；refreshAccess 重新 fetch 后
         是新对象，WeakMap 自动失效并重新缓存，逻辑天然正确。 */
      if (!originalFields.has(sec)) originalFields.set(sec, fields.slice());
      var full = originalFields.get(sec);
      var dropSet = excluded[sec.id] || {};
      var hasDrop = false;
      for (var d in dropSet) { if (Object.prototype.hasOwnProperty.call(dropSet, d)) { hasDrop = true; break; } }
      if (!hasDrop) {
        // 无排除项：确保恢复到原始字段（设备从 v6 切回 v7 时走这里）
        if (sec.fields !== full) sec.fields = full.slice();
        continue;
      }
      var kept = [];
      for (var k = 0; k < full.length; k++) {
        var field = full[k];
        var key = field && field.key;
        if (key && dropSet[key]) {
          lastHidden.push({ section: sec.id, field: key, capability: dropSet[key] });
        } else {
          kept.push(field);
        }
      }
      sec.fields = kept;
    }

    /* 隐藏 v6 不存在的整个 section（如 wifi/wireguard），切回 v7 自动恢复 */
    var hideKeys = Object.keys(hideSec);
    if (hideKeys.length) {
      var keptSections = [];
      for (var m = 0; m < schema.sections.length; m++) {
        var s = schema.sections[m];
        if (hideSec[s.id]) {
          lastHiddenSections.push({ section: s.id, capability: hideSec[s.id] });
        } else {
          keptSections.push(s);
        }
      }
      schema.sections = keptSections;
    }
    return lastHidden;
  }

  function hiddenSummary() {
    return lastHidden.slice();
  }

  function hiddenSections() {
    return lastHiddenSections.slice();
  }

  window.RosCaps = {
    majorOf: majorOf,
    currentMajor: currentMajor,
    excludedFor: excludedFor,
    hiddenSectionsFor: hiddenSectionsFor,
    apply: apply,
    hiddenSummary: hiddenSummary,
    hiddenSections: hiddenSections,
    FIELD_RULES: FIELD_RULES
  };
})();
