'use strict';
/* 网络拓扑独立页
   - 层级完全由 parent 关系推导（根之上还能挂上级设备），同层按 IP 升序自动排列
   - 旁路设备由用户在「层级关系」里选：显示在目标设备左右下方、纵向略低，用琥珀点线相连，不占独立层级
   - 上下 / 左右两种布局；上下时上级在上、下级在下；左右时上级在左、下级在右
   - 滚轮缩放、拖拽平移、透明画布；节点位置全自动、不可拖动，改层级请编辑「层级关系」
   - 设备以 DHCP 租约为准：没有租约的设备不显示（根路由器除外）；连线用贝塞尔曲线直连父子两端
   - 双击设备 = 编辑该设备本身（同 id 覆盖，绝不会新增副本）
   - 点击设备只选中并显示实时上下行速率；流量走向由链路动画线条呈现 */
(function () {
  const TYPES = ['router', 'switch', 'ap', 'nas', 'dns', 'proxy', 'client', 'other'];
  const TYPE_ZH = { router: '路由器', switch: '交换机', ap: '无线 AP', nas: 'NAS / 存储', dns: 'DNS 服务器', proxy: '代理服务器', client: '终端', other: '其它' };
  const TYPE_EN = { router: 'Router', switch: 'Switch', ap: 'Access point', nas: 'NAS / storage', dns: 'DNS server', proxy: 'Proxy server', client: 'Client', other: 'Other' };
  const TYPE_ICON = { router: 'i-gauge', switch: 'i-layers', ap: 'i-wifi', nas: 'i-device', dns: 'i-globe', proxy: 'i-conn', client: 'i-users', other: 'i-nodes' };
  const IPV4_TEST = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
  /* 紧凑三段式：icon（最早 26px，等比略放大到 32px）| 名称/IP/MAC | 实时速率/空闲 */
  const NODE_W = 208, NODE_H = 62, ICON_W = 40, ICON_SZ = 32, RATE_W = 64, GAP = 32;
  let data = null, loading = false, iconUrl = '', iconLib = [], iconLabel = '';
  let direction = 'tb';
  let zoom = 1, panX = 0, panY = 0, baseW = 1000, baseH = 600;
  let topoFilter = 'all', topoTab = 'map';
  let selectedId = null, panDrag = null, rates = new Map(), ipRates = new Map(), rateTimer = null;
  let syncIpAllSwitch = () => {};  // 由 renderTopologyPage 注入，数据变更后同步「全部按 IP 测速」开关
  let leaseRows = [], leaseByMac = new Map(), leaseByIp = new Map(), leaseNodeIds = new Set();
  let leaseTimer = null, leaseBusy = false, leaseAt = 0, leaseError = '';
  let layoutStageW = 0, layoutResizeTimer = null;
  let quality = null, qualityAt = 0, qualityBusy = false, qualityTimer = null, qualityDevice = '';
  const QUALITY_TTL_MS = 45000;

  const typeLabel = (tp) => L(TYPE_ZH[tp] || TYPE_ZH.other, TYPE_EN[tp] || TYPE_EN.other);
  const currentDeviceId = () => (($('deviceSelect') && $('deviceSelect').value) || state.deviceId || '');
  /* 拓扑速率统一用字节单位（B/s、KB/s、MB/s、GB/s），与 BT 客户端口径一致 */
  const fmtRate = (b) => { const r = fmtBytesRate(b); return r.v + r.u; };

  /* ---------- 链路类型 / 链路质量设置（设计稿复刻） ----------
     linkType 随 nodes 一起 POST 到 /api/topology。
     注意：后端 clean() 会丢弃未知字段，所以同时按设备把 linkType 存进 localStorage 作回退：
     读取时节点字段优先，其次是本地映射，最后才按设备类型推断。 */
  const LINK_LOCAL_KEY = () => 'rosCenter.topologyLinkTypes.' + currentDeviceId();
  const LINK_TYPES = ['physical', 'wireless', 'bypass'];
  const linkTypeLabel = (v) => v === 'wireless'
    ? L('无线链路', 'Wireless') : v === 'bypass'
    ? L('旁路链路', 'Bypass link') : L('物理链路', 'Physical');
  function readLocalMap(key) {
    try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; }
  }
  function saveLocalMap(key, list, field) {
    const m = readLocalMap(key);
    (list || []).forEach((n) => { if (n && n[field]) m[n.id] = n[field]; });
    try { localStorage.setItem(key, JSON.stringify(m)); } catch (e) {}
  }
  function linkTypeOf(n, parent) {
    if (!n) return 'physical';
    /* 旁路上行链路固定为旁路样式（与「网关指向旁路」语义一致） */
    if (n.bypass) return 'bypass';
    /* 显式链路类型优先，其次本地映射，最后按设备类型推断 */
    if (LINK_TYPES.includes(n.linkType)) return n.linkType;
    const saved = readLocalMap(LINK_LOCAL_KEY())[n.id];
    if (LINK_TYPES.includes(saved)) return saved;
    return (n.type === 'ap' || n.type === 'client') ? 'wireless' : 'physical';
  }
  /* 拓扑链路质量：全站唯一配置入口。仪表盘探测目标（1 个）单独存仪表盘键，拓扑检测目标（2 个）存拓扑键；
     两类目标合并后全量写入 RouterOS /tool/netwatch（按地址去重）。阈值存共用键。 */
  const TOPO_Q_KEY = () => 'rosCenter.topologyQuality.' + currentDeviceId();
  const QUALITY_TH_KEY = () => 'rosCenter.qualityThresholds.' + currentDeviceId();
  /* 仪表盘探测目标：与 views.js 的 QUALITY_KEY 同键，仪表盘系统状态卡据此取数 */
  const DASH_Q_KEY = () => 'rosCenter.qualityTargets.' + currentDeviceId();
  /* 旧路由页入口的目标：仅用于一次性迁移到拓扑键，之后只读不再写 */
  const LEGACY_NH_KEY = () => 'rosCenter.routeNextHop.' + currentDeviceId();
  const QUALITY_HOST_RE = /^[a-zA-Z0-9_.:-]+$/;
  function qualityIvOpts() { return [
    { value: '10s', label: L('10 秒', '10 s') },
    { value: '30s', label: L('30 秒', '30 s') },
    { value: '1m', label: L('60 秒', '60 s') },
    { value: '5m', label: L('5 分钟', '5 min') },
  ]; }
  /* 一次性迁移：拓扑键还没有目标时，把旧路由页入口保存的目标迁移过来写回拓扑键。
     仪表盘探测目标保持独立（读仪表盘旧键），不并入拓扑目标；旧路由页键之后只读不再写。 */
  function legacyNhTargets() {
    let p = null;
    try { p = JSON.parse(localStorage.getItem(LEGACY_NH_KEY())); } catch (e) {}
    const list = Array.isArray(p) ? p : (p && Array.isArray(p.targets) ? p.targets : []);
    const out = [], seen = new Set();
    list.forEach((t) => {
      const host = String((t && t.host) || '').trim();
      if (!host || seen.has(host)) return;
      seen.add(host);
      out.push({ host, label: String((t && t.label) || '').trim() });
    });
    return out.slice(0, 2);
  }
  function migrateLegacyQuality() {
    let p = null;
    try { p = JSON.parse(localStorage.getItem(TOPO_Q_KEY())); } catch (e) {}
    const saved = (Array.isArray(p) ? p : (p && p.targets) || [])
      .map((t) => String((t && t.host) || '').trim()).filter(Boolean);
    if (saved.length) return; // 已有拓扑配置，不覆盖
    const legacy = legacyNhTargets();
    if (!legacy.length) return;
    let iv = '1m';
    [p, (() => { try { return JSON.parse(localStorage.getItem(LEGACY_NH_KEY())); } catch (e) { return null; } })()]
      .forEach((o) => { if (o && !Array.isArray(o) && o.interval) iv = o.interval; });
    try { localStorage.setItem(TOPO_Q_KEY(), JSON.stringify({ interval: iv, targets: legacy })); } catch (e) {}
  }
  function dashQualityHost() {
    let p = null;
    try { p = JSON.parse(localStorage.getItem(DASH_Q_KEY())); } catch (e) {}
    const list = Array.isArray(p) ? p : (p && Array.isArray(p.targets) ? p.targets : []);
    return String((list[0] && list[0].host) || '').trim();
  }
  function topoQualityPrefs() {
    migrateLegacyQuality();
    let warn = 180, critical = 260, interval = '1m', targets = [], dash = '';
    try {
      const th = JSON.parse(localStorage.getItem(QUALITY_TH_KEY()));
      if (th) {
        if (Number(th.warn) > 0) warn = Number(th.warn);
        if (Number(th.critical) > 0) critical = Number(th.critical);
      }
    } catch (e) {}
    try {
      const p = JSON.parse(localStorage.getItem(TOPO_Q_KEY()));
      if (p) {
        if (p.interval) interval = p.interval;
        targets = (Array.isArray(p) ? p : (p.targets || []))
          .map((t) => ({ host: String((t && t.host) || '').trim(), label: String((t && t.label) || '').trim() }))
          .filter((t) => t.host).slice(0, 2);
      }
    } catch (e) {}
    dash = dashQualityHost();
    return { warn, critical, interval, targets, dash };
  }
  /* 三类目标合并写入 Netwatch：仪表盘目标无备注、拓扑目标带备注；按 host 去重，仪表盘优先 */
  function allQualityTargets(prefs) {
    const out = [], seen = new Set();
    const add = (host, label) => {
      const h = String(host || '').trim();
      if (!h || seen.has(h)) return;
      seen.add(h);
      out.push({ host: h, label: String(label || '').trim() });
    };
    add(prefs.dash, '');
    (prefs.targets || []).forEach((t) => add(t.host, t.label));
    return out;
  }
  /* 拓扑页是唯一配置源：查询参数带上仪表盘目标 + 本页 2 个检测目标，与 Netwatch 写入口径一致 */
  function qualityTargetQuery() {
    return allQualityTargets(topoQualityPrefs())
      .map((r) => encodeURIComponent(r.host + '|' + (r.label || r.host))).join(',');
  }
  const INTERVAL_ZH = { '5s': '5 秒', '10s': '10 秒', '30s': '30 秒', '1m': '60 秒', '5m': '5 分钟' };
  function openQualitySettings() {
    if (!window.UI || typeof UI.openForm !== 'function') {
      toast(L('链路质量设置暂不可用', 'Quality settings unavailable'), 'err');
      return;
    }
    if (state.authRole === 'read') { toast(L('只读账户无法修改链路质量配置', 'Read-only account'), 'err'); return; }
    const qs = topoQualityPrefs();
    const rows = [0, 1].map((i) => qs.targets[i] || { host: '', label: '' });
    const fields = [
      { key: 'warn', label: L('延迟告警（ms）', 'Latency warning (ms)'), type: 'number', value: String(qs.warn), required: true },
      { key: 'critical', label: L('严重阈值（ms）', 'Critical threshold (ms)'), type: 'number', value: String(qs.critical), required: true },
      { key: 'interval', label: L('检测间隔', 'Probe interval'), type: 'select', value: qs.interval, options: qualityIvOpts() },
      { key: 'dash', label: L('仪表盘探测目标', 'Dashboard probe target'), type: 'text', value: qs.dash, placeholder: L('IP 地址或域名', 'IP address or hostname') },
    ];
    rows.forEach((r, i) => {
      fields.push({ key: 't' + (i + 1), label: L(`检测目标 ${i + 1}`, `Target ${i + 1}`), type: 'text', value: r.host, placeholder: L('IP 地址或域名', 'IP address or hostname') });
      fields.push({ key: 'n' + (i + 1), label: L(`备注 ${i + 1}（RouterOS comment）`, `Note ${i + 1} (RouterOS comment)`), type: 'text', value: r.label, placeholder: L('备注名称', 'Note') });
    });
    UI.openForm({
      title: L('链路质量配置', 'Link quality settings'),
      sub: L('网络拓扑 · 仪表盘 1 个 + 检测目标 2 个（全站统一配置）', 'Topology · 1 dashboard + 2 probe targets (site-wide)'),
      submitLabel: L('保存配置', 'Save'),
      note: L('全站探测目标统一在此配置；仪表盘目标单独显示，两个检测目标的备注写入 RouterOS /tool/netwatch 的 comment 字段。相同地址只同步一条。',
        'All probe targets are configured here. The dashboard target is shown separately. Notes of the two probe targets are stored in the RouterOS /tool/netwatch comment field; duplicate addresses are synced once.'),
      fields,
      onSubmit: async (values, m) => {
        const warn = Number(values.warn), critical = Number(values.critical);
        if (!Number.isFinite(warn) || warn <= 0 || !Number.isFinite(critical) || critical <= 0) {
          UI.toast(L('阈值需为正数', 'Thresholds must be positive'), 'warn'); return;
        }
        const dash = String(values.dash || '').trim();
        if (dash && !QUALITY_HOST_RE.test(dash)) {
          UI.toast(L('仪表盘探测目标格式不正确：', 'Invalid dashboard target: ') + dash, 'warn'); return;
        }
        const targets = [], seen = new Set(), bad = [];
        if (dash) seen.add(dash);
        for (let i = 1; i <= 2; i++) {
          const host = String(values['t' + i] || '').trim();
          if (!host) continue;
          if (!QUALITY_HOST_RE.test(host)) { bad.push(host); continue; }
          if (seen.has(host)) { UI.toast(L('探测目标不能重复：', 'Duplicate target: ') + host, 'warn'); return; }
          seen.add(host);
          targets.push({ host, label: String(values['n' + i] || '').trim().slice(0, 100) });
        }
        if (bad.length) { UI.toast(L('检测目标格式不正确：', 'Invalid target: ') + bad[0], 'warn'); return; }
        if (!dash && !targets.length) { UI.toast(L('请至少填写一个探测目标', 'Enter at least one target'), 'warn'); return; }
        const interval = values.interval || qs.interval || '1m';
        const allTargets = allQualityTargets({ dash, targets });
        const btn = m.querySelector('.ui-btn.primary');
        if (btn) { btn.disabled = true; btn.textContent = L('保存中…', 'Saving…'); }
        try {
          await api('/api/link-quality/netwatch', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targets: allTargets, interval }),
          });
          localStorage.setItem(QUALITY_TH_KEY(), JSON.stringify({ warn, critical }));
          localStorage.setItem(TOPO_Q_KEY(), JSON.stringify({ interval, targets }));
          /* 仪表盘探测目标写回仪表盘读取的键，保持 mode=netwatch；3 个目标共用一份 Netwatch */
          localStorage.setItem(DASH_Q_KEY(), JSON.stringify({
            mode: 'netwatch', interval, enabled: true,
            targets: dash ? [{ host: dash, label: '' }] : [],
          }));
          quality = null; qualityAt = 0;
          UI.closeModal();
          renderQualityRail();
          refreshQuality(true);
          toast(L('链路质量配置已保存', 'Link quality settings saved'), 'ok');
        } catch (e) {
          if (btn) { btn.disabled = false; btn.textContent = L('保存配置', 'Save'); }
          toast(e.message, 'err');
        }
      },
    });
  }
  /* 右栏只展示拓扑配置的 2 个目标，平均值与条形图口径一致 */
  function railQualityRows() {
    const all = qualityTargets();
    const topoHosts = topoQualityPrefs().targets.map((t) => t.host);
    if (!topoHosts.length) return all.slice(0, 2);
    const byHost = new Map(all.map((r) => [r.host, r]));
    return topoHosts.map((h) => byHost.get(h)).filter(Boolean).slice(0, 2);
  }
  /* 节点名可用宽度约 88px（11px 字号），按中英文字宽裁剪并加省略号 */
  const fitNodeName = (v) => {
    const s = String(v || '').trim();
    let out = '', w = 0;
    for (const ch of s) {
      const cw = /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 11 : 6.6;
      if (w + cw > 88) return out + '…';
      out += ch; w += cw;
    }
    return out;
  };

  function topoKpiCard(o) {
    const dot = o.dot ? `<span class="dot is-${esc(o.dot)}"></span>` : '';
    const state = o.state ? `<span class="status">${dot}${esc(o.state)}</span>` : '';
    const foot = (o.foot || []).map((x) => `<span>${esc(x)}</span>`).join('');
    return `<article class="card kpi" id="${esc(o.id || '')}">
      <div class="kpi-top"><span class="kpi-ico ${esc(o.color || 'blue')}"><svg class="i"><use href="#i-${esc(o.icon || 'nodes')}"/></svg></span>${esc(o.label)}</div>
      <div class="kpi-main"><div class="kpi-num">${esc(o.num)}${o.unit ? `<span class="u">${esc(o.unit)}</span>` : ''}</div>${state}</div>
      <div class="kpi-foot">${foot}</div>
    </article>`;
  }

  const qualityTargets = () => ((quality && quality.rows) || []).filter((r) => r && r.host);
  const qualityNum = (v) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const qualityLatency = () => {
    const avgs = railQualityRows().map((r) => qualityNum(r.avg)).filter((v) => v != null);
    return avgs.length ? avgs.reduce((a, b) => a + b, 0) / avgs.length : null;
  };
  const qualityNums = (key) => railQualityRows().map((r) => qualityNum(r[key])).filter((v) => v != null);
  const qualityAvg = (key) => {
    const arr = qualityNums(key);
    return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  };
  /* 与 dash-v2.js「系统状态」卡链路质量使用同一份 /api/link-quality(netwatch) 数据，
     显示口径也保持一致：微秒级延迟，不再单独配置探测目标。 */
  const qLatencyText = (r) => {
    const ms = qualityNum(r.avg);
    if (ms == null) return '—';
    if (ms > 0 && ms < 1) return Math.round(ms * 1000) + ' µs';
    return ms.toFixed(ms < 10 ? 1 : 0) + ' ms';
  };
  function parseSeenSec(v) {
    const s = String(v || '').trim();
    if (!s) return 1e9;
    const m = s.match(/^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i);
    if (!m) return 1e9;
    return (Number(m[1]) || 0) * 604800 + (Number(m[2]) || 0) * 86400 + (Number(m[3]) || 0) * 3600
      + (Number(m[4]) || 0) * 60 + (Number(m[5]) || 0);
  }
  function paintTopoKpis() {
    if (!data) return;
    const stats = leaseStats();
    const links = linkData();
    /* 设备口径与 DHCP 租约一致：根路由器只作为拓扑锚点，不计入设备数 */
    const devNodes = nodes.filter((n) => n.id !== 'root');
    const online = devNodes.filter((n) => { const l = leaseForNode(n); return l && l.status === 'bound'; }).length;
    const waiting = devNodes.filter((n) => { const l = leaseForNode(n); return l && l.status === 'waiting'; }).length;
    const matched = devNodes.filter((n) => !!leaseForNode(n)).length;
    const wireless = links.filter(({ child }) => ['ap', 'client'].includes(child.type)).length;
    const wired = Math.max(0, links.length - wireless);
    const types = new Set(devNodes.map((n) => n.type));
    const pct = devNodes.length ? Math.round(online / devNodes.length * 100) : 0;
    const avg = qualityLatency();
    const jitter = qualityAvg('jitter');
    const loss = qualityAvg('loss');
    const probeRows = qualityTargets().filter((r) => r.state && r.state !== 'unknown');
    const hasBad = probeRows.some((r) => r.state === 'bad');
    const hasWarn = probeRows.some((r) => r.state === 'warn');
    const latencyState = !probeRows.length && avg == null ? { dot: 'muted', text: L('未探测', 'No probe') }
      : hasBad ? { dot: 'red', text: L('有目标离线', 'Target down') }
      : hasWarn ? { dot: 'amber', text: L('轻微波动', 'Minor jitter') }
      : avg == null ? { dot: 'green', text: L('探测正常', 'Probe healthy') }
      : avg <= 30 ? { dot: 'green', text: L('稳定', 'Stable') }
      : avg <= 80 ? { dot: 'amber', text: L('偏高', 'Elevated') } : { dot: 'red', text: L('较慢', 'Slow') };
    const box = $('topoKpis');
    if (!box) return;
    PageRuntime.patch(box, [
      topoKpiCard({ id: 'topoKpiDevices', icon: 'nodes', color: 'blue', label: L('设备总数', 'Devices'),
        num: String(devNodes.length), dot: devNodes.length ? 'green' : 'muted',
        state: L(`${online} 在线`, `${online} online`),
        foot: [L(`${stats.total} 条 DHCP 租约`, `${stats.total} DHCP leases`), L(`${types.size} 类角色`, `${types.size} roles`)] }),
      topoKpiCard({ id: 'topoKpiOnline', icon: 'check', color: 'green', label: L('在线设备', 'Online'),
        num: String(online), dot: online ? 'green' : 'amber',
        state: `${pct}%`,
        foot: [L(`已绑定 ${stats.bound} 条租约`, `${stats.bound} bound leases`), L(`${waiting} 台等待地址`, `${waiting} waiting`)] }),
      topoKpiCard({ id: 'topoKpiLinks', icon: 'conn', color: 'teal', label: L('链路总数', 'Links'),
        num: String(links.length), dot: links.length ? 'green' : 'muted', state: L('自动发现', 'Auto'),
        foot: [L(`有线 ${wired} · 无线 ${wireless}`, `Wired ${wired} · wireless ${wireless}`), L(`${matched} 台已联动`, `${matched} linked`)] }),
      topoKpiCard({ id: 'topoKpiLatency', icon: 'clock', color: 'violet', label: L('平均时延', 'Avg latency'),
        num: avg == null ? '—' : avg.toFixed(avg < 10 ? 1 : 0), unit: avg == null ? '' : 'ms',
        dot: latencyState.dot, state: latencyState.text,
        foot: [avg == null ? (probeRows.length ? L(`${probeRows.length} 个目标 · Netwatch`, `${probeRows.length} targets · Netwatch`) : L('未配置探测目标', 'No probe targets'))
          : L(`抖动 ${jitter == null ? '—' : jitter.toFixed(1)} ms`, `Jitter ${jitter == null ? '—' : jitter.toFixed(1)} ms`),
          avg == null ? L('右侧链路质量配置', 'Configure at right') : L(`丢包 ${loss == null ? '—' : loss.toFixed(1)}%`, `Loss ${loss == null ? '—' : loss.toFixed(1)}%`)] })
    ].join(''));
  }

  window.renderTopologyPage = function renderTopologyPage() {
    const staleKpis = document.getElementById('v2VirtualKpis');
    if (staleKpis) staleKpis.remove();
    PageRuntime.patch($('content'), `    <div class="page-head topo-page-head">
      <div>
        <h1>${esc(L('网络拓扑', 'Network topology'))}</h1>
        <div class="topo-meta" id="topoMeta"><span>${esc(L('正在读取拓扑…', 'Loading topology…'))}</span></div>
      </div>
    </div>
    <div class="kpis v2-vkpis topo-kpis" id="topoKpis">
      ${topoKpiCard({ icon: 'nodes', color: 'blue', label: L('设备总数', 'Devices'), num: '—', state: L('读取中', 'Loading'), foot: [L('自动发现', 'Auto discovery'), '—'] })}
      ${topoKpiCard({ icon: 'check', color: 'green', label: L('在线设备', 'Online'), num: '—', state: L('读取中', 'Loading'), foot: [L('DHCP 在线', 'DHCP online'), '—'] })}
      ${topoKpiCard({ icon: 'conn', color: 'teal', label: L('链路总数', 'Links'), num: '—', state: L('读取中', 'Loading'), foot: [L('物理 / 无线', 'Physical / wireless'), '—'] })}
      ${topoKpiCard({ icon: 'clock', color: 'violet', label: L('平均时延', 'Avg latency'), num: '—', unit: 'ms', state: L('探测中', 'Probing'), foot: [L('Netwatch / ICMP', 'Netwatch / ICMP'), '—'] })}
    </div>
    <div class="topo-grid">
      <section class="card topo-card">
        <div class="card-head topo-card-head">
          <div>
            <h2 class="card-title">${esc(L('实时拓扑', 'Live topology'))}</h2>
            <div class="card-sub">${esc(L('设备随 DHCP 租约自动增删 · 物理与无线链路', 'Devices follow DHCP leases · physical and wireless links'))}</div>
          </div>
          <div class="topo-card-actions">
            ${state.authRole === 'read' ? '' : `<button class="btn btn-sm topo-ipall-btn" type="button" id="topoIpAll" title="${esc(L('点选要为哪些设备开启实时测速', 'Pick which devices to monitor'))}">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h4l3-8 6 16 3-8h4"/></svg>${esc(L('按 IP 测速', 'Monitor by IP'))}<span class="topo-ipall-count" id="topoIpAllCount">0</span>
            </button>`}
            <button class="btn btn-sm" type="button" id="topoRefresh">${esc(L('发现', 'Discover'))}</button>
            <span class="status topo-card-status" id="topoCardStatus"><span class="dot is-green"></span>${esc(L('链路健康', 'Link health'))}</span>
          </div>
        </div>
        <div class="panel-tabs topo-tabs" id="topoTabs" role="tablist">
          <button class="panel-tab on" type="button" role="tab" data-topo-tab="map">${esc(L('拓扑图', 'Topology'))}<span class="pt-count" id="topoTabMapCount">0</span></button>
          <button class="panel-tab" type="button" role="tab" data-topo-tab="links">${esc(L('链路列表', 'Link list'))}<span class="pt-count" id="topoTabLinkCount">0</span></button>
        </div>
        <div class="topo-tab-panel on" data-topo-panel="map">
          <div class="toolbar topo-toolbar">
            <div class="topo-zoom-dock" role="group" aria-label="${esc(L('视图控制', 'View controls'))}">
              <button class="topo-ctrl" id="topoZoomOut" type="button" title="${esc(L('缩小', 'Zoom out'))}">−</button>
              <span class="topo-zoom" id="topoZoomLabel">100%</span>
              <button class="topo-ctrl" id="topoZoomIn" type="button" title="${esc(L('放大', 'Zoom in'))}">+</button>
              <button class="topo-ctrl" id="topoFit" type="button" title="${esc(L('适应视图', 'Fit view'))}">⤢</button>
              <span class="topo-ctrl-sep"></span>
              <button class="topo-ctrl topo-dir" id="topoDir" type="button" title="${esc(L('切换上下 / 左右视图', 'Switch vertical / horizontal view'))}">${direction === 'tb' ? '↕ ' + esc(L('上下', 'Vertical')) : '↔ ' + esc(L('左右', 'Horizontal'))}</button>
            </div>
            <span class="toolbar-note" id="topoRefreshNote">${esc(L('租约 12 秒同步', 'Leases refresh 12s'))}</span>
          </div>
          <div class="topo-canvas-wrap">
            <div class="topo-stage" id="topoStage"><div class="topo-empty">${esc(L('正在加载拓扑…', 'Loading topology…'))}</div></div>
            <span class="topo-swipe-hint" id="topoSwipeHint" hidden>${esc(L('← 左右滑动查看完整拓扑 →', '← Swipe to explore →'))}</span>
          </div>
          <div class="topo-foot">
            <div class="topo-legend" id="topoLegend"></div>
          </div>
        </div>
        <div class="topo-tab-panel" data-topo-panel="links">
          <div class="table-scroll topo-link-scroll">
            <table class="topo-link-table">
              <thead><tr><th>${esc(L('链路', 'Link'))}</th><th>${esc(L('端点 / 类型', 'Endpoint / type'))}</th><th class="r">${esc(L('实时速率', 'Live rate'))}</th><th>${esc(L('DHCP', 'DHCP'))}</th><th></th></tr></thead>
              <tbody id="topoLinkRows"><tr class="topo-link-empty-row"><td colspan="5" class="topo-link-empty">${esc(L('正在读取链路…', 'Loading links…'))}</td></tr></tbody>
            </table>
          </div>
          <div class="table-foot topo-link-foot"><span id="topoLinkFoot">—</span><span class="mono">${esc(L('自动推导 · 12 秒', 'Auto-derived · 12s'))}</span></div>
        </div>
      </section>
      <aside class="topo-rail">
        <section class="card topo-rail-card">
          <div class="card-head">
            <div><h2 class="card-title">${esc(L('设备状态', 'Device status'))}</h2><div class="card-sub">${esc(L('按角色分组', 'By role'))}</div></div>
            <span class="badge neutral" id="topoRailDevBadge">—</span>
          </div>
          <div class="rail-body tight" id="topoRailDevices"><div class="topo-rail-empty">${esc(L('正在读取设备…', 'Loading devices…'))}</div></div>
        </section>
        <section class="card topo-rail-card">
          <div class="card-head">
            <div><h2 class="card-title">${esc(L('链路质量', 'Link quality'))}</h2><div class="card-sub">${esc(L('最近 5 分钟探测', 'Last 5 minutes'))}</div></div>
            <span class="badge neutral" id="topoRailQualityBadge">—</span>
          </div>
          <div class="rail-body tight" id="topoRailQuality"><div class="topo-rail-empty">${esc(L('正在读取探测结果…', 'Loading probe results…'))}</div></div>
        </section>
        <section class="card topo-rail-card">
          <div class="card-head">
            <div><h2 class="card-title">${esc(L('最近变更', 'Recent changes'))}</h2><div class="card-sub">${esc(L('来自拓扑发现', 'From topology discovery'))}</div></div>
            <span class="status">${esc(L('自动', 'Auto'))}</span>
          </div>
          <div class="rail-body tight" id="topoRailChanges"><div class="topo-rail-empty">${esc(L('正在读取变更…', 'Loading changes…'))}</div></div>
        </section>
      </aside>
    </div>`);
    $('topoZoomIn').onclick = () => zoomAt(1.08);
    $('topoZoomOut').onclick = () => zoomAt(1 / 1.08);
    $('topoFit').onclick = () => { fitView(); draw(); };
    $('topoDir').onclick = () => {
      direction = direction === 'tb' ? 'lr' : 'tb';
      PageRuntime.patch($('topoDir'), direction === 'tb' ? '↕ ' + esc(L('上下', 'Vertical')) : '↔ ' + esc(L('左右', 'Horizontal')));
      const st = $('topoStage'); if (st) delete st.dataset.centered;
      buildLayout(); fitView(); draw();
    };
    if ($('topoIpAll')) $('topoIpAll').onclick = () => openRatePicker();
    /* 按钮角标显示已开启测速的设备数 */
    syncIpAllSwitch = function () {
      const el = $('topoIpAllCount'); if (!el || !data) return;
      const on = allNodes().filter((n) => n.ipRate && !n.deleted).length;
      el.textContent = String(on);
      el.classList.toggle('zero', on === 0);
    };
    syncIpAllSwitch();
    $('topoRefresh').onclick = () => load(true);
    document.querySelectorAll('#topoTabs [data-topo-tab]').forEach((btn) => {
      btn.onclick = () => showTopoTab(btn.dataset.topoTab);
    });
    const stage = $('topoStage');
    if (data && data.deviceId === currentDeviceId() && stage.dataset.loaded === '1') {
      buildLayout(); fitView(); draw(); syncDhcpChrome(); startLeasePolling(); showTopoTab(topoTab); return;
    }
    load(false);
  };

  function showTopoTab(name) {
    topoTab = name === 'links' ? 'links' : 'map';
    document.querySelectorAll('#topoTabs [data-topo-tab]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.topoTab === topoTab);
      btn.setAttribute('aria-selected', btn.dataset.topoTab === topoTab ? 'true' : 'false');
    });
    document.querySelectorAll('.topo-tab-panel[data-topo-panel]').forEach((panel) => {
      panel.classList.toggle('on', panel.dataset.topoPanel === topoTab);
    });
    if (topoTab === 'links') { /* 链路列表无需额外处理 */ }
    else {
      applyView($('topoStage') && $('topoStage').querySelector('svg'));
      renderLinkTable();
    }
  }

  function linkData() {
    return nodes
      .filter((n) => n.parent && map.has(n.parent))
      .map((child) => ({ child, parent: map.get(child.parent), lease: leaseForNode(child) }));
  }

  function leaseRailState(lease) {
    if (!lease) return 'unmatched';
    return lease.status === 'bound' ? 'bound' : lease.status === 'waiting' ? 'waiting' : 'other';
  }

  function renderLinkTable() {
    const tbody = $('topoLinkRows'); if (!tbody) return;
    const rows = linkData();
    const foot = $('topoLinkFoot');
    if (!rows.length) {
      PageRuntime.patch(tbody, `<tr class="topo-link-empty-row"><td colspan="5" class="topo-link-empty">${esc(L('尚未发现链路，重新发现或添加设备后显示。', 'No links discovered yet. Rediscover or add a device.'))}</td></tr>`);
      if (foot) foot.textContent = L('0 条链路', '0 links');
      return;
    }
    const scrollBox = tbody.closest('.table-scroll');
    const keepTop = scrollBox ? scrollBox.scrollTop : 0;
    const keepLeft = scrollBox ? scrollBox.scrollLeft : 0;
    PageRuntime.patch(tbody, rows.map(({ child, parent, lease }) => {
      const r = effectiveRate(child.id);
      const has = !!(r && (r.rxBps || r.txBps));
      const state = leaseRailState(lease);
      const stateLabel = lease ? leaseStatusLabel(lease.status) : L('未匹配', 'Unmatched');
      const iface = child.parentPort || child.iface || '';
      const ifaceHtml = iface ? `<span class="chain">${esc(iface)}</span>` : `<span>—</span>`;
      return `<tr data-node="${esc(child.id)}">
        <td data-label="${esc(L('链路', 'Link'))}"><div class="topo-link-pair"><b>${esc(parent.name)}</b><span>→</span><b>${esc(child.name)}</b></div></td>
        <td data-label="${esc(L('端点 / 类型', 'Endpoint / type'))}"><div class="topo-link-meta">${ifaceHtml}<small>${esc(typeLabel(parent.type))} → ${esc(typeLabel(child.type))} · ${esc(linkTypeLabel(linkTypeOf(child)))}</small></div></td>
        <td class="r" data-label="${esc(L('实时速率', 'Live rate'))}"><div class="cell-num"><b class="rate-down" data-link-rate="${esc(child.id)}">${has ? '↓ ' + fmtRate(r.rxBps) : '—'}</b><small class="rate-up" data-link-up="${esc(child.id)}">${has ? '↑ ' + fmtRate(r.txBps) : ''}</small></div></td>
        <td data-label="DHCP"><span class="topo-link-status ${state}"><i></i>${esc(stateLabel)}</span></td>
        <td class="topo-link-act"><button class="topo-locate" type="button" aria-label="${esc(L('定位节点', 'Locate node'))}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg></button></td>
      </tr>`;
    }).join(''));
    if (scrollBox) { scrollBox.scrollTop = keepTop; scrollBox.scrollLeft = keepLeft; }
    tbody.querySelectorAll('tr[data-node]').forEach((tr) => {
      tr.onclick = () => {
        showTopoTab('map');
        focusNode(tr.dataset.node);
      };
    });
    if (foot) foot.textContent = L(`显示 ${rows.length} 条链路`, `${rows.length} links`);
  }

  function renderRail(stats) {
    const devNodes = nodes.filter((n) => n.id !== 'root');
    const links = linkData();
    const boundNodes = devNodes.filter((n) => { const l = leaseForNode(n); return l && l.status === 'bound'; }).length;
    const waitingNodes = devNodes.filter((n) => { const l = leaseForNode(n); return l && l.status === 'waiting'; }).length;
    const matchedNodes = devNodes.filter((n) => !!leaseForNode(n)).length;
    const roleRows = ['router', 'switch', 'ap', 'nas', 'client', 'other'].map((type) => ({
      type, count: devNodes.filter((n) => n.type === type).length,
    })).filter((r) => r.count);
    const devBox = $('topoRailDevices');
    if (devBox) {
      /* 状态摘要：像设计稿一样用一句话串联，不再分列，也不加绿色底纹 */
      const unmatchedNodes = Math.max(0, devNodes.length - matchedNodes);
      const notes = ((data && data.discovery) || {}).notes || [];
      const parts = [];
      if (!leaseError) parts.push(L('所有核心链路正常', 'All core links healthy'));
      else parts.push(L('租约刷新失败', 'Lease refresh failed'));
      if (waitingNodes) parts.push(L(`${waitingNodes} 台等待 DHCP 地址`, `${waitingNodes} waiting for DHCP`));
      if (unmatchedNodes) parts.push(L(`${unmatchedNodes} 台未匹配租约`, `${unmatchedNodes} unmatched leases`));
      if (notes.length) parts.push(L('部分自动发现不可用', 'Some discovery APIs unavailable'));
      const statusDot = leaseError ? 'red' : (waitingNodes || unmatchedNodes || notes.length) ? 'amber' : 'green';
      const sep = L('；', '; ');
      PageRuntime.patch(devBox, (roleRows.length
        ? roleRows.map(({ type, count }, i) => `<div class="kv${i === roleRows.length - 1 ? ' kv-group-end' : ''}"><span><i class="topo-type-dot lg-${type}"></i>${esc(typeLabel(type))}</span><b>${count} ${esc(L('台', ''))}</b></div>`).join('')
        : `<div class="topo-rail-empty">${esc(L('尚未发现设备', 'No devices discovered'))}</div>`)
        + `<div class="topo-rail-split"></div>
        <div class="kv"><span>${esc(L('已联动 DHCP', 'DHCP linked'))}</span><b>${matchedNodes} / ${devNodes.length}</b></div>
        <div class="kv kv-group-end"><span>${esc(L('已绑定租约', 'Bound leases'))}</span><b>${boundNodes}</b></div>
        <div class="topo-dev-status">
          <div class="topo-dev-status-line"><span class="dot is-${statusDot}"></span>${esc(parts.join(sep) + L('。', '.'))}</div>
        </div>`);
    }
    const devBadge = $('topoRailDevBadge');
    if (devBadge) {
      devBadge.textContent = `${boundNodes} ${L('在线', 'online')}`;
      devBadge.className = `badge ${boundNodes ? 'allow' : 'neutral'}`;
    }
    renderQualityRail();
    renderChangesRail();
    paintTopoKpis();
  }

  function renderQualityRail() {
    const box = $('topoRailQuality'); if (!box) return;
    /* 与仪表盘系统状态卡完全一致：同一份 netwatch 探测数据、同样取前 3 条，不重复配置探针 */
    const rows = railQualityRows();
    const bad = rows.some((r) => r.state === 'bad');
    const warn = rows.some((r) => r.state === 'warn');
    const badge = $('topoRailQualityBadge');
    if (badge) {
      badge.textContent = !rows.length ? L('未探测', 'No probe') : bad ? L('异常', 'Degraded') : warn ? L('注意', 'Attention') : L('良好', 'Good');
      badge.className = `badge ${!rows.length ? 'neutral' : bad ? 'drop' : warn ? 'reject' : 'allow'}`;
    }
    if (!rows.length) {
      const err = quality && quality.error;
      PageRuntime.patch(box, `<div class="topo-rail-empty">${esc(err ? L('探测暂不可用：', 'Probe unavailable: ') + err : L('尚未配置探测目标。配置后将显示延迟、抖动与丢包。', 'No probe targets yet. Configure them to see latency, jitter and loss.'))}</div>
        <button class="btn btn-sm topo-rail-btn" type="button" id="topoRailProbeCfg"><span>${esc(L('配置探测目标', 'Configure targets'))}</span><span>→</span></button>`);
      const cfg = $('topoRailProbeCfg');
      if (cfg) cfg.onclick = openQualitySettings;
      return;
    }
    const src = rows.some((r) => r.source === 'netwatch') ? 'Netwatch' : 'ICMP';
    const qs = topoQualityPrefs();
    const qScore = (r) => {
      const ms = qualityNum(r.avg);
      if (ms == null) return 0;
      const base = qs.critical || 260;
      return Math.max(6, Math.min(100, 100 - ms / base * 100));
    };
    const qTone = (r) => (r.state === 'bad' ? 'red' : r.state === 'warn' ? 'amber' : 'accent');
    const lossAvg = qualityAvg('loss');
    const jitterAvg = qualityAvg('jitter');
    PageRuntime.patch(box, `<div class="health">
        ${rows.map((r) => `<div class="health-row" title="${esc((r.label ? r.label + ' · ' : '') + r.host)}">
          <span>${esc(r.label || r.host)}</span>
          <span class="bar" style="background:${qTone(r) === 'accent' ? 'var(--v2-surface-3)' : `var(--v2-${qTone(r)}-soft)`}"><i style="width:${qScore(r).toFixed(0)}%;background:var(--v2-${qTone(r)})"></i></span>
          <b>${qLatencyText(r)}</b>
        </div>`).join('')}
      </div>
      <div class="hairline"></div>
      <div class="kv"><span>${esc(L('丢包率', 'Packet loss'))}</span><b>${lossAvg == null ? '—' : lossAvg.toFixed(1) + '%'}</b></div>
      <div class="kv"><span>${esc(L('抖动', 'Jitter'))}</span><b>${jitterAvg == null ? '—' : jitterAvg.toFixed(1) + ' ms'}</b></div>
      <div class="topo-qfoot"><span>${esc(src)} · ${rows.length} ${esc(L('个探测目标', 'probe targets'))}</span>${state.authRole === 'read' ? '' : `<button class="topo-quality-cfg" type="button" id="topoQualityCfg">${esc(L('配置', 'Configure'))}</button>`}</div>`);
    const cfg = $('topoQualityCfg');
    if (cfg) cfg.onclick = openQualitySettings;
  }

  function renderChangesRail() {
    const box = $('topoRailChanges'); if (!box) return;
    const notes = (data && data.discovery && data.discovery.notes) || [];
    const recent = leaseRows.slice()
      .filter((l) => l.status === 'bound' || l.status === 'waiting')
      .sort((a, b) => parseSeenSec(a.lastSeen) - parseSeenSec(b.lastSeen))
      .slice(0, 3);
    const items = recent.map((l) => {
      const bound = l.status === 'bound';
      const name = l.hostname || l.address || L('未知终端', 'Unknown device');
      const seen = l.lastSeen ? L(`${l.lastSeen} 前`, `${l.lastSeen} ago`) : L('刚刚同步', 'just synced');
      const color = bound ? 'var(--v2-green)' : 'var(--v2-amber)';
      const soft = bound ? 'var(--v2-green-soft)' : 'var(--v2-amber-soft)';
      const title = bound ? L('新设备接入：', 'New device: ') + name : L('等待地址：', 'Waiting for address: ') + name;
      return `<div class="tl-item"><span class="tl-dot" style="background:${color};box-shadow:0 0 0 3px ${soft}"></span>
        <div><b>${esc(title)}</b>
        <small>${esc((l.address || '—') + ' · ' + (l.server || 'DHCP') + ' · ' + seen)}</small></div></div>`;
    });
    if (!items.length) {
      const custom = (data && data.custom || []).filter((n) => !n.deleted && leaseForNode(n)).slice(-3).reverse();
      custom.forEach((n) => items.push(`<div class="tl-item"><span class="tl-dot"></span><div><b>${esc(L('新设备接入：', 'New device: ') + (n.name || n.id))}</b><small>${esc((n.ip || L('手动节点', 'Manual node')) + ' · ' + (n.type ? typeLabel(n.type) : ''))}</small></div></div>`));
    }
    if (!items.length) {
      const counts = (data && data.discovery && data.discovery.counts) || {};
      /* 这里说的是原始发现到的邻居（含还没拿到租约、暂未显示的），与 meta 里的可见邻居数不同 */
      const discovered = Number(counts.neighborsDiscovered != null ? counts.neighborsDiscovered : counts.neighbors) || 0;
      items.push(`<div class="tl-item"><span class="tl-dot"></span><div><b>${esc(L('自动发现运行中', 'Auto discovery is running'))}</b><small>${esc(L(`已发现 ${discovered} 个邻居 · 等待 DHCP 租约`, `${discovered} neighbors discovered · waiting for leases`))}</small></div></div>`);
    }
    if (notes.length) items.push(`<div class="tl-item"><span class="tl-dot" style="background:var(--v2-amber);box-shadow:0 0 0 3px var(--v2-amber-soft)"></span><div><b>${esc(L('部分发现接口不可用', 'Some discovery APIs unavailable'))}</b><small>${esc(notes.join('; '))}</small></div></div>`);
    PageRuntime.patch(box, `<div class="timeline">${items.join('')}</div>`);
  }

  async function refreshQuality(force) {
    if (!data || qualityBusy) return;
    if (!force && Date.now() - qualityAt < QUALITY_TTL_MS) return;
    qualityBusy = true;
    try {
      const qs = qualityTargetQuery();
      const r = await loadQualityData({ mode: 'netwatch', device: currentDeviceId(), targets: qs }, force);
      quality = r || null;
      qualityAt = Date.now();
      if (quality && !quality.rows) quality.rows = [];
      renderQualityRail();
      paintTopoKpis();
    } catch (e) {
      quality = { rows: [], error: e.message };
      qualityAt = Date.now();
      renderQualityRail();
      paintTopoKpis();
    } finally { qualityBusy = false; }
  }

  async function load(force) {
    const stage = $('topoStage'); if (!stage || loading) return;
    loading = true;
    if (force || !data) PageRuntime.patch(stage, '<div class="topo-empty">' + esc(L('正在加载拓扑…', 'Loading topology…')) + '</div>');
    try {
      data = await api('/api/topology');
      if (qualityDevice !== currentDeviceId()) { quality = null; qualityAt = 0; qualityDevice = currentDeviceId(); }
      stage.dataset.loaded = '1';
      setLeaseRows(data.leases || []);
      leaseAt = Date.now();
      buildLayout(); fitView(); draw(); startRates(); syncIpAllSwitch();
      syncDhcpChrome(); startLeasePolling();
      refreshQuality(false);
      if (!qualityTimer) qualityTimer = window.PageRuntime.register({
        id: 'topoQuality',
        sections: ['topology'],
        live: { interval: 60000, run: () => { if (document.body.classList.contains('topology-page') && data) refreshQuality(false); } }
      });
    } catch (e) {
      PageRuntime.patch(stage, '<div class="topo-empty">' + esc(L('拓扑加载失败：', 'Topology load failed: ') + e.message) + '</div>');
    } finally { loading = false; }
  }

  function allNodes() {
    const customList = (data && data.custom) || [];
    const hidden = new Set(customList.filter((n) => n.deleted).map((n) => n.id));
    const autoList = (data && data.auto) || [];
    const autoIds = new Set(autoList.map((n) => n.id));
    /* DHCP 租约是设备存在性的唯一依据：只保留根路由器与有租约的设备。
       邻居发现或历史自定义节点只要没有当前租约，就不再出现在拓扑里。 */
    const hasLease = (n) => String(n.id || '') === 'root'
      || !!leaseForNode(n) || leaseNodeIds.has(String(n.id || ''));
    const map = new Map();
    /* 同一台设备可能在自动发现里留下多条记录（同 MAC 或同 IP，例如手动改层级时生成的副本）。
       按设备身份（MAC 优先、IP 次之）合并成一条，合并时并集双方的用户设置（旁路/父节点/图标/名称），
       否则拓扑会显示两张一模一样的卡片（典型症状：出现两个 10.0.0.2）。 */
    const alias = new Map();
    const autoByIdentity = new Map();
    for (const n of autoList) {
      if (hidden.has(n.id) || !hasLease(n)) continue;
      const mk = leaseMacKey(n.mac), ik = leaseIpKey(n.ip);
      const key = mk ? 'mac:' + mk : (ik ? 'ip:' + ik : 'id:' + n.id);
      const prev = autoByIdentity.get(key);
      if (!prev) { autoByIdentity.set(key, { ...n, auto: true }); continue; }
      alias.set(n.id, prev.id);
      autoByIdentity.set(key, {
        ...prev,
        bypass: !!(prev.bypass || n.bypass),
        parent: prev.parent || n.parent,
        icon: prev.icon || n.icon,
        name: prev.name || n.name,
        note: prev.note || n.note,
        ipRate: prev.ipRate || n.ipRate,
      });
    }
    for (const n of autoByIdentity.values()) map.set(n.id, n);
    /* 自定义节点也要按身份去重：删除旧设备(如 mosdns)换成新设备(如 AdGuard)时，
       后端保存可能残留两条同 MAC/IP 的记录，这里合并成一条，避免拓扑出现两个同名同址卡片。 */
    const customByIdentity = new Map();
    for (const n of customList) if (!n.deleted && hasLease(n)) {
      /* DHCP 租约为权威、MAC 为锚点：租约的 host-name / address 覆盖本地保存的旧值，
         拓扑中的 IP 与主机名随租约变化，不在此处手工维护。后端已校正一次，这里再兜底。 */
      const l = leaseForNode(n);
      const host = l && l.hostname ? String(l.hostname) : '';
      const rip = l && l.address ? leaseIpKey(l.address) : '';
      const rmac = l && l.mac ? String(l.mac) : '';
      const mk = leaseMacKey(n.mac || rmac), ik = leaseIpKey(n.ip || rip);
      const key = mk ? 'mac:' + mk : (ik ? 'ip:' + ik : 'id:' + n.id);
      const merged = { ...n, name: host || n.name, ip: rip || n.ip, mac: rmac || n.mac, auto: autoIds.has(n.id) };
      const prev = customByIdentity.get(key);
      if (prev) {
        /* 同身份的后写覆盖先写的，并把被替换的旧 id 记入 alias 以便修正 parent 引用 */
        alias.set(prev.id, merged.id);
        /* 旧记录若是别的节点的 parent，改指向新 id */
        for (const m of customByIdentity.values()) if (m.parent === prev.id) m.parent = merged.id;
      }
      customByIdentity.set(key, merged);
    }
    /* custom 优先：移除同一设备的自动节点，再把合并后的 custom 写回。
       两侧都有 MAC 时只认 MAC，避免租约改派 IP 的瞬间误删另一台设备；任一侧缺 MAC 才退回 IP。 */
    for (const [key, n] of customByIdentity) {
      const mk = leaseMacKey(n.mac), ik = leaseIpKey(n.ip);
      for (const [id, cur] of map) {
        if (!cur.auto) continue;
        const cmk = leaseMacKey(cur.mac);
        if (mk && cmk) { if (cmk === mk) { map.delete(id); alias.set(id, n.id); } }
        else if (ik && leaseIpKey(cur.ip) === ik) { map.delete(id); alias.set(id, n.id); }
      }
      map.set(n.id, n);
    }
    /* 被合并掉的旧 id 若仍是其它节点的 parent，改指向保留的那条，避免层级断链 */
    if (alias.size) for (const n of map.values()) {
      if (n.parent && alias.has(n.parent) && map.has(alias.get(n.parent))) n.parent = alias.get(n.parent);
    }
    return [...map.values()];
  }

  let nodes = [], map = new Map(), levels = [], pos = new Map();
  /* 画布世界范围 = 自动布局外再扩一圈空白边距，画布可平移到布局之外，四周都有余量 */
  let worldX0 = 0, worldY0 = 0, worldW = 0, worldH = 0;
  /* IP 升序：IPv4 按数字、IPv6 按 8 组十六进制；无地址 / 非法地址排在最后，同 IP 再按名称 */
  function ipv6Groups(s) {
    const str = String(s || '').split('%')[0];
    if (!str || str.indexOf(':') < 0) return null;
    const halves = str.split('::');
    if (halves.length > 2) return null;
    const expand = (part) => {
      if (!part) return [];
      const out = [];
      for (const g of part.split(':')) {
        if (g.indexOf('.') >= 0) {
          const o = g.split('.').map(Number);
          if (o.length !== 4 || o.some((x) => !(x >= 0 && x <= 255))) return null;
          out.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
        } else {
          if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
          out.push(parseInt(g, 16));
        }
      }
      return out;
    };
    const head = expand(halves[0]);
    const tail = halves.length === 2 ? expand(halves[1]) : [];
    if (!head || !tail) return null;
    if (halves.length === 1) return head.length === 8 ? head : null;
    const zeros = 8 - head.length - tail.length;
    if (zeros < 1) return null;
    return head.concat(new Array(zeros).fill(0), tail);
  }
  function ipParts(ip) {
    const s = String(ip || '').trim();
    const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (m) {
      const o = m.slice(1).map(Number);
      if (o.every((x) => x <= 255)) return { k: 0, v: o };
    }
    const g = ipv6Groups(s);
    if (g) return { k: 1, v: g };
    return { k: 2, v: [] };
  }
  function cmpNodeIP(a, b) {
    const pa = ipParts(a.ip), pb = ipParts(b.ip);
    if (pa.k !== pb.k) return pa.k - pb.k;
    if (pa.k < 2) {
      const n = Math.min(pa.v.length, pb.v.length);
      for (let i = 0; i < n; i++) if (pa.v[i] !== pb.v[i]) return pa.v[i] - pb.v[i];
      if (pa.v.length !== pb.v.length) return pa.v.length - pb.v.length;
    }
    const na = String(a.name || a.id || ''), nb = String(b.name || b.id || '');
    if (na !== nb) return na.localeCompare(nb);
    return String(a.id || '').localeCompare(String(b.id || ''));
  }
  function buildLayout() {
    nodes = allNodes();
    map = new Map(nodes.map((n) => [n.id, n]));
    const depthOf = new Map();
    const resolve = (n, seen) => {
      if (depthOf.has(n.id)) return depthOf.get(n.id);
      if (!n.parent || !map.has(n.parent) || seen.has(n.id)) { depthOf.set(n.id, 0); return 0; }
      seen.add(n.id);
      const d = resolve(map.get(n.parent), seen) + 1;
      depthOf.set(n.id, d);
      return d;
    };
    /* 显示层级：旁路设备不单独占一层，而是挂在其目标设备（parent）的左右下方、纵向略低。
       普通节点仍按 depth 分层；旁路节点从主层级里剔除，单独在布局末尾相对目标设备定位。 */
    const bypassIds = new Set(nodes.filter((n) => n.bypass && n.parent && map.has(n.parent)).map((n) => n.id));
    levels = [];
    for (const n of nodes) {
      if (bypassIds.has(n.id)) continue;
      const d = Math.min(resolve(n, new Set()), 12);
      (levels[d] || (levels[d] = [])).push(n);
    }
    /* 同层按 IP 升序排列；上下视图上级在上、左右视图上级在左，下级层级同样按 IP 排 */
    levels.forEach((arr) => {
      if (!arr) return;
      arr.sort(cmpNodeIP);
    });
    let maxRow = 1; levels.forEach((a) => { if (a) maxRow = Math.max(maxRow, a.length); });
    /* 上下：同层横排、跨层纵向；左右：最上级在左、下级在右、同层竖排一列。
       单层设备过多时换行，保证节点卡片和文字不被压得过小。 */
    const maxPerRow = direction === 'tb'
      ? (maxRow <= 4 ? 2 : maxRow <= 6 ? 3 : 4)
      : (maxRow <= 3 ? 3 : maxRow <= 5 ? 4 : 5);
    let bandCount = 0;
    levels.forEach((arr) => { if (arr && arr.length) bandCount += Math.ceil(arr.length / maxPerRow); });
    const crossStep = direction === 'tb' ? NODE_W + GAP : NODE_H + GAP;
    const crossSize = Math.max(direction === 'tb' ? 760 : 640, Math.min(maxRow, maxPerRow) * crossStep + 96);
    const stage = $('topoStage');
    const stageW = Math.max(320, (stage && stage.clientWidth) || 1000);
    const narrow = stageW < 560;
    layoutStageW = stageW;
    const minDepth = direction === 'tb'
      ? NODE_H + Math.max(0, bandCount - 1) * (NODE_H + 46) + 96
      : NODE_W + Math.max(0, bandCount - 1) * (NODE_W + 64) + 112;
    const designDepth = direction === 'tb' ? Math.max(minDepth, crossSize / 1.4) : Math.max(minDepth, crossSize * 1.4);
    baseW = direction === 'tb' ? crossSize : designDepth;
    baseH = direction === 'tb' ? designDepth : crossSize;
    const mx = Math.max(260, Math.round(baseW * 0.6)), my = Math.max(220, Math.round(baseH * 0.6));
    worldX0 = -mx; worldY0 = -my; worldW = baseW + mx * 2; worldH = baseH + my * 2;
    stage.classList.toggle('narrow', narrow);
    const swipeHint = $('topoSwipeHint');
    if (swipeHint) swipeHint.hidden = !narrow;
    /* 先按目标设备给旁路分组：旁路要在主层级定位时为下层预留空间，
       否则旁路会被紧接着的下一行主层卡片盖住（典型症状：mihomo 消失）。 */
    const bpGroups = new Map();
    for (const n of nodes) {
      if (!bypassIds.has(n.id)) continue;
      const arr = bpGroups.get(n.parent) || [];
      arr.push(n); bpGroups.set(n.parent, arr);
    }
    for (const arr of bpGroups.values()) arr.sort(cmpNodeIP);

    pos = new Map();
    let cursor = direction === 'tb' ? 48 + NODE_H / 2 : 56 + NODE_W / 2;
    const bandStep = direction === 'tb' ? NODE_H + 46 : NODE_W + 64;
    levels.forEach((arr) => {
      if (!arr || !arr.length) return;
      const nodeCross = direction === 'tb' ? NODE_W : NODE_H;
      const rows = Math.ceil(arr.length / maxPerRow);
      for (let r = 0; r < rows; r++) {
        const chunk = arr.slice(r * maxPerRow, (r + 1) * maxPerRow);
        const rowSize = (chunk.length - 1) * crossStep + nodeCross;
        const start = (crossSize - rowSize) / 2 + nodeCross / 2;
        const along = cursor;
        chunk.forEach((n, i) => {
          const cross = start + i * crossStep;
          pos.set(n.id, direction === 'tb' ? { x: cross, y: along } : { x: along, y: cross });
        });
        /* 这一行若有旁路挂在其中的设备上，旁路会落在行下方的左右侧。
           若剩余空间不够放下旁路卡片，就把下面的主层级整行往下挪，保证不被遮挡。 */
        let bpRows = 0;
        for (const n of chunk) if (bpGroups.has(n.id)) {
          bpRows = Math.max(bpRows, Math.ceil(bpGroups.get(n.id).length / 2));
        }
        const extra = bpRows ? bpRows * (NODE_H + 14) : 0;
        cursor += (direction === 'tb' ? NODE_H + 46 : NODE_W + 64) + extra;
      }
    });

    /* 旁路设备：相对目标设备（parent）放到其左侧或右侧、纵向略低一点。
       同一目标的多个旁路按 IP 升序交替左右、同侧再纵向错开，避免卡片重叠。
       旁路不占主层级带，因此不参与 band 计数和自动排序；其占用空间已在上方为父节点所在行预留。 */
    for (const [pid, arr] of bpGroups) {
      const p = pos.get(pid); if (!p) continue;
      arr.sort(cmpNodeIP);
      arr.forEach((n, i) => {
        const side = i % 2 === 0 ? 1 : -1;      // 偶数放右、奇数放左
        const rank = Math.floor(i / 2);         // 同侧第几个，纵向依次错开
        if (direction === 'tb') {
          pos.set(n.id, {
            x: p.x + side * (NODE_W + GAP + rank * 0),
            y: p.y + NODE_H * 0.5 + rank * (NODE_H + 14),
          });
        } else {
          pos.set(n.id, {
            x: p.x + NODE_W * 0.5 + rank * (NODE_W + 14),
            y: p.y + side * (NODE_H + GAP),
          });
        }
      });
    }
    /* 旁路卡片可能伸到原画布之外：按所有节点（含旁路）的实际包围盒扩展画布并整体平移到正区间，
       让平移/缩放的钳制范围仍然覆盖整张图。 */
    const pad = 56;
    let minX = 0, minY = 0, maxX = baseW, maxY = baseH;
    for (const p of pos.values()) {
      minX = Math.min(minX, p.x - NODE_W / 2 - pad);
      minY = Math.min(minY, p.y - NODE_H / 2 - pad);
      maxX = Math.max(maxX, p.x + NODE_W / 2 + pad);
      maxY = Math.max(maxY, p.y + NODE_H / 2 + pad);
    }
    if (minX < 0 || minY < 0) {
      for (const [id, p] of pos) pos.set(id, { x: p.x - minX, y: p.y - minY });
      maxX -= minX; maxY -= minY; minX = 0; minY = 0;
    }
    baseW = maxX; baseH = maxY;
    const mx2 = Math.max(260, Math.round(baseW * 0.6)), my2 = Math.max(220, Math.round(baseH * 0.6));
    worldX0 = -mx2; worldY0 = -my2; worldW = baseW + mx2 * 2; worldH = baseH + my2 * 2;
  }

  function fitView() { zoom = 1; panX = 0; panY = 0; }
  function clampPan() {
    const vw = baseW / zoom, vh = baseH / zoom;
    const minX = worldX0, maxX = worldX0 + worldW - vw;
    const minY = worldY0, maxY = worldY0 + worldH - vh;
    panX = maxX < minX ? (minX + maxX) / 2 : Math.max(minX, Math.min(maxX, panX));
    panY = maxY < minY ? (minY + maxY) / 2 : Math.max(minY, Math.min(maxY, panY));
  }
  function applyView(svg) {
    if (!svg) return;
    clampPan();
    svg.setAttribute('viewBox', `${panX} ${panY} ${baseW / zoom} ${baseH / zoom}`);
    /* 点阵背景随画布一起平移，拖拽时四个方向都有可见的位移反馈 */
    const stage = $('topoStage');
    if (stage) {
      const r = svg.getBoundingClientRect();
      const vw = baseW / zoom, vh = baseH / zoom;
      const sc = Math.min(r.width / vw, r.height / vh) || 1;
      const ox = (r.width - vw * sc) / 2, oy = (r.height - vh * sc) / 2;
      stage.style.backgroundPosition = `${(ox - panX * sc).toFixed(1)}px ${(oy - panY * sc).toFixed(1)}px`;
    }
    const label = $('topoZoomLabel'); if (label) label.textContent = Math.round(zoom * 100) + '%';
  }
  function zoomAt(factor, cx, cy) {
    const next = Math.max(.25, Math.min(5, zoom * factor));
    const k = next / zoom;
    const fx = cx == null ? baseW / 2 : cx, fy = cy == null ? baseH / 2 : cy;
    panX = fx - (fx - panX) / k; panY = fy - (fy - panY) / k;
    zoom = next;
    applyView($('topoStage') && $('topoStage').querySelector('svg'));
  }

  function svgPoint(svg, clientX, clientY) {
    const r = svg.getBoundingClientRect();
    return { x: panX + (clientX - r.left) / r.width * (baseW / zoom), y: panY + (clientY - r.top) / r.height * (baseH / zoom) };
  }

  function edgeOf(n, side) {
    const p = pos.get(n.id);
    if (direction === 'tb') return { x: p.x, y: p.y + (side === 'bottom' ? NODE_H / 2 : -NODE_H / 2) };
    return { x: p.x + (side === 'bottom' ? NODE_W / 2 : -NODE_W / 2), y: p.y };
  }

  /* 连线统一用贝塞尔曲线直连父子两端：不再让同层子节点共用一条横向中线（公共线），
     每条线各自平滑地从上级连到下级，扇形展开更清晰，也避免横穿其它卡片。 */
  function curve(a, b) {
    /* 连线形状只由两端实际坐标决定；上下/左右按钮只改变布局，不改连线规则 */
    const dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y);
    if (dy >= dx) {
      const mid = (a.y + b.y) / 2;
      return `M${a.x} ${a.y} C ${a.x} ${mid}, ${b.x} ${mid}, ${b.x} ${b.y}`;
    }
    const mid = (a.x + b.x) / 2;
    return `M${a.x} ${a.y} C ${mid} ${a.y}, ${mid} ${b.y}, ${b.x} ${b.y}`;
  }

  const zeroRate = { rxBps: 0, txBps: 0 };
  /* 被多个节点共用的接口（典型：bridge1 下挂所有终端）携带的是整口总速率，
     绝不能当作单个设备的速率，否则关闭按 IP 测速后所有节点会显示同一串数字。 */
  let sharedIfaces = new Set();
  function isDescendantOf(childId, ancestorId) {
    let cur = map.get(childId); const guard = new Set();
    while (cur && cur.parent && !guard.has(cur.id)) {
      guard.add(cur.id);
      if (cur.parent === ancestorId) return true;
      cur = map.get(cur.parent);
    }
    return false;
  }
  /* 速率来源优先级：① 节点开启的按 IP 测速（连接表聚合）② 关联接口 ③ 上级端口 */
  function directRate(n) {
    if (n && n.ipRate) {
      /* 已开启按 IP 测速就只用连接表数据。采集失败时显示 0，
         绝不回退到接口总速率 —— 否则所有设备都会显示同一串数字，掩盖问题。
         双栈节点按 MAC 聚合了多个 IP，服务端把汇总写在主地址并以 id 标识，优先按 id 取。 */
      return ipRates.get('id:' + n.id) || ipRates.get(String(n.ip || '').trim()) || zeroRate;
    }
    for (const key of [n.iface, n.parentPort]) {
      const k = String(key || '').trim(); if (!k || sharedIfaces.has(k)) continue;
      const r = rates.get(k);
      if (r && (r.rxBps || r.txBps)) return r;
    }
    return zeroRate;
  }

  /* 设备速率：按 IP 测速 / 关联接口直接取值 */
  function effectiveRate(id) {
    const n = map.get(id);
    return n ? directRate(n) : zeroRate;
  }

  /* 灯光强度：空闲 ~0.10（微微一束），有流量按对数映射到 0.42~1.0，
     把常见 10Kbps~100Mbps 区间拉满整段，强弱变化一眼可见 */
  function lightIntensity(rate) {
    const bps = Math.max(Number(rate && rate.rxBps) || 0, Number(rate && rate.txBps) || 0);
    if (bps < 4000) return 0.10;
    const norm = Math.min(1, Math.max(0, (Math.log10(bps) - 4) / 4)); // 10^4 ~ 10^8 bps
    return Math.round((0.42 + norm * 0.58) * 100) / 100;
  }

  function flowDuration(id) {
    /* 只取该节点的下行速率，并按对数比例映射到 3.6s~0.45s */
    const bps = effectiveRate(id).rxBps;
    if (bps < 8000) return 0;
    const dur = 3.6 - (Math.log10(bps) - 4) * 0.9;
    return Math.max(0.45, Math.min(3.6, dur));
  }

  function draw() {
    const stage = $('topoStage'); if (!stage || !data || !pos.size) return;
    syncRateMaps();
    const links = [], nodeHtml = [];
    for (const n of nodes) {
      const parent = n.parent && map.get(n.parent);
      if (!parent || !pos.has(n.id)) continue;
      const isBypass = !!n.bypass;
      /* 旁路连线：从目标设备左右侧边引出，斜向连到侧下方的旁路卡片（呼应示意图的虚线旁路）。
         普通连线从上级底边到下级顶边；全部用贝塞尔曲线直连，不再有公共横线。 */
      const pp = pos.get(parent.id), np = pos.get(n.id);
      const from = isBypass
        ? (direction === 'tb'
            ? { x: pp.x + (np.x >= pp.x ? NODE_W / 2 : -NODE_W / 2), y: pp.y }
            : { x: pp.x, y: pp.y + (np.y >= pp.y ? NODE_H / 2 : -NODE_H / 2) })
        : edgeOf(parent, 'bottom');
      const to = isBypass
        ? (direction === 'tb'
            ? { x: np.x + (np.x >= pp.x ? -NODE_W / 2 : NODE_W / 2), y: np.y }
            : { x: np.x, y: np.y + (np.y >= pp.y ? -NODE_H / 2 : NODE_H / 2) })
        : edgeOf(n, 'top');
      /* 涌动速度取决于本条链路的下级设备下行速率；上级设备后加也不影响 */
      const dur = flowDuration(n.id);
      const d = curve(from, to);
      /* 物理链路=蓝色实线、无线链路=紫色虚线、旁路链路=琥珀色点线（与图例 / 编辑选项一致） */
      const lt = linkTypeOf(n, parent);
      const linkCls = lt === 'bypass' ? 'lnk-bypass' : lt === 'wireless' ? 'lnk-wireless' : 'lnk-physical';
      links.push(`<path class="topo-link ${linkCls}${dur ? ' flowing' : ''}" data-from="${esc(parent.id)}" data-to="${esc(n.id)}" style="--flow-dur:${dur || 2}s" d="${d}"/>`);
      links.push(`<path class="topo-flow ${linkCls}${dur ? ' flowing' : ''}" data-to="${esc(n.id)}" style="--flow-dur:${dur || 2}s" d="${d}"/>`);
    }
    for (const n of nodes) {
      const p = pos.get(n.id); if (!p) continue;
      const name = fitNodeName(n.name);
      /* icon 等比略放大：26 → 32，垂直居中，不拉伸 */
      const ix = -NODE_W / 2 + (ICON_W - ICON_SZ) / 2, iy = -ICON_SZ / 2;
      const icon = n.icon
        ? `<image class="topo-icon-img" href="${esc(n.icon)}" x="${ix}" y="${iy}" width="${ICON_SZ}" height="${ICON_SZ}" preserveAspectRatio="xMidYMid meet" clip-path="url(#topoIconClip)"/>`
        : `<rect class="topo-icon-bg type-${esc(n.type)}" x="${ix}" y="${iy}" width="${ICON_SZ}" height="${ICON_SZ}" rx="7"/><svg class="topo-icon-sym" x="${ix + 8}" y="${iy + 8}" width="${ICON_SZ - 16}" height="${ICON_SZ - 16}" viewBox="0 0 24 24"><use href="#${TYPE_ICON[n.type] || TYPE_ICON.other}"/></svg>`;
      const rate = effectiveRate(n.id);
      const hasRate = !!(rate.rxBps || rate.txBps);
      const upText = hasRate ? '↑' + fmtRate(rate.txBps) : '';
      const downText = hasRate ? '↓' + fmtRate(rate.rxBps) : '';
      /* 空闲标签始终渲染，由 paintRates() 按实时速率切换显隐（避免首次渲染后不再更新） */
      /* 速率段范围 x∈[NODE_W/2-RATE_W-2, NODE_W/2]，段中心 = NODE_W/2-RATE_W/2-1 */
      const rateMid = NODE_W / 2 - RATE_W / 2 - 1;
      const idleLabel = `<g class="topo-idle" style="display:${hasRate ? 'none' : ''}"><rect x="${rateMid - 14}" y="-8" width="28" height="16" rx="8"/><text x="${rateMid}" y="3" text-anchor="middle">${esc(L('空闲', 'Idle'))}</text></g>`;
      const cx = (-NODE_W / 2 + ICON_W) + (NODE_W - ICON_W - RATE_W) / 2;
      /* 类型色灯光：手电筒式——顶点在卡片顶部内侧、icon 水平中心，向下扩散到 icon 上方、
         底边宽度与 icon 一致；强度按实时速率在 paintRates() 里更新。 */
      const lightApexX = ix + ICON_SZ / 2, lightTop = -NODE_H / 2 + 1, lightBottom = -ICON_SZ / 2 + 1;
      const light = `<path class="topo-light" d="M ${lightApexX} ${lightTop} L ${lightApexX + ICON_SZ / 2} ${lightBottom} L ${lightApexX - ICON_SZ / 2} ${lightBottom} Z" fill="url(#topoLight-${esc(n.type)})" opacity="${lightIntensity(rate)}"/>`;
      /* MAC 完整显示（标准 17 字符 BC:24:11:E8:05:AE），不再砍末两位；仅异常超长值截断兜底 */
      const macRaw = String(n.mac || '').toUpperCase();
      const mac = (macRaw.length <= 17 ? macRaw : macRaw.slice(0, 16) + '…') || typeLabel(n.type);
      /* IP 完整显示：IPv4 最长 15 字符（如 192.168.100.155）文本区放得下，
         不再 slice(0,12) 砍掉末三位；仅超长地址（IPv6）截断加省略号，避免压到右侧速率区 */
      const ipRaw = String(n.ip || typeLabel(n.type));
      const ipShown = ipRaw.length <= 15 ? ipRaw : ipRaw.slice(0, 14) + '…';
      nodeHtml.push(`<g class="topo-node type-${esc(n.type)} ${n.auto ? 'auto' : 'custom'}${selectedId === n.id ? ' selected' : ''}" data-id="${esc(n.id)}" transform="translate(${p.x},${p.y})" tabindex="0" role="button" aria-label="${esc(`${n.name || n.id} · ${ipRaw} · ${typeLabel(n.type)}`)}">
        <rect class="node-card type-${esc(n.type)}" x="${-NODE_W / 2}" y="${-NODE_H / 2}" width="${NODE_W}" height="${NODE_H}" rx="10"/>
        ${light}
        ${icon}
        <rect class="topo-rate-divider" x="${NODE_W / 2 - RATE_W - 2}" y="${-NODE_H / 2 + 10}" width="1" height="${NODE_H - 20}"/>
        <text class="topo-name" x="${cx}" y="-16" text-anchor="middle">${esc(name)}</text>
        <text class="topo-sub" x="${cx}" y="-2" text-anchor="middle">${esc(ipShown)}</text>
        <text class="topo-mac" x="${cx}" y="14" text-anchor="middle">${esc(mac)}</text>
        <text class="topo-rate up" x="${NODE_W / 2 - 7}" y="-12" text-anchor="end">${esc(upText)}</text>
        <text class="topo-rate down" x="${NODE_W / 2 - 7}" y="16" text-anchor="end">${esc(downText)}</text>
        ${idleLabel}
        <circle class="topo-dhcp-dot" cx="${-NODE_W / 2 + 9}" cy="${-NODE_H / 2 + 9}" r="4"/>
      </g>`);
    }
    const svg = `<svg class="topo-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${baseW} ${baseH}" preserveAspectRatio="xMidYMid meet">
      <defs>
        <clipPath id="topoIconClip"><rect x="${-NODE_W / 2 + (ICON_W - ICON_SZ) / 2}" y="${-ICON_SZ / 2}" width="${ICON_SZ}" height="${ICON_SZ}" rx="7"/></clipPath>
        ${TYPES.map((tp) => `<linearGradient id="topoLight-${tp}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" class="light-stop-${tp}" stop-opacity="1"/>
          <stop offset="55%" class="light-stop-${tp}" stop-opacity=".6"/>
          <stop offset="100%" class="light-stop-${tp}" stop-opacity="0"/>
        </linearGradient>`).join('')}
      </defs>
      <g class="topo-layer-links">${links.join('')}</g>
      <g class="topo-layer-nodes">${nodeHtml.join('')}</g>
    </svg>`;
    PageRuntime.patch(stage, svg);
    applyView(stage.querySelector('svg'));
    bindSvg(stage.querySelector('svg'));
    paintLeaseDots();
    renderFoot();
    paintRates(); /* 重绘后立即回填速率，避免出现 2.5 秒空白 */
    if (stage.classList.contains('narrow') && stage.dataset.centered !== '1') {
      stage.dataset.centered = '1';
      requestAnimationFrame(() => { stage.scrollLeft = Math.max(0, (stage.scrollWidth - stage.clientWidth) / 2); });
    }
  }

  function renderFoot() {
    const meta = $('topoMeta'), legendBox = $('topoLegend'); if (!meta || !data) return;
    const sel = selectedId && map.get(selectedId);
    const counts = (data.discovery || {}).counts || {};
    const stats = leaseStats();
    const links = linkData();
    const devNodes = nodes.filter((n) => n.id !== 'root');
    const boundNodes = devNodes.filter((n) => { const l = leaseForNode(n); return l && l.status === 'bound'; }).length;
    const waitingNodes = devNodes.filter((n) => { const l = leaseForNode(n); return l && l.status === 'waiting'; }).length;
    const matchedNodes = devNodes.filter((n) => !!leaseForNode(n)).length;
    const notes = (data.discovery || {}).notes || [];
    const customCount = devNodes.filter((n) => !n.auto).length;
    const typeCount = {}, linkTypeCount = { physical: 0, wireless: 0, bypass: 0 };
    for (const n of nodes) {
      typeCount[n.type] = (typeCount[n.type] || 0) + 1;
      if (n.parent) linkTypeCount[linkTypeOf(n)]++;
    }
    let legend = `<span class="lk-phys"><i></i>${esc(L('物理链路', 'Physical'))}</span><span class="lk-wifi"><i></i>${esc(L('无线链路', 'Wireless'))}</span>`;
    if (linkTypeCount.bypass) legend += `<span class="lk-bypass"><i></i>${esc(L('旁路链路', 'Bypass'))}</span>`;
    /* 设备类型图例：8 类全部列出，色块与射灯 / icon 配色一致 */
    const devLegend = TYPES.map((tp) => `<span class="dev-cat lg-${tp}" title="${esc(typeLabel(tp))}"><i></i>${esc(typeLabel(tp))}</span>`).join('');
    legend += `<span class="topo-legend-sep"></span>${devLegend}`;
    if (leaseRows.length) legend += `<span class="lg-dhcp" title="${esc(L('DHCP 已绑定租约', 'Bound DHCP lease'))}"><i></i>${esc(L('已绑定', 'Bound'))}</span><span class="lg-dhcp wait" title="${esc(L('DHCP 等待租约', 'Waiting DHCP lease'))}"><i></i>${esc(L('等待', 'Waiting'))}</span>`;
    if (legendBox) PageRuntime.patch(legendBox, legend);
    PageRuntime.patch(meta, `<span><b>${devNodes.length}</b> ${esc(L('台设备', 'devices'))}</span>
      <span><b>${links.length}</b> ${esc(L('条链路', 'links'))}</span>
      <span>${esc(L('DHCP 在线', 'DHCP online'))} <b>${stats.bound}</b></span>
      <span class="topo-meta-soft">${esc(L('自动发现', 'Discovered'))} ${Number(counts.neighbors) || 0} ${esc(L('邻居', 'neighbors'))} · ${customCount} ${esc(L('自定义', 'custom'))}</span>
      ${leaseError ? `<span class="topo-warn" title="${esc(leaseError)}">${esc(L('租约刷新失败', 'Lease refresh failed'))}</span>` : ''}
      ${notes.length ? `<span class="topo-warn" title="${esc(notes.join('; '))}">${esc(L('部分自动发现不可用', 'Some discovery unavailable'))}</span>` : ''}`);
    const cardStatus = $('topoCardStatus');
    if (cardStatus) {
      const warn = leaseError || notes.length;
      PageRuntime.patch(cardStatus, `<span class="dot ${warn ? 'is-amber' : 'is-green'}"></span>${warn ? esc(L('部分数据不可用', 'Partial data')) : esc(L('链路健康', 'Link health'))}`);
    }
    const mapCount = $('topoTabMapCount'); if (mapCount) mapCount.textContent = String(devNodes.length);
    const linkCount = $('topoTabLinkCount'); if (linkCount) linkCount.textContent = String(links.length);
    const note = $('topoRefreshNote');
    if (note && leaseAt) note.textContent = L(`租约 ${Math.max(0, Math.round((Date.now() - leaseAt) / 1000))} 秒前`, `leases ${Math.max(0, Math.round((Date.now() - leaseAt) / 1000))}s ago`);
    window.__topoSummary = {
      total: devNodes.length,
      links: links.length,
      custom: customCount,
      manualLinks: links.filter((l) => !l.child.auto).length,
      typeCount,
      linkTypes: linkTypeCount,
      boundNodes,
      waitingNodes,
      matchedNodes,
      updatedAt: Date.now(),
    };
    renderRail(stats);
    renderLinkTable();
  }

  function leaseMacKey(v) { return String(v == null ? '' : v).toLowerCase().replace(/[^0-9a-f]/g, ''); }
  function leaseIpKey(v) { return String(v == null ? '' : v).trim().split('/')[0]; }
  /* 与后端 leaseStatusActive 同口径：bound / waiting / 未上报状态(unknown) 算有效租约，busy / expired 等不算设备 */
  const leaseStatusActive = (s) => { s = String(s || '').toLowerCase(); return s === '' || s === 'bound' || s === 'waiting' || s === 'unknown'; };

  function setLeaseRows(rows) {
    leaseRows = (Array.isArray(rows) ? rows : []).filter((l) => l && (l.address || l.mac || l['mac-address'])).map((l) => ({
      ...l,
      address: String(l.address || ''),
      mac: String(l.mac || l['mac-address'] || ''),
      status: String(l.status || 'unknown').toLowerCase(),
      hostname: String(l.hostname || l['host-name'] || ''),
      dynamic: l.dynamic === true || String(l.dynamic).toLowerCase() === 'true',
      disabled: l.disabled === true || String(l.disabled).toLowerCase() === 'true',
    }));
    leaseByMac = new Map(); leaseByIp = new Map(); leaseNodeIds = new Set();
    for (const l of leaseRows) {
      if (!leaseStatusActive(l.status)) continue;
      const mk = leaseMacKey(l.mac); if (mk) leaseByMac.set(mk, l);
      const ip = leaseIpKey(l.address); if (ip) leaseByIp.set(ip, l);
      if (l.nodeId) leaseNodeIds.add(String(l.nodeId));
    }
  }

  function leaseForNode(n) {
    if (!n) return null;
    const mk = leaseMacKey(n.mac);
    if (mk && leaseByMac.has(mk)) return leaseByMac.get(mk);
    const ip = leaseIpKey(n.ip);
    return ip ? (leaseByIp.get(ip) || null) : null;
  }

  function leaseNode(l) {
    if (!l) return null;
    if (l.nodeId && map.has(l.nodeId)) return map.get(l.nodeId);
    const mk = leaseMacKey(l.mac), ip = leaseIpKey(l.address);
    for (const n of nodes) {
      if (mk && leaseMacKey(n.mac) === mk) return n;
      if (ip && leaseIpKey(n.ip) === ip) return n;
    }
    return null;
  }

  function leaseStatusLabel(s) {
    if (s === 'bound') return L('已绑定', 'Bound');
    if (s === 'waiting') return L('等待中', 'Waiting');
    if (s === 'busy') return L('使用中', 'Busy');
    if (s === 'expired') return L('已过期', 'Expired');
    return s || L('未知', 'Unknown');
  }

  function leaseStats() {
    const rows = leaseRows.filter((l) => leaseStatusActive(l.status));
    const total = rows.length;
    const bound = rows.filter((l) => l.status === 'bound').length;
    const waiting = rows.filter((l) => l.status === 'waiting').length;
    const matched = rows.filter((l) => !!leaseNode(l)).length;
    return { total, bound, waiting, matched };
  }

  function leaseDotTitle(l) {
    return `${l.hostname || l.address || L('未知终端', 'Unknown')} · ${leaseStatusLabel(l.status)}${l.dynamic ? L(' · 动态', ' · dynamic') : L(' · 静态', ' · static')}${l.disabled ? L(' · 已禁用', ' · disabled') : ''}`;
  }

  function paintLeaseDots() {
    const stage = $('topoStage'); if (!stage) return;
    stage.querySelectorAll('.topo-node').forEach((g) => {
      const dot = g.querySelector('.topo-dhcp-dot'); if (!dot) return;
      const n = map.get(g.dataset.id);
      const l = leaseForNode(n);
      const cls = l ? (l.status === 'bound' ? 'bound' : l.status === 'waiting' ? 'waiting' : 'other') : '';
      dot.setAttribute('class', 'topo-dhcp-dot' + (cls ? ' ' + cls : ''));
      const dim = topoFilter !== 'all' && cls !== topoFilter && selectedId !== g.dataset.id;
      g.classList.toggle('filter-dim', dim);
      let title = dot.querySelector('title');
      if (!l) { if (title) title.remove(); return; }
      if (!title) { title = document.createElementNS('http://www.w3.org/2000/svg', 'title'); dot.appendChild(title); }
      title.textContent = leaseDotTitle(l);
    });
    stage.querySelectorAll('.topo-link[data-to]').forEach((path) => {
      const l = leaseForNode(map.get(path.dataset.to));
      const cls = l ? (l.status === 'bound' ? 'bound' : l.status === 'waiting' ? 'waiting' : 'other') : '';
      const dim = topoFilter !== 'all' && cls !== topoFilter;
      path.classList.toggle('filter-dim', dim);
      const flow = path.nextElementSibling && path.nextElementSibling.classList.contains('topo-flow') ? path.nextElementSibling : null;
      if (flow) flow.classList.toggle('filter-dim', dim);
    });
  }

  /* DHCP 租约变化后，按 MAC 就地更新已渲染节点的 IP / 主机名并重绘文本，
     不重建布局、不动用户摆放的位置（pos）。以租约为唯一权威。 */
  function applyLeasesToRenderedNodes() {
    let changed = false;
    for (const n of nodes) {
      const l = leaseForNode(n);
      if (!l) continue;
      const ip = l.address ? leaseIpKey(l.address) : '';
      const host = l.hostname ? String(l.hostname) : '';
      const mac = l.mac ? String(l.mac) : '';
      if (ip && n.ip !== ip) { n.ip = ip; changed = true; }
      if (host && n.name !== host) { n.name = host; changed = true; }
      if (mac && n.mac !== mac) { n.mac = mac; changed = true; }
    }
    if (changed && topoTab === 'map') draw();
  }

  function syncDhcpChrome() {
    const st = leaseStats();
    applyLeasesToRenderedNodes();
    paintLeaseDots();
    if (data) renderFoot();
    window.__topoDhcp = { ...st, updatedAt: leaseAt, error: leaseError };
    if (typeof window.__v2TopoKpiRefresh === 'function') window.__v2TopoKpiRefresh();
  }

  async function refreshLeases(manual) {
    if (leaseBusy || !data || !document.body.classList.contains('topology-page')) return;
    leaseBusy = true;
    try {
      const r = await api('/api/dhcp/leases?device=' + encodeURIComponent(currentDeviceId()));
      if (!data || r.deviceId && r.deviceId !== currentDeviceId()) return;
      leaseAt = r.updatedAt || Date.now();
      leaseError = r.error || '';
      /* 记录刷新前在用的租约 MAC：若有租约被删，重建拓扑让失效的自动节点同步消失 */
      const beforeMacs = new Set(leaseByMac.keys());
      setLeaseRows(r.leases || []);
      const removedLease = [...beforeMacs].some((mk) => mk && !leaseByMac.has(mk));
      if (removedLease) {
        buildLayout();
        if (typeof window.__v2TopoKpiRefresh === 'function') window.__v2TopoKpiRefresh();
      }
      syncDhcpChrome();
      if (manual && r.error) toast(L('租约刷新失败：', 'Lease refresh failed: ') + r.error, 'err');
    } catch (e) {
      leaseError = e.message;
      if (manual) toast(L('租约刷新失败：', 'Lease refresh failed: ') + e.message, 'err');
      syncDhcpChrome();
    } finally {
      leaseBusy = false;
    }
  }

  function startLeasePolling() {
    if (leaseTimer) { leaseTimer.unregister(); leaseTimer = null; }
    leaseTimer = window.PageRuntime.register({
      id: 'topoLeases',
      sections: ['topology'],
      live: { interval: 12000, run: () => {
        if (!document.body.classList.contains('topology-page')) { leaseTimer.unregister(); leaseTimer = null; return; }
        refreshLeases(false);
      } }
    });
  }

  function focusNode(id) {
    const n = map.get(id), p = pos.get(id);
    if (!n || !p) return;
    if (topoTab !== 'map') showTopoTab('map');
    selectedId = id;
    draw();
    if (zoom < 1) zoom = 1;
    const vw = baseW / zoom, vh = baseH / zoom;
    panX = p.x - vw / 2;
    panY = p.y - vh / 2;
    applyView($('topoStage') && $('topoStage').querySelector('svg'));
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && document.body.classList.contains('topology-page') && data) refreshLeases(false);
  });

  function bindSvg(svg) {
    if (!svg) return;
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const pt = svgPoint(svg, e.clientX, e.clientY);
      /* 低灵敏度：普通滚轮一格约 4.5%，触控板按 delta 平滑缩放 */
      const step = Math.max(-1.5, Math.min(1.5, e.deltaY / 100));
      zoomAt(Math.pow(1.045, -step), pt.x, pt.y);
    }, { passive: false });
    /* 平移在整个画布区域（含节点之外的所有空白）都可起手；stage 元素跨重绘存活，只绑一次 */
    const stage = $('topoStage');
    if (stage && !stage.dataset.panBound) {
      stage.dataset.panBound = '1';
      stage.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('.topo-node')) return;
        const s = stage.querySelector('svg'); if (!s) return;
        panDrag = { x: e.clientX, y: e.clientY, px: panX, py: panY, rect: s.getBoundingClientRect() };
        s.classList.add('panning');
      });
      document.addEventListener('mousemove', onPanMove);
      document.addEventListener('mouseup', onPanUp);
    }
    svg.querySelectorAll('.topo-node').forEach((g) => {
      const n = map.get(g.dataset.id); if (!n) return;
      g.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selectedId = n.id;
        draw();
      });
      g.addEventListener('dblclick', (ev) => { ev.stopPropagation(); openEditor(n); });
      /* 键盘等价操作：回车/空格 = 单击选中；已选中再按回车 = 双击编辑。重绘会把 SVG 换掉，重绘后把焦点还给同一张卡片 */
      g.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.key === 'Enter' && selectedId === n.id) { openEditor(n); return; }
        selectedId = n.id;
        draw();
        const again = [...document.querySelectorAll('#topoStage .topo-node')].find((x) => x.dataset.id === n.id);
        if (again) again.focus();
      });
    });
  }
  function onPanMove(e) {
    if (!panDrag) return;
    panX = panDrag.px - (e.clientX - panDrag.x) / panDrag.rect.width * (baseW / zoom);
    panY = panDrag.py - (e.clientY - panDrag.y) / panDrag.rect.height * (baseH / zoom);
    applyView($('topoStage') && $('topoStage').querySelector('svg'));
  }
  function onPanUp() { panDrag = null; const s = $('topoStage') && $('topoStage').querySelector('svg'); if (s) s.classList.remove('panning'); }

  function startRates() {
    if (rateTimer) { rateTimer.stop(); rateTimer = null; }
    /* 速率数据由全局共享源驱动：WS 实时帧写入 state.latest.ifaces 与 state.ipRatesRows，
       本页不再各自请求 /api/snapshot 与 /api/ip-rates（与 IP 监控/统计侧栏/租约共用同一份）。
       rate-data 事件负责即时重绘；定时器只做 WS 断开时的低频兜底，TTL 会跳过重复请求。 */
    const tick = () => {
      /* 预览面板 / 后台标签里 document.hidden 可能为 true，不能用它做守卫，否则速率永远不刷新 */
      if (!data || !$('topoStage')) return;
      syncRateMaps();
      paintRates();
    };
    if (typeof window.loadRateData === 'function') window.loadRateData();
    tick();
    /* 预览面板 / 后台标签里 document.hidden 可能为 true，不能用它做守卫，否则速率永远不刷新 */
    if (rateTimer) rateTimer.stop();
    rateTimer = window.PageRuntime.interval(() => { if (typeof window.loadRateData === 'function') window.loadRateData(); }, 3000, { source: 'topo:rates', ignoreHidden: true });
  }
  /* 从共享源重建两张速率表：本机网口 + 按 IP 测速设备 */
  function syncRateMaps() {
    const ifaces = (state.latest && state.latest.ifaces) || [];
    rates = new Map(ifaces.map((i) => [i.name, { rxBps: i.rxBps || 0, txBps: i.txBps || 0 }]));
    ipRates = new Map();
    for (const r of (state.ipRatesRows || [])) {
      const rate = { rxBps: r.rxBps || 0, txBps: r.txBps || 0 };
      if (r.id) ipRates.set('id:' + r.id, rate);
      if (r.ip) ipRates.set(String(r.ip), rate);
    }
    /* 统计每个接口被几个节点引用：>=2 即为共享口（如 bridge1），禁用其作为单设备速率回退 */
    const ref = new Map();
    for (const n of allNodes()) {
      for (const k of [n.iface, n.parentPort]) {
        const key = String(k || '').trim(); if (!key) continue;
        ref.set(key, (ref.get(key) || 0) + 1);
      }
    }
    sharedIfaces = new Set([...ref].filter(([, c]) => c > 1).map(([k]) => k));
  }
  if (!window.__topoRateBound) {
    window.__topoRateBound = true;
    window.addEventListener('rate-data', () => {
      if (!data || !$('topoStage')) return;
      syncRateMaps();
      paintRates();
    });
  }
  function paintRates() {
    const stage = $('topoStage'); if (!stage) return;
    /* 只在值变化时写 DOM：600ms 一轮，避免无谓的 SVG 重绘 */
    const setText = (el, v) => { if (el && el.textContent !== v) el.textContent = v; };
    const setVar = (el, k, v) => { if (el && el.style.getPropertyValue(k) !== v) el.style.setProperty(k, v); };
    stage.querySelectorAll('.topo-node').forEach((g) => {
      const n = map.get(g.dataset.id); if (!n) return;
      const up = g.querySelector('.topo-rate.up'), down = g.querySelector('.topo-rate.down');
      const light = g.querySelector('.topo-light'), idle = g.querySelector('.topo-idle');
      const r = effectiveRate(n.id);
      const has = !!(r.rxBps || r.txBps);
      setText(up, has ? '↑' + fmtRate(r.txBps) : '');
      setText(down, has ? '↓' + fmtRate(r.rxBps) : '');
      /* 空闲标签与速率文字同步切换：有流量隐藏空闲，无流量显示空闲并清空速率，避免空白或残留 */
      if (idle) { const disp = has ? 'none' : ''; if (idle.style.display !== disp) idle.style.display = disp; }
      if (light) { const v = String(lightIntensity(r)); if (light.getAttribute('opacity') !== v) light.setAttribute('opacity', v); }
    });
    /* 连线流速由下级设备的下行速率决定，与父节点是否新增无关 */
    stage.querySelectorAll('.topo-link[data-to]').forEach((path) => {
      const dur = flowDuration(path.dataset.to);
      const on = dur > 0;
      path.classList.toggle('flowing', on);
      const flow = path.nextElementSibling && path.nextElementSibling.classList.contains('topo-flow') ? path.nextElementSibling : null;
      if (flow) {
        flow.classList.toggle('flowing', on);
        if (on) setVar(flow, '--flow-dur', dur.toFixed(2) + 's');
      }
    });
    const tbody = $('topoLinkRows');
    if (tbody) tbody.querySelectorAll('tr[data-node]').forEach((tr) => {
      const r = effectiveRate(tr.dataset.node);
      const has = !!(r.rxBps || r.txBps);
      setText(tr.querySelector('[data-link-rate]'), has ? '↓ ' + fmtRate(r.rxBps) : '—');
      setText(tr.querySelector('[data-link-up]'), has ? '↑ ' + fmtRate(r.txBps) : '');
    });
  }

  async function saveCustom(list) {
    const nodes2 = list || (data && data.custom) || [];
    try {
      const d = await api('/api/topology', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodes: nodes2 }) });
      if (data) { data.custom = d.nodes || nodes2; data.updatedAt = d.updatedAt; }
      /* linkType 已随 nodes 提交给 /api/topology；后端 clean() 会丢弃该字段，
         所以用提交前的 nodes2 另存本地映射，保证线型能跨刷新保留 */
      saveLocalMap(LINK_LOCAL_KEY(), nodes2, 'linkType');
      buildLayout(); draw(); syncIpAllSwitch();
      if (typeof window.__v2TopoKpiRefresh === 'function') window.__v2TopoKpiRefresh();
      return true;
    } catch (e) { toast(e.message, 'err'); return false; }
  }

  /* ---------- 图标库：列出已上传图标，点击即可复用（同图不重复上传） ---------- */
  function normIcons(list) {
    return (Array.isArray(list) ? list : []).map((x) => (typeof x === 'string'
      ? { name: x, url: '/api/topology/icon/' + encodeURIComponent(x), label: x.replace(/\.[^.]+$/, ''), usedBy: [], managed: false }
      : { ...x, usedBy: Array.isArray(x.usedBy) ? x.usedBy : [] }));
  }
  async function loadIconLib() {
    try {
      const d = await api('/api/topology/icons');
      iconLib = normIcons(d.icons);
      if (!iconLabel && iconUrl) {
        const hit = iconLib.find((x) => x.url === iconUrl);
        iconLabel = hit ? hit.label : '';
      }
    } catch (e) { iconLib = []; toast(e.message, 'err'); }
    renderIconLib();
  }
  function renderIconLib() {
    const box = $('tnIconLib'); if (!box) return;
    if (!iconLib.length) {
      PageRuntime.patch(box, `<div class="topo-icon-lib-empty">${esc(L('图标库为空。上传一张图片，或直接把 PNG/JPG/SVG 等图片放进 /data/topology-icons/ 目录后点「刷新」。', 'Library is empty. Upload an image, or drop PNG/JPG/SVG files into /data/topology-icons/ and click Refresh.'))}</div>`);
      return;
    }
    /* 图标库显示的是「当前拓扑画布上的设备数」，与画布口径一致：
       allNodes() 已按 MAC/IP 去重、并按当前租约过滤。后端 usedBy 是原始记录引用数
       （含历史/隐藏节点），只用于删除保护，不再作为这里的展示数字。 */
    const visible = {};
    if (data && typeof allNodes === 'function') {
      allNodes().forEach((n) => {
        const u = String(n.icon || '').trim().split('/').pop();
        if (u && u !== '<nil>') visible[u] = (visible[u] || 0) + 1;
      });
    }
    PageRuntime.patch(box, iconLib.map((it) => {
      const raw = Array.isArray(it.usedBy) ? it.usedBy.length : 0;
      const used = data ? (visible[it.name] || 0) : raw;
      const tip = used
        ? it.label + ' · ' + used + ' ' + L('台设备在用', 'devices')
        : it.label;
      return `
      <div class="topo-icon-item${it.url === iconUrl ? ' selected' : ''}" data-icon-url="${esc(it.url)}" data-icon-label="${esc(it.label)}" title="${esc(tip)}">
        <img src="${esc(it.url)}" alt="" loading="lazy">
        <span class="topo-icon-item-label">${esc(it.label)}</span>
        ${used ? `<span class="topo-icon-item-use">×${used}</span>` : ''}
        <span class="topo-icon-item-ops">
          <button type="button" data-icon-rename="${esc(it.name)}" title="${esc(L('重命名', 'Rename'))}">✎</button>
          <button type="button" data-icon-del="${esc(it.name)}" title="${esc(L('删除', 'Delete'))}">×</button>
        </span>
      </div>`;
    }).join(''));
  }
  function selectIcon(url, label) {
    iconUrl = url || ''; iconLabel = label || '';
    const img = $('tnIconPreview'), lab = $('tnIconLabel');
    if (img) { if (iconUrl) { img.src = iconUrl; img.hidden = false; } else img.hidden = true; }
    if (lab) lab.textContent = iconLabel || L('未选择（显示类型图标）', 'None (type badge shown)');
    renderIconLib();
  }
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }
  /* 大图先缩到 256px 内再上传：图标显示尺寸很小，缩小后既清晰又省空间 */
  async function shrinkIcon(file) {
    if (file.type === 'image/svg+xml' || file.size <= 120 * 1024) return file;
    try {
      const url = URL.createObjectURL(file);
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = url;
      });
      const w = img.naturalWidth, h = img.naturalHeight;
      URL.revokeObjectURL(url);
      if (!w || !h) return file;
      const scale = Math.min(1, 256 / Math.max(w, h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob || blob.size >= file.size) return file;
      return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.png', { type: 'image/png' });
    } catch (e) { return file; }
  }
  async function uploadIcon(file) {
    if (!file) return;
    const label = (($('tnIconName') && $('tnIconName').value) || '').trim();
    const prepared = await shrinkIcon(file);
    if (prepared.size > 900 * 1024) { toast(L('图片需小于 900KB', 'Image must be under 900KB'), 'err'); return; }
    try {
      const dataUrl = await fileToDataUrl(prepared);
      const d = await api('/api/topology/icon', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: dataUrl, label, fileName: file.name }) });
      iconLib = normIcons(d.icons || iconLib);
      selectIcon(d.url, d.label);
      const n = $('tnIconName'); if (n) n.value = '';
      toast(d.reused
        ? L('内容相同，已复用图标库中的现有图标', 'Identical image — reused the existing icon')
        : L('图标已上传，可直接给其它设备复用', 'Icon uploaded — reusable by other devices'), 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }
  async function renameIcon(name, el) {
    const item = el.closest('.topo-icon-item');
    const old = (iconLib.find((x) => x.name === name) || {}).label || name;
    const span = item && item.querySelector('.topo-icon-item-label');
    if (!span) return;
    const input = document.createElement('input');
    input.className = 'topo-icon-rename-input';
    input.value = old; input.maxLength = 40;
    span.replaceWith(input); input.focus(); input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return; done = true;
      const value = input.value.trim();
      let text = old;
      if (save && value && value !== old) {
        try {
          const d = await api('/api/topology/icon/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, label: value }) });
          iconLib = normIcons(d.icons || iconLib);
          const hit = iconLib.find((x) => x.name === name);
          text = hit ? hit.label : value;
          if (item) item.dataset.iconLabel = text;
          if (hit && hit.url === iconUrl) {
            iconLabel = hit.label;
            const lab = $('tnIconLabel'); if (lab) lab.textContent = hit.label;
          }
        } catch (e) { toast(e.message, 'err'); }
      }
      /* 只把输入框换回标签，不重建整个图标库 —— 否则会吞掉同一次点击（例如删除按钮） */
      const span = document.createElement('span');
      span.className = 'topo-icon-item-label';
      span.textContent = text;
      if (input.parentNode) input.replaceWith(span);
    };
    input.onblur = () => finish(true);
    input.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    };
  }
  async function deleteIcon(name) {
    const it = iconLib.find((x) => x.name === name) || {};
    const used = it.usedBy || [];
    let force = false;
    if (used.length) {
      if (!window.confirm(L('该图标正被以下设备使用：', 'Used by: ') + used.slice(0, 6).join('、') + '\n' +
        L('删除后会清空这些设备的图标，继续？', 'Deleting will clear the icon on those devices. Continue?'))) return;
      force = true;
    } else if (!window.confirm(L('从图标库删除这个图标？', 'Delete this icon from the library?'))) return;
    try {
      const d = await api('/api/topology/icon/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, force }) });
      iconLib = normIcons(d.icons || []);
      if (iconUrl && iconUrl.endsWith('/' + name)) selectIcon('', '');
      else renderIconLib();
      toast(force ? L('图标已删除，相关设备已恢复默认图标', 'Icon deleted; devices reverted to default badge')
        : L('图标已删除', 'Icon deleted'), 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  /* 为自动发现的节点建立可持久化的覆盖版本（同 id，custom 优先） */
  function overrideOf(n) {
    return { id: n.id, name: n.name, type: n.type, ip: n.ip || '', mac: n.mac || '', parent: n.parent || null,
      parentPort: n.parentPort || '', ports: Array.isArray(n.ports) ? n.ports.slice() : [],
      iface: n.iface || '', icon: n.icon || '', note: n.note || '',
      ipRate: !!n.ipRate,
      bypass: !!n.bypass,
      linkType: linkTypeOf(n),
      deleted: false };
  }

  /* 批量测速点选面板：一屏勾选要为哪些设备开启按 IP 实时测速 */
  function openRatePicker() {
    if (!data) { load(false).then(() => { if (data) openRatePicker(); }); return; }
    const nodes = allNodes().filter((n) => !n.deleted);
    if (!nodes.length) { toast(L('请先加载拓扑', 'Load the topology first'), 'err'); return; }
    const eligible = (n) => (n.mac && String(n.mac).trim()) || (n.ip && /^[a-zA-Z0-9_.:-]+$/.test(String(n.ip).trim()));
    const body = `
      <div class="rate-picker">
        <div class="rate-hero">
          <span class="rate-hero-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h4l3-8 6 16 3-8h4"/></svg></span>
          <div class="rate-hero-txt">
            <b>${esc(L('按 IP 实时测速', 'Live rate by IP'))}</b>
            <p>${esc(L('选择要在拓扑中实时显示速率的设备。仅读取连接表，不会修改路由器配置。', 'Choose devices to show live rates in the topology. Reads connection tables only, no router changes.'))}</p>
          </div>
          <span class="rate-counter"><b id="ratePicked">0</b><small>${esc(L('已开启', 'monitored'))}</small></span>
        </div>
        <div class="rate-bar">
          <label class="rate-search">
            <svg class="rate-search-ic" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
            <input type="text" id="rateSearch" placeholder="${esc(L('搜索设备名 / IP / MAC…', 'Search name / IP / MAC…'))}">
            <button class="rate-search-x" type="button" id="rateClear" tabindex="-1" aria-label="${esc(L('清空', 'Clear'))}" hidden>
              <svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>
            </button>
          </label>
          <div class="rate-acts">
            <button class="rate-chip" type="button" id="rateAll">${esc(L('全选', 'Select all'))}</button>
            <button class="rate-chip" type="button" id="rateNone">${esc(L('清空', 'Clear'))}</button>
          </div>
        </div>
        <div class="rate-list" id="rateList">
          ${nodes.map((n) => {
            const ok = eligible(n);
            return `<label class="rate-row${ok ? '' : ' is-off'}" data-name="${esc((n.name || '') + ' ' + (n.ip || '') + ' ' + (n.mac || '')).toLowerCase()}">
              ${n.icon ? `<img class="rate-row-ic" src="${esc(n.icon)}" alt="" loading="lazy">` : `<span class="rate-row-ic ph lg-${esc(n.type)}"></span>`}
              <span class="rate-row-main"><b>${esc(n.name || n.ip || n.id)}</b><small>${esc(n.ip || n.mac || L('未填地址', 'no address'))}${n.mac && n.ip ? ' · ' + esc(String(n.mac).slice(0, 8)) : ''} · ${esc(typeLabel(n.type))}</small></span>
              ${ok ? `<span class="rate-row-tag">${esc(typeLabel(n.type))}</span>` : `<span class="rate-row-tag warn">${esc(L('需填 IP / MAC', 'needs IP / MAC'))}</span>`}
              <span class="rate-row-switch upd-switch"><input type="checkbox" data-rate-id="${esc(n.id)}"${n.ipRate && ok ? ' checked' : ''}${ok ? '' : ' disabled'}><i></i></span>
            </label>`;
          }).join('')}
        </div>
        <div class="rate-note"><svg class="i" aria-hidden="true"><use href="#i-shield"/></svg><span>${esc(L('勾选状态会保存到本机 WebUI，所有浏览器同步生效。', 'Selections are saved to this WebUI and apply to all browsers.'))}</span></div>
      </div>`;
    const foot = `<span class="ui-summary" id="rateSummary"></span>
      <button class="btn" data-close type="button">${esc(L('取消', 'Cancel'))}</button>
      <button class="btn primary" id="rateSave" type="button">${esc(L('保存', 'Save'))}</button>`;
    UI.openModal({ title: L('批量设置按 IP 测速', 'Batch set per-IP monitoring'), body: body, foot: foot, onMount: (m) => {
      const boxes = [...m.querySelectorAll('[data-rate-id]')];
      const summary = m.querySelector('#rateSummary');
      const picked = m.querySelector('#ratePicked');
      const updateSummary = () => {
        const n = boxes.filter((b) => b.checked).length;
        PageRuntime.patch(summary, L('已选 <b>', 'Selected <b>') + n + L('</b> 台设备', '</b> devices'));
        if (picked) picked.textContent = String(n);
      };
      updateSummary();
      boxes.forEach((b) => b.onchange = updateSummary);
      m.querySelector('#rateAll').onclick = () => { boxes.forEach((b) => { if (!b.disabled) b.checked = true; }); updateSummary(); };
      m.querySelector('#rateNone').onclick = () => { boxes.forEach((b) => b.checked = false); updateSummary(); };
      const search = m.querySelector('#rateSearch');
      const clearBtn = m.querySelector('#rateClear');
      const applyFilter = () => {
        const q = search.value.trim().toLowerCase();
        m.querySelectorAll('.rate-row').forEach((row) => { row.style.display = !q || row.dataset.name.includes(q) ? '' : 'none'; });
        clearBtn.hidden = !search.value;
      };
      search.oninput = applyFilter;
      clearBtn.onclick = () => { search.value = ''; applyFilter(); search.focus(); };
      m.querySelector('[data-close]').onclick = UI.closeModal;
      m.querySelector('#rateSave').onclick = async () => {
        const chosen = new Set(boxes.filter((b) => b.checked).map((b) => b.dataset.rateId));
        const list = ((data && data.custom) || []).slice();
        const all = allNodes();
        for (const n of all) {
          if (!eligible(n) && chosen.has(n.id)) continue;
          const want = chosen.has(n.id);
          if (!!n.ipRate === want) continue;
          const idx = list.findIndex((x) => x.id === n.id);
          const item = idx >= 0 ? { ...list[idx] } : overrideOf(n);
          item.ipRate = want;
          if (idx >= 0) list[idx] = item; else list.push(item);
        }
        if (await saveCustom(list)) { UI.closeModal(); toast(L('测速设备已更新', 'Monitoring devices updated'), 'ok'); syncIpAllSwitch(); }
      };
      setTimeout(() => search.focus(), 50);
    } });
  }

  function openEditor(node) {
    if (!node) return;
    if (state.authRole === 'read') { toast(L('只读账户无法编辑网络设备', 'Read-only account'), 'err'); return; }
    /* 设备由 RouterOS 邻居与 DHCP 租约自动发现；双击只保存展示属性，不会新增设备 */
    const lease = leaseForNode(node);
    const hostName = (lease && lease.hostname) || node.name || '';
    const leaseComment = lease ? String(lease.comment || '') : '';
    const others = nodes.filter((n) => n.id !== node.id);
    const parentOpts = others.map((n) => `<option value="${esc(n.id)}"${node.parent === n.id ? ' selected' : ''}>${esc(n.name)}</option>`).join('');
    iconUrl = node.icon || '';
    iconLabel = (iconLib.find((x) => x.url === iconUrl) || {}).label || '';
    /* 旁路由用户在「层级关系」里自己选（作为目标设备的旁路），不是独立开关 */
    const relationDefault = node.bypass ? 'bypass' : (node.parent ? 'child' : 'top');
    const section = (num, title, sub, inner) => `<section class="te-sec"><div class="te-sec-head"><span class="te-sec-num">${num}</span><div><h4>${esc(title)}</h4><p>${esc(sub)}</p></div></div><div class="te-sec-body">${inner}</div></section>`;
    const field = (label, ctrl, hint) => `<div class="te-field"><label>${esc(label)}</label>${ctrl}${hint ? `<div class="te-hint">${esc(hint)}</div>` : ''}</div>`;
    /* 租约权威字段：主机名 / 备注 / IP / MAC 一律只读展示，不做成输入框（避免误以为能改） */
    const roVal = (v, empty) => v ? `<div class="te-ro">${esc(v)}</div>` : `<div class="te-ro te-ro-empty">${esc(empty || '—')}</div>`;
    const introHtml = `<div class="ui-intro"><div class="ui-intro-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8M12 18v3"/></svg></div>
      <div><b>${esc(L('编辑网络设备', 'Edit network device'))}</b><p>${esc(L('设备由 RouterOS 邻居与 DHCP 租约自动发现；主机名、备注、IP 与 MAC 均来自租约且不可修改。增删改租约请在「DHCP 与 DNS」页操作。', 'Devices are auto-discovered from RouterOS neighbours and DHCP leases; hostname, comment, IP and MAC all come from the lease and are read-only. Manage leases in DHCP & DNS.'))}</p></div></div>`;
    const body = introHtml + `<div class="topo-editor">
      ${section('1', L('基本信息', 'Basic info'), L('主机名、备注与地址来自 DHCP 租约，类型可调整', 'Hostname, comment and address come from the DHCP lease; type is editable'), `
        <div class="te-grid-2">
          ${field(L('主机名', 'Hostname'), roVal(hostName, L('未匹配 DHCP 租约', 'No matching DHCP lease')), L('来自该设备 DHCP 租约的 host-name，与「DHCP 与 DNS」页一致，不可修改', 'Hostname from the DHCP lease of this device, consistent with DHCP & DNS and read-only'))}
          ${field(L('备注', 'Comment'), roVal(leaseComment, L('未匹配 DHCP 租约', 'No matching DHCP lease')), L('自动读取 DHCP 租约的 comment，不可修改；如需修改请到「DHCP 与 DNS」页', 'Read from the DHCP lease comment and read-only; edit it in DHCP & DNS'))}
        </div>
        <div class="te-grid-2">
          ${field(L('MAC 地址', 'MAC address'), roVal(node.mac, L('未发现 MAC', 'No MAC')), L('设备唯一标识，来自 DHCP 租约 / 邻居发现，是租约匹配的锚点，不可编辑', 'Unique device identity from DHCP leases / neighbours; it is the lease match key and read-only'))}
          ${field(L('IP / 地址', 'IP / address'), roVal(node.ip, L('未发现地址', 'No address')), L('以 DHCP 租约为准（按 MAC 匹配），随租约自动变化，不可编辑；如需改地址请到「DHCP 与 DNS」页修改租约', 'Authoritative from the DHCP lease (matched by MAC), auto-updates with the lease and read-only; edit the lease in DHCP & DNS to change the address'))}
        </div>
        ${field(L('类型', 'Type'), `<select id="tnType">${TYPES.map((tp) => `<option value="${tp}"${node.type === tp ? ' selected' : ''}>${esc(typeLabel(tp))}</option>`).join('')}</select>`)}`)}
      ${section('2', L('层级与连接', 'Hierarchy & links'), L('决定设备在拓扑中的位置与连线', 'Where the device sits and how it connects'), `
        ${field(L('层级关系', 'Hierarchy'), `<select id="tnRelation">
          <option value="child"${relationDefault === 'child' ? ' selected' : ''}>${esc(L('作为目标设备的下级', 'Child of selected device'))}</option>
          <option value="bypass"${relationDefault === 'bypass' ? ' selected' : ''}>${esc(L('作为目标设备的旁路', 'Bypass of selected device'))}</option>
          <option value="parent">${esc(L('作为目标设备的上级', 'Parent of selected device'))}</option>
          <option value="top"${relationDefault === 'top' ? ' selected' : ''}>${esc(L('独立顶层', 'Standalone top level'))}</option>
        </select>`, L('选「旁路」后，本设备显示在目标设备左右下方、用虚线相连（如旁路由挂在主路由侧下方）；选「上级」可把现有设备挂到新设备下面', 'Choose "Bypass" to show this device below-left/right of the target with a dashed link (e.g. a旁router aside the main router); "Parent" puts a device under this one'))}
          ${field(L('链路类型', 'Link type'), `<select id="tnLinkType">
            <option value="physical"${linkTypeOf(node) === 'physical' ? ' selected' : ''}>${esc(L('物理链路（实线）', 'Physical (solid)'))}</option>
            <option value="wireless"${linkTypeOf(node) === 'wireless' ? ' selected' : ''}>${esc(L('无线链路（虚线）', 'Wireless (dashed)'))}</option>
          </select>`, L('决定与目标设备之间连线的样式与颜色；旁路设备自动使用旁路虚线', 'Sets the link style and color to the target; bypass devices always use the bypass dashed line'))}
        ${field(L('目标设备', 'Target device'), `<select id="tnParent">${parentOpts}</select>`)}
      `)}
      ${section('3', L('流量', 'Traffic'), L('选择实时速率的采集方式', 'Choose how the live rate is measured'), `
        ${field(L('实时测速（双栈聚合）', 'Live rate (dual-stack)'), `<label class="te-switch-row"><span class="te-switch-text"><b>${esc(L('按 IP 测速', 'Monitor by IP'))}</b><small>${esc(L('开启后按此设备 IP/MAC 聚合上下行，自动含 IPv4 + IPv6', 'Aggregate up/down by this device IP/MAC, auto IPv4 + IPv6'))}</small></span><span class="upd-switch"><input type="checkbox" id="tnIpRate"${node.ipRate ? ' checked' : ''}><i></i></span></label>`, L('填 MAC 即可从 DHCP 租约与 IPv6 邻居表自动发现该设备所有地址（含会变的 SLAAC IPv6），IPv4/IPv6 速率相加；没填 MAC 则用上方 IP。仅每秒读取连接表，不改路由器配置', 'With a MAC, all device addresses are auto-discovered from DHCP leases and IPv6 neighbours (including changing SLAAC IPv6), and IPv4/IPv6 rates are summed; otherwise the IP above is used. Reads the connection table once per second without changing router config'))}
      `)}
      ${section('4', L('设备图标', 'Device icon'), L('可从图标库复用，或直接上传', 'Reuse from library or upload a new one'), `
        <div class="topo-icon-picker">
          <div class="topo-icon-current">
            <img id="tnIconPreview" class="topo-icon-preview" ${iconUrl ? `src="${esc(iconUrl)}"` : 'hidden'} alt="preview">
            <div class="topo-icon-current-txt"><b id="tnIconLabel">${esc(iconLabel || L('未选择（显示类型图标）', 'None (type badge shown)'))}</b>
              <small>${esc(L('同一个图标可给多台设备复用，无需重复上传', 'One icon can be reused by many devices'))}</small></div>
            <button class="btn btn-sm" id="tnIconClear" type="button">${esc(L('移除', 'Remove'))}</button>
          </div>
          <div class="topo-icon-lib-head"><span>${esc(L('图标库', 'Icon library'))}<small> · ${esc(L('点击选择，或把图片放进 /data/topology-icons/ 后刷新', 'Click to pick; drop files into /data/topology-icons/ then refresh'))}</small></span>
            <button class="btn btn-sm" id="tnIconRefresh" type="button">${esc(L('刷新', 'Refresh'))}</button></div>
          <div class="topo-icon-lib" id="tnIconLib"><div class="topo-icon-lib-empty">${esc(L('加载中…', 'Loading…'))}</div></div>
          <div class="topo-icon-upload">
            <input id="tnIconName" type="text" maxlength="40" placeholder="${esc(L('图标名称（可选，如 iPhone）', 'Icon name (optional, e.g. iPhone)'))}">
            <label class="btn btn-sm" for="tnIconFile">＋ ${esc(L('上传新图标', 'Upload new'))}</label>
            <input id="tnIconFile" type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml" hidden>
            <span class="topo-hint">${esc(L('PNG/JPEG/WebP/GIF/SVG，<900KB；大图自动缩到 256px 内，内容相同的图片自动复用', 'PNG/JPEG/WebP/GIF/SVG, <900KB; large images shrink to 256px; identical images are reused'))}</span>
          </div>
        </div>`)}
    </div>`;
    const foot = `<span class="ui-summary">${esc(L('共 ', ''))}4 ${esc(L('个分区', ' sections'))}</span>
      <button class="btn" data-close type="button">${esc(L('取消', 'Cancel'))}</button><button class="btn primary" id="tnSave" type="button">${esc(L('保存', 'Save'))}</button>`;
    UI.openModal({ title: L('编辑网络设备', 'Edit network device'), body: body, foot: foot, onMount: () => {
      $('tnIconFile').onchange = (e) => uploadIcon(e.target.files[0]);
      $('tnIconClear').onclick = () => selectIcon('', '');
      $('tnIconRefresh').onclick = () => loadIconLib();
      $('tnIconLib').onclick = (e) => {
        const ren = e.target.closest('[data-icon-rename]');
        if (ren) { e.stopPropagation(); renameIcon(ren.dataset.iconRename, ren); return; }
        const del = e.target.closest('[data-icon-del]');
        if (del) { e.stopPropagation(); deleteIcon(del.dataset.iconDel); return; }
        const item = e.target.closest('.topo-icon-item');
        if (item) selectIcon(item.dataset.iconUrl, item.dataset.iconLabel);
      };
      loadIconLib();
      $('tnSave').onclick = async () => {
        const relation = $('tnRelation').value, targetId = $('tnParent').value;
        const myId = node.id;
        /* 编辑时保持原有上级，除非用户明确改了层级关系或目标设备。
           旁路与下级都指向「目标设备」作为 parent，仅视觉布局与连线样式不同。 */
        let parent = node.parent || null;
        if (relation === 'child' || relation === 'bypass') parent = targetId || null;
        else if (relation === 'top') parent = null;
        if (parent === myId || (parent && isDescendantOf(parent, myId))) {
          toast(L('该层级关系会形成循环', 'This hierarchy would create a cycle'), 'err'); return;
        }
        const item = {
          id: myId,
          /* 主机名 / 备注 / IP / MAC 均以 DHCP 租约为准（allNodes 已按 MAC 校正），只读且不在此写回 */
          name: hostName, type: $('tnType').value, ip: node.ip || '', mac: node.mac || '',
          parent, parentPort: node.parentPort || '',
          ports: Array.isArray(node.ports) ? node.ports.slice() : [],
          iface: node.iface || '', icon: iconUrl, note: node.note || '',
          ipRate: !!($('tnIpRate') && $('tnIpRate').checked),
          bypass: relation === 'bypass',
          linkType: ($('tnLinkType') && $('tnLinkType').value) || linkTypeOf(node),
          deleted: false,
        };
        const custom = ((data && data.custom) || []).slice();
        const idx = custom.findIndex((n) => n.id === item.id);
        if (idx >= 0) custom[idx] = item; else custom.push(item);
        /* 「作为上级」：把目标设备挂到本设备下；目标为自动节点时生成同 id 覆盖版本 */
        if (relation === 'parent' && targetId && targetId !== item.id) {
          const target = map.get(targetId);
          if (target && !isDescendantOf(node.id, targetId)) {
            const override = { id: target.id, name: target.name, type: target.type, ip: target.ip || '',
              parent: item.id, parentPort: target.parentPort || '', ports: Array.isArray(target.ports) ? target.ports : [],
              iface: target.iface || '', icon: target.icon || '', note: target.note || '',
              bypass: !!target.bypass, linkType: linkTypeOf(target),
              deleted: false };
            const ti = custom.findIndex((n) => n.id === targetId);
            if (ti >= 0) custom[ti] = { ...custom[ti], parent: item.id }; else custom.push(override);
          }
        }
        if (await saveCustom(custom)) { UI.closeModal(); selectedId = item.id; toast(L('已保存', 'Saved'), 'ok'); }
      };
      setTimeout(() => { const el = $('tnType'); if (el) el.focus(); }, 40);
    } });
  }

/* 窗口宽度变化后按新画布宽度重排，避免手机/分屏时拓扑被整体压得过小 */
  window.addEventListener('resize', () => {
    if (state.section !== 'topology' || !data || !nodes.length) return;
    clearTimeout(layoutResizeTimer);
    layoutResizeTimer = setTimeout(() => {
      const stage = $('topoStage');
      if (!stage) return;
      const w = stage.clientWidth;
      if (!w || Math.abs(w - layoutStageW) < 24) return;
      delete stage.dataset.centered;
      buildLayout(); fitView(); draw();
    }, 180);
  });
})();
