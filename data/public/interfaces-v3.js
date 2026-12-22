'use strict';
/* ============================================================
   Interfaces v3 · 接口与地址（设计稿 interfaces.html 卡片）
   - 接口列表卡片：接口 / 桥接（桥接只列 bridge 及成员）
   - 地址卡片：IPv4 / IPv6 / ARP / 邻居 / IPv6 邻居 / 地址池
     （地址列表 / IPv6 地址列表已移至防火墙「策略规则」，与 WinBox 位置一致）
   - 右侧栏：WAN 连接 / 错误与丢包
   全部数据来自真实 API：/api/snapshot（实时速率）+ /api/config?section=...
   ============================================================ */
(function () {
  const $ = (id) => document.getElementById(id);
  const ex = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const esc = ex;
  const ic = (id) => `<svg class="i" aria-hidden="true"><use href="#i-${id}"/></svg>`;
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d == null ? 0 : d); };
  /* L(zh,en) 复用 app.js 顶层定义；此处不再遮蔽它 */
  function relTime(ts) { if (!ts) return '—'; const s = Math.floor((Date.now() - ts) / 1000); if (s < 2) return L('刚刚', 'just now'); if (s < 60) return s + ' ' + L('秒前', 's ago'); return Math.round(s / 60) + ' ' + L('分钟前', 'min ago'); }
  /* 相对时间 + 精确时刻 title（悬停显示），纯展示，不改变相对文本 */
  function relTimeT(ts) {
    if (!ts) return esc(relTime(ts));
    const d = new Date(ts), p = (n) => String(n).padStart(2, '0');
    const abs = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    return '<span class="ui-rt" title="' + esc(abs) + '">' + esc(relTime(ts)) + '</span>';
  }

  /* ---------- 页签：接口卡片与地址卡片各自独立 ---------- */
  const IFACE_TABS = [['ifaces', '接口', 'Interfaces'], ['bridge', '桥接', 'Bridge']];
  const ADDR_TABS = [
    ['addrs', 'IPv4', 'IPv4'], ['ipv6', 'IPv6', 'IPv6'],
    ['arp', 'ARP', 'ARP'], ['neighbors', '邻居', 'Neighbors'],
    ['ipv6n', 'IPv6 邻居', 'IPv6 neighbors'], ['pools', '地址池', 'Pools'],
  ];
  const TABS = IFACE_TABS.concat(ADDR_TABS);
  const ADDR_SECTIONS = {
    addrs: 'ipAddresses', ipv6: 'ipv6Addresses', arp: 'arp', neighbors: 'neighbors', ipv6n: 'ipv6Neighbors',
    pools: 'pools', addrlists: 'addressLists', addrlists6: 'addressLists6',
  };
  const SEC_OF = { ifaces: 'interfaces', bridge: 'bridgePorts' };
  ADDR_TABS.forEach((t) => { SEC_OF[t[0]] = ADDR_SECTIONS[t[0]]; });
  function sectionOf(tab) { return SEC_OF[tab] || 'interfaces'; }
  const READONLY_TABS = ['arp', 'neighbors', 'ipv6n'];
  const ALL_SECTIONS = ['interfaces', 'bridgePorts', 'ipAddresses', 'ipv6Addresses', 'arp', 'neighbors', 'ipv6Neighbors', 'pools', 'addressLists', 'addressLists6'];
  const KEY_LABELS = { running: ['状态', 'Status'], disabled: ['禁用', 'Disabled'], dynamic: ['动态', 'Dynamic'], address: ['地址', 'Address'] };
  const FALLBACK_COLS = {
    addrs: [['address', '地址', 'Address'], ['interface', '接口', 'Interface'], ['network', '网络', 'Network'], ['comment', '备注', 'Comment']],
    ipv6: [['address', 'IPv6 地址', 'IPv6 address'], ['interface', '接口', 'Interface'], ['advertise', 'SLAAC', 'SLAAC'], ['comment', '备注', 'Comment']],
    bridge: [['interface', '端口', 'Port'], ['bridge', '桥接', 'Bridge'], ['role', '角色', 'Role'], ['state', '状态', 'State'], ['path-cost', '路径开销', 'Path cost'], ['edge', '边缘', 'Edge']],
    arp: [['address', 'IP 地址', 'IP'], ['mac-address', 'MAC', 'MAC'], ['interface', '接口', 'Interface'], ['dynamic', '动态', 'Dynamic'], ['complete', '完成', 'Complete']],
    neighbors: [['identity', '设备名', 'Identity'], ['address', '地址', 'Address'], ['mac-address', 'MAC', 'MAC'], ['interface', '接口', 'Interface'], ['platform', '平台', 'Platform']],
    ipv6n: [['address', 'IPv6 地址', 'IPv6'], ['mac-address', 'MAC', 'MAC'], ['interface', '接口', 'Interface'], ['status', '状态', 'Status']],
    pools: [['name', '名称', 'Name'], ['ranges', '范围', 'Ranges'], ['comment', '备注', 'Comment']],
    addrlists: [['list', '列表名', 'List'], ['address', '地址', 'Address'], ['timeout', '超时', 'Timeout'], ['comment', '备注', 'Comment']],
    addrlists6: [['list', '列表名', 'List'], ['address', 'IPv6 地址', 'IPv6 address'], ['timeout', '超时', 'Timeout'], ['comment', '备注', 'Comment']],
  };

  const IV = {
    tab: 'ifaces', addrTab: 'addrs', q: '', aq: '', filter: 'all',
    data: {}, loadedAt: 0, ifLoadedAt: 0, loading: false, pending: false, err: '', ipRates: [], softSig: '',
    spark: {}, sparkAt: 0,
    sparkLive: {}, /* 每秒滚动的实时缓冲，优先于历史序列驱动迷你图 */
    leases: [], /* DHCP 租约：地址池使用率按租约地址落点统计 */
  };

  /* ---------- 地址池使用率：把 ranges 解析成地址区间，按租约地址落点统计占用 ---------- */
  function ipToLong(ip) {
    const p = String(ip == null ? '' : ip).trim().split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
    return (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0);
  }
  function rangeBounds(range) {
    const s = String(range == null ? '' : range).trim();
    let m = s.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/);
    if (m) {
      const base = ipToLong(m[1]), bits = Number(m[2]);
      if (base == null || bits < 0 || bits > 32) return null;
      const size = Math.pow(2, 32 - bits);
      return [base, ((base + size - 1) >>> 0)];
    }
    m = s.match(/^(\d+\.\d+\.\d+\.\d+)\s*-\s*(\d+\.\d+\.\d+\.\d+)$/);
    if (m) {
      const a = ipToLong(m[1]), b = ipToLong(m[2]);
      return (a == null || b == null || b < a) ? null : [a, b];
    }
    const ip = ipToLong(s);
    return ip == null ? null : [ip, ip];
  }
  function poolUse(r) {
    const segs = String(r.ranges == null ? '' : r.ranges).split(',').map((x) => x.trim()).filter(Boolean);
    const bounds = segs.map(rangeBounds).filter(Boolean);
    if (!bounds.length) return null;
    const total = bounds.reduce((n, b) => n + (b[1] >= b[0] ? b[1] - b[0] + 1 : 0), 0);
    if (!total) return null;
    let used = 0, reserved = 0;
    (IV.leases || []).forEach((l) => {
      const ip = ipToLong(l.address);
      if (ip == null || !bounds.some((b) => ip >= b[0] && ip <= b[1])) return;
      if ('dynamic' in l && String(l.dynamic) === 'false') reserved++; else used++;
    });
    const pct = Math.min(100, Math.round((used + reserved) * 100 / total));
    return { total: total, used: used, reserved: reserved, pct: pct };
  }
  function poolUseHtml(r) {
    const u = poolUse(r);
    if (!u) return `<span class="iv-pool-use na">—</span>`;
    const level = u.pct >= 85 ? 'high' : (u.pct >= 60 ? 'mid' : 'ok');
    const tip = esc(L('已分配 ', 'Used ') + (u.used + u.reserved) + ' / ' + u.total + (u.reserved ? ' · ' + L('保留 ', 'reserved ') + u.reserved : ''));
    return `<span class="iv-pool-use ${level}" title="${tip}"><span class="iv-pool-bar"><i style="width:${Math.max(2, u.pct)}%"></i></span><span class="iv-pool-num">${u.pct}%</span></span>`;
  }
  /* 地址池 ranges：每段拆成「起 → 止 · N 个」胶囊，CIDR/单 IP 也能识别，与 DHCP 使用率卡一致 */
  function longToIp(n) {
    return [((n >>> 24) & 255), ((n >>> 16) & 255), ((n >>> 8) & 255), (n & 255)].join('.');
  }
  function poolRangesHtml(raw) {
    const segs = String(raw == null ? '' : raw).split(',').map((x) => x.trim()).filter(Boolean);
    if (!segs.length) return `<span class="iv-prange na">—</span>`;
    return `<span class="iv-pranges">${segs.map((s) => {
      const b = rangeBounds(s);
      if (!b) return `<span class="iv-prange raw">${ex(s)}</span>`;
      const count = b[1] >= b[0] ? b[1] - b[0] + 1 : 0;
      const shown = count > 999 ? count.toLocaleString('en-US') : String(count);
      return `<span class="iv-prange" title="${ex(s)}"><span class="iv-prange-ips"><b>${ex(longToIp(b[0]))}</b><i>→</i><b>${ex(longToIp(b[1]))}</b></span><small>${ex(shown)} ${esc(L('个', 'ips'))}</small></span>`;
    }).join('')}</span>`;
  }

  /* ---------- 接口走势：实时缓冲优先，历史序列兜底 ---------- */
  function sparkValues(name) {
    const live = IV.sparkLive[name];
    if (live && live.length >= 2) return live;
    const s = IV.spark[name];
    if (!s || s.length < 2) return [];
    return s;
  }
  function downsample(arr, n) {
    if (!arr || arr.length <= n) return arr || [];
    const out = [];
    for (let i = 0; i < n; i++) out.push(arr[Math.floor(i * arr.length / n)]);
    return out;
  }
  async function loadSpark() {
    try {
      const d = await api('/api/history?range=1h');
      const pts = (d && d.points) || [];
      const map = {};
      pts.forEach((p) => {
        const per = p.per || {};
        Object.keys(per).forEach((name) => {
          const v = num(per[name].rx) + num(per[name].tx);
          (map[name] || (map[name] = [])).push(v);
        });
      });
      Object.keys(map).forEach((k) => { map[k] = downsample(map[k], 24); });
      IV.spark = map;
      /* 首次用历史序列初始化实时缓冲，之后updateLive每秒滚动，不再被历史重载覆盖 */
      Object.keys(map).forEach((k) => { if (!IV.sparkLive[k]) IV.sparkLive[k] = map[k].slice(); });
      IV.sparkAt = Date.now();
    } catch (e) { IV.spark = {}; }
  }
  function sparkSvg(vals) {
    if (!vals || vals.length < 2) return '';
    const w = 60, h = 15;
    const max = Math.max.apply(null, vals) || 1;
    const pts = vals.map((v, i) => ((i / (vals.length - 1)) * w).toFixed(1) + ',' + (h - (v / max) * (h - 2) - 1).toFixed(1)).join(' ');
    return `<svg class="iv-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.4" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  function sparkCard(name, vals) {
    const peak = Math.max.apply(null, vals);
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    const cur = vals[vals.length - 1];
    return `<span class="iv-spark-card"><b>${ex(name)} · ${esc(L('实时走势', 'Live trend'))}</b><i>${esc(L('峰值', 'Peak'))} ${ex(fmtRate(peak))}</i><i>${esc(L('均值', 'Avg'))} ${ex(fmtRate(avg))}</i><i>${esc(L('当前', 'Now'))} ${ex(fmtRate(cur))}</i></span>`;
  }

  /* ---------- 加载：接口优先出，其余 section 并行 ---------- */
  async function loadAll(force, soft, ctx) {
    if (IV.loading) { if (force) IV.pending = true; return; }
    if (!force && IV.loadedAt && Date.now() - IV.loadedAt < 8000) { paint(); return; }
    IV.loading = true;
    const firstLoad = !IV.ifLoadedAt;
    const req = (s) => api('/api/config?section=' + s).catch(() => null);
    /* 接口单独优先，且立刻并发发起其余请求，不串行等待 */
    const prio = req('interfaces');
    const rest = Promise.all(ALL_SECTIONS.slice(1).map(req));
    /* 与拓扑/IP监控共用全局速率源，不再单独请求 /api/ip-rates */
    const ipr = typeof window.loadRateData === 'function' ? window.loadRateData().then(() => null) : Promise.resolve(null);
    /* 近 1 小时接口走势，与其余请求并发 */
    const spr = loadSpark();
    /* DHCP 租约：地址池使用率用，失败不影响接口页 */
    const leaseReq = req('dhcpLeases');
    try {
      const r = await prio;
      if (r && Array.isArray(r.rows)) { IV.data.interfaces = r.rows; IV.ifLoadedAt = Date.now(); }
      IV.err = '';
      if (firstLoad && state.section === 'interfacesCenter') paint(); /* 接口数据先渲染 */
      const [results, leaseRes] = await Promise.all([rest, ipr, spr, leaseReq]);
      ALL_SECTIONS.slice(1).forEach((s, i) => { IV.data[s] = (results[i] && results[i].rows) || []; });
      IV.leases = (leaseRes && leaseRes.rows) || [];
      IV.ipRates = (state.ipRatesRows || []).slice();
      IV.loadedAt = Date.now();
      if (state.section === 'interfacesCenter' && (!ctx || ctx.isCurrent())) paintIfChanged(soft);
    } catch (e) { IV.err = (e && e.message) || '加载失败'; }
    IV.loading = false;
    if (state.section === 'interfacesCenter' && (!ctx || ctx.isCurrent())) { paintIfChanged(soft); updateLive(); }
    if (IV.pending) { IV.pending = false; loadAll(true); }
  }

  /* ---------- schema 动态列 ---------- */
  function schemaSection(id) {
    const list = (state.schema && state.schema.sections) || [];
    return list.find((s) => s.id === id) || null;
  }
  function columnsFor(tab) {
    const sec = schemaSection(sectionOf(tab));
    const out = [];
    if (sec && Array.isArray(sec.columns)) {
      sec.columns.forEach((k) => {
        if (k === '.id') return;
        const f = (sec.fields || []).find((x) => x.key === k);
        const kl = KEY_LABELS[k];
        out.push([k, f && f.label ? L(f.label.zh, f.label.en) : (kl ? L(kl[0], kl[1]) : k)]);
      });
    }
    if (out.length) return out;
    return (FALLBACK_COLS[tab] || [['name', 'Name', 'Name']]).map(([k, zh, en]) => [k, L(zh, en)]);
  }

  /* ---------- 数据辅助 ---------- */
  function ifaceBadge(name, type) {
    const s = String(name || '');
    let k = 'eth', t = 'eth';
    if (/^bridge|^br/i.test(s) || /bridge/i.test(String(type || ''))) { k = 'br'; t = 'br'; }
    else if (/ppp|pppoe/i.test(s)) { k = 'ppp'; t = 'ppp'; }
    else if (/^wg|wireguard/i.test(s)) { k = 'wg'; t = 'wg'; }
    else if (/^lo$/i.test(s)) { k = 'lo'; t = 'lo'; }
    else if (/vlan/i.test(s)) { k = 'vlan'; t = 'vlan'; }
    else if (/ether|ethernet/i.test(s + ' ' + String(type || ''))) { k = 'eth'; t = 'eth'; }
    return `<span class="if-badge ${k}">${t}</span>`;
  }
  function fmtRate(bps) {
    const n = num(bps), u = ['bps', 'Kbps', 'Mbps', 'Gbps']; let i = 0, v = n;
    while (v >= 1000 && i < u.length - 1) { v /= 1000; i++; }
    return v.toFixed(v >= 100 ? 0 : 1) + ' ' + u[i];
  }
  function fmtBytes(b) {
    const n = num(b), u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0, v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return v.toFixed(v >= 100 ? 0 : 1) + ' ' + u[i];
  }
  /* MTU 胶囊：≥9000 标巨帧（紫），标准 1500 灰，其它蓝 */
  function mtuTag(v) {
    const n = Number(String(v == null ? '' : v).trim() || 1500);
    const txt = Number.isFinite(n) ? String(n) : String(v || '1500');
    if (Number.isFinite(n) && n >= 9000) return `<span class="iv-mtu jumbo" title="MTU ${ex(txt)}">MTU ${ex(txt)} · ${esc(L('巨帧', 'Jumbo'))}</span>`;
    if (Number.isFinite(n) && n === 1500) return `<span class="iv-mtu">MTU 1500</span>`;
    return `<span class="iv-mtu odd" title="MTU ${ex(txt)}">MTU ${ex(txt)}</span>`;
  }
  function ifaceState(i) {
    const hasR = i && (i.running === 'true' || i.running === false || i.running === true || i.running === 'false');
    if (i && (i.disabled === 'true' || i.disabled === true)) return { t: L('禁用', 'Disabled'), d: 'is-muted' };
    if (!hasR) return { t: L('未知', 'Unknown'), d: 'is-amber' };
    return (i.running === 'true' || i.running === true) ? { t: 'UP', d: 'is-green' } : { t: 'DOWN', d: 'is-red' };
  }
  function liveIfaces() { return (state.latest && state.latest.ifaces) || []; }
  function ifaceRaw(name) { return liveIfaces().find((i) => i.name === name) || {}; }
  function addrsFor(name) {
    return {
      v4: (IV.data.ipAddresses || []).filter((a) => a.interface === name),
      v6: (IV.data.ipv6Addresses || []).filter((a) => a.interface === name),
    };
  }
  function isLinkLocal(a) { return /^fe[89ab][0-9a-f]:/i.test(String(a || '')); }
  function isPrivateIp(ip) {
    return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.64\.)/.test(String(ip || ''))
      || /^fe[89ab]/i.test(String(ip || '')) || /^(::1|fc|fd)/i.test(String(ip || ''));
  }
  /* IPv6 全球单播地址（公网）：2000::/3。排除 link-local(fe80)、ULA(fc/fd)、回环与 IPv4 映射地址。 */
  function isGlobalIPv6(ip) {
    const s = String(ip || '');
    if (s.indexOf(':') < 0 || !/^[0-9a-f:]+$/i.test(s)) return false;
    const h = parseInt(s.split(':')[0], 16);
    return h >= 0x2000 && h <= 0x3fff;
  }
  /* 按角色筛选地址。IPv6 一律只认公网 GUA（2000::/3）：
     ULA(fc/fd)、fe80 链路本地、回环都不算公网，一律不显示；
     某口没有公网 IPv6 时，IPv6 部分就为空（不会拿私网 IPv6 充数）。
     - wan  ：全部 IPv4（私网/公网）+ 公网 IPv6；有公网 IPv6 时优先展示它
     - wan6 ：只要公网 IPv6，不含 IPv4 */
  function wanAddrs(name, role) {
    const a = addrsFor(name);
    const all = a.v4.concat(a.v6).map((r) => {
      const address = String(r.address || '');
      const slash = address.indexOf('/');
      const ip = slash >= 0 ? address.slice(0, slash) : address;
      return {
        address, ip,
        prefix: slash >= 0 ? address.slice(slash) : '',
        dynamic: r.dynamic === 'true' || r.dynamic === true,
        v6: ip.indexOf(':') >= 0,
      };
    }).filter((x) => x.ip);
    /* 只保留公网 IPv6，私网/链路本地/ULA 直接丢弃 */
    const publicV6 = all.filter((x) => x.v6 && isGlobalIPv6(x.ip));
    if (role === 'wan6') return publicV6;
    /* wan：公网 IPv6 优先，其后全部 IPv4；无公网 IPv6 时列表里就没有 IPv6 */
    return publicV6.concat(all.filter((x) => !x.v6));
  }

  /* 实时速率：下方所有接口 rx/tx 之和；共享速率源无数据时回退到测速主机汇总 */
  function rateSources() {
    const ifaces = liveIfaces();
    if (ifaces.length) {
      return {
        rx: ifaces.reduce((s, i) => s + num(i.rxBps), 0),
        tx: ifaces.reduce((s, i) => s + num(i.txBps), 0),
      };
    }
    const rows = IV.ipRates || [];
    return {
      rx: rows.reduce((s, r) => s + num(r.rxBps), 0),
      tx: rows.reduce((s, r) => s + num(r.txBps), 0),
    };
  }
  /* 勾选状态：用户显式保存过就以保存值为准（含保存成空）；从未存过时按 pppoe-* 命名约定兜底，
     避免换浏览器/清缓存后仪表盘误报「未勾选 WAN」。只回落 pppoe-*，不碰 ether1。 */
  function wanStoredNames() {
    try {
      const raw = localStorage.getItem('ros-center-wan');
      if (raw == null) return null; /* 从未显式保存 */
      const c = JSON.parse(raw);
      if (c && Array.isArray(c.names)) return c.names.map(String).filter(Boolean);
      if (c && c.name) return [String(c.name)];
      return [];
    } catch (e) { return null; }
  }
  function wanFallbackNames() {
    return liveIfaces().filter((i) => /^pppoe-/i.test(String(i.name || ''))).map((i) => String(i.name));
  }
  function wanNames() {
    const stored = wanStoredNames();
    return stored != null ? stored : wanFallbackNames();
  }
  function wanName() {
    const names = wanNames();
    return names.length ? names[0] : '—';
  }
  function isWanName(name) { return wanNames().indexOf(String(name)) >= 0; }
  /* 只改本浏览器的 WAN 标记，绝不写 RouterOS、不触发接口重启 */
  function toggleWanName(name) {
    name = String(name || '');
    const names = wanNames(), i = names.indexOf(name);
    if (i >= 0) names.splice(i, 1); else names.push(name);
    let capMbps = 100;
    try { const c = JSON.parse(localStorage.getItem('ros-center-wan') || 'null'); if (c && Number(c.capMbps) > 0) capMbps = Number(c.capMbps); } catch (e) { /* ignore */ }
    try {
      localStorage.setItem('ros-center-wan', JSON.stringify({
        names, name: names.length ? names[0] : '', capMbps,
      }));
    } catch (e) { /* ignore */ }
    UI.toast(names.length ? L('已标记为 WAN 口', 'Marked as WAN') : L('已取消 WAN 口', 'WAN mark removed'), 'ok');
    paint();
  }
  /* WAN6：独立勾选「承载公网 IPv6 的口」（常见是 LAN 口从上层拿到 IPv6 前缀）。
     存储与 ros-center-wan 完全分开，不影响 WAN 速率/带宽计算。 */
  function wan6Names() {
    try {
      const c = JSON.parse(localStorage.getItem('ros-center-wan6') || 'null');
      if (c && Array.isArray(c.names)) return c.names.map(String).filter(Boolean);
      if (c && c.name) return [String(c.name)];
    } catch (e) { /* ignore */ }
    return [];
  }
  function isWan6Name(name) { return wan6Names().indexOf(String(name)) >= 0; }
  function toggleWan6Name(name) {
    name = String(name || '');
    const names = wan6Names(), i = names.indexOf(name);
    if (i >= 0) names.splice(i, 1); else names.push(name);
    try { localStorage.setItem('ros-center-wan6', JSON.stringify({ names })); } catch (e) { /* ignore */ }
    UI.toast(names.length ? L('已标记为 WAN6 口', 'Marked as WAN6') : L('已取消 WAN6 口', 'WAN6 mark removed'), 'ok');
    paint();
  }
  function wanSpeed(name) {
    try { const c = JSON.parse(localStorage.getItem('ros-center-wan-speeds') || '{}'); return num(c[name], 0) || Math.round(num(ifaceRaw(name).linkBps) / 1e6) || 1000; } catch (e) { return 1000; }
  }
  function saveWanSpeed(name, mbps) {
    try { const c = JSON.parse(localStorage.getItem('ros-center-wan-speeds') || '{}'); c[name] = mbps; localStorage.setItem('ros-center-wan-speeds', JSON.stringify(c)); } catch (e) { /* ignore */ }
  }

  /* ---------- 行过滤 ---------- */
  function queryFor(tab) {
    return (IFACE_TABS.some((t) => t[0] === tab) ? IV.q : IV.aq).trim().toLowerCase();
  }
  function matchQuery(r, q) {
    return !q || Object.values(r).some((v) => String(v == null ? '' : v).toLowerCase().indexOf(q) >= 0);
  }
  function ifaceBase() {
    const cfg = IV.data.interfaces || [];
    return cfg.length ? cfg : liveIfaces();
  }
  function ifaceRows() {
    let rows = ifaceBase().slice();
    if (IV.filter === 'physical') rows = rows.filter((r) => /ether|ethernet/i.test(r.type || r.name || ''));
    else if (IV.filter === 'logical') rows = rows.filter((r) => /bridge|pppoe|wireguard|vlan|loopback|^lo$/i.test((r.type || '') + ' ' + r.name));
    const q = IV.q.trim().toLowerCase();
    if (q) rows = rows.filter((r) => [r.name, r.type, r.comment, r['mac-address']].some((v) => String(v || '').toLowerCase().indexOf(q) >= 0));
    return rows;
  }
  /* 桥接分页列 /interface/bridge/port：端口、角色、状态、路径开销、边缘 */
  function bridgePortRows() {
    const q = queryFor('bridge');
    return (IV.data.bridgePorts || []).filter((r) => matchQuery(r, q));
  }
  function bridgeIfaces() {
    return ifaceBase().filter((r) => /bridge/i.test(String(r.type || '')) || /^bridge/i.test(String(r.name || '')));
  }
  function portStatus(p) {
    const state = String(p.state || '').toLowerCase();
    const st = String(p.status || '').toLowerCase();
    if (p.disabled === 'true' || p.disabled === true) return { t: L('已禁用', 'Disabled'), d: 'is-muted' };
    if (state === 'forwarding' || (!state && st === 'in-bridge')) return { t: L('转发', 'Forwarding'), d: 'is-green' };
    if (state === 'blocking' || state === 'discarding') return { t: L('阻塞', 'Blocking'), d: 'is-amber' };
    if (state === 'learning') return { t: L('学习', 'Learning'), d: 'is-amber' };
    if (state === 'listening') return { t: L('侦听', 'Listening'), d: 'is-amber' };
    if (state === 'disabled' || st === 'inactive') return { t: L('未启用', 'Inactive'), d: 'is-red' };
    return { t: L('未知', 'Unknown'), d: 'is-muted' };
  }
  function portRateText(p) {
    const live = ifaceRaw(p.interface);
    const rate = p.rate ? String(p.rate) : (live.linkBps ? fmtRate(live.linkBps) : '');
    const duplex = p['full-duplex'] === 'true' ? L('全双工', 'full-duplex')
      : p['full-duplex'] === 'false' ? L('半双工', 'half-duplex') : '';
    return [rate, duplex].filter(Boolean).join(' · ');
  }
  /* 桥接端口速率富渲染：速率蓝胶囊 + 双工灰标 + HW 硬件卸载角标 */
  function portRateHtml(p) {
    const live = ifaceRaw(p.interface);
    const rate = p.rate ? String(p.rate) : (live.linkBps ? fmtRate(live.linkBps) : '');
    const fd = String(p['full-duplex'] || '').toLowerCase();
    const hw = p.hw === 'true' || p.hw === true;
    const out = [];
    if (rate) out.push(`<span class="br-rate">${ex(rate)}</span>`);
    if (fd === 'true') out.push(`<span class="br-duplex">${esc(L('全双工', 'Full-duplex'))}</span>`);
    else if (fd === 'false') out.push(`<span class="br-duplex half">${esc(L('半双工', 'Half-duplex'))}</span>`);
    if (hw) out.push(`<span class="br-hw" title="${esc(L('硬件卸载', 'Hardware offload'))}">HW</span>`);
    return out.length ? `<span class="br-rate-line">${out.join('')}</span>` : '';
  }
  function edgeLabel(v) {
    const s = String(v || '').toLowerCase();
    if (s === 'yes' || s === 'true') return L('是', 'Yes');
    if (s === 'no' || s === 'false') return L('否', 'No');
    if (s === 'auto') return L('自动', 'Auto');
    return v || '—';
  }
  /* 桥接端口 RSTP 角色：分色胶囊，一眼识别根口 / 指定口 / 备份口 */
  function bridgeRoleBadge(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (!s) return `<span class="br-role grey">—</span>`;
    if (s === 'root') return `<span class="br-role amber">${esc(L('根端口', 'Root'))}</span>`;
    if (s === 'designated' || s === 'designated-port') return `<span class="br-role blue">${esc(L('指定端口', 'Designated'))}</span>`;
    if (s === 'backup' || s === 'backup-port') return `<span class="br-role grey">${esc(L('备份端口', 'Backup'))}</span>`;
    if (s === 'disabled') return `<span class="br-role red">${esc(L('已禁用', 'Disabled'))}</span>`;
    return `<span class="br-role grey">${ex(v)}</span>`;
  }
  /* 边缘端口：yes/true 显示 EDGE 标，其余显示短标签 */
  function bridgeEdgeTag(v) {
    const s = String(v || '').toLowerCase();
    if (s === 'yes' || s === 'true') return `<span class="br-edge">EDGE</span>`;
    if (s === 'auto') return `<span class="br-edge auto-cap">${esc(L('自动', 'Auto'))}</span>`;
    return `<span class="br-edge off">${esc(edgeLabel(v))}</span>`;
  }
  /* 路径开销：数字做成“开销 N”中性胶囊，留空/自动时灰色“自动”胶囊，避免与阻塞琥珀撞色 */
  function bridgeCostTag(v) {
    const s = String(v == null ? '' : v).trim();
    if (/^\d+$/.test(s)) return `<span class="br-cost" title="${esc(L('路径开销', 'Path cost'))}">${esc(L('开销', 'Cost'))} ${Number(s).toLocaleString('en-US')}</span>`;
    return `<span class="br-cost auto">${esc(s || L('自动', 'Auto'))}</span>`;
  }
  /* 桥接端口副行：帧类型 + PVID 胶囊，补充角色表之外的 VLAN 入口信息 */
  function bridgeFrameTag(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (!s || s === 'admit-all') return `<span class="br-meta-chip">${esc(L('全部帧', 'All'))}</span>`;
    if (/untagged/.test(s)) return `<span class="br-meta-chip warn">${esc(L('仅未标记', 'Untagged'))}</span>`;
    if (/tagged/.test(s)) return `<span class="br-meta-chip info">${esc(L('仅标记', 'Tagged'))}</span>`;
    return `<span class="br-meta-chip">${ex(v)}</span>`;
  }
  function bridgeMetaRow(p) {
    return `<div class="br-meta-row">${bridgeFrameTag(p['frame-types'])}<span class="br-meta-pvid">PVID ${ex(p.pvid || '1')}</span></div>`;
  }
  /* 地址列表：单 IP / CIDR / 地址段按类型分色胶囊，超过 3 个折叠为 +N 避免撑高行 */
  function addrListHtml(raw, is6) {
    const parts = String(raw == null ? '' : raw).split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return `<span class="mono">—</span>`;
    const toneOf = (s) => {
      if (is6 || s.indexOf(':') >= 0) return 'v6';
      if (/\d+\s*-\s*\d+/.test(s)) return 'range';
      if (s.indexOf('/') >= 0) return 'cidr';
      return 'ip';
    };
    const shown = parts.slice(0, 3).map((s) => `<span class="iv-addr ${toneOf(s)}" title="${ex(s)}">${ex(s)}</span>`).join('');
    const more = parts.length > 3 ? `<span class="iv-addr more" title="${ex(parts.slice(3).join(', '))}">+${parts.length - 3}</span>` : '';
    return `<span class="iv-addr-list">${shown}${more}</span>`;
  }
  function genericRows(tab) {
    return (IV.data[sectionOf(tab)] || []).slice().filter((r) => matchQuery(r, queryFor(tab)));
  }

  /* ---------- 骨架屏 ---------- */
  function skeletonRows(n, cols) {
    let out = '';
    for (let i = 0; i < n; i++) {
      let cells = '';
      for (let j = 0; j < cols; j++) cells += `<td><span class="sk sk-line w${[55, 40, 70][j % 3]}"></span></td>`;
      out += `<tr class="iv-skel">${cells}<td></td></tr>`;
    }
    return out;
  }

  /* ---------- 工具栏 ---------- */
  function toolbarHtml(scope) {
    if (scope === 'addr') {
      const arpN = (IV.data.arp || []).length, nbN = (IV.data.neighbors || []).length;
      return `<div class="toolbar">
        <label class="field">${ic('search')}<input id="ivAddrSearch" placeholder="${esc(L('搜索地址、接口或 MAC…', 'Search address, interface or MAC…'))}" value="${ex(IV.aq)}"></label>
        <span class="toolbar-note">ARP <b>${arpN}</b> · ${esc(L('邻居', 'Neighbors'))} <b>${nbN}</b></span>
        <span class="spacer"></span>
        ${canEditNow() ? `<button class="btn" type="button" data-act="iv-add" data-scope="addr">${ic('plus')}${esc(L('新增', 'Add'))}</button>` : ''}
      </div>`;
    }
    const chips = IV.tab === 'ifaces'
      ? `<div class="chips">
        <button class="chip ${IV.filter === 'all' ? 'on' : ''}" type="button" data-act="iv-filter" data-filter="all">${esc(L('全部', 'All'))}</button>
        <button class="chip ${IV.filter === 'physical' ? 'on' : ''}" type="button" data-act="iv-filter" data-filter="physical">${esc(L('物理', 'Physical'))}</button>
        <button class="chip ${IV.filter === 'logical' ? 'on' : ''}" type="button" data-act="iv-filter" data-filter="logical">${esc(L('逻辑', 'Logical'))}</button>
      </div>`
      : `<div class="chips"><span class="chain">${esc(L('桥接端口', 'Bridge ports'))}</span></div>`;
    return `<div class="toolbar">
      <label class="field">${ic('search')}<input id="ivSearch" placeholder="${esc(L('搜索接口、地址或类型…', 'Search interface, address or type…'))}" value="${ex(IV.q)}"></label>
      ${chips}
      <span class="spacer"></span>
      ${canEditNow() ? `<button class="btn" type="button" data-act="iv-add" data-scope="if">${ic('plus')}${esc(L('新增', 'Add'))}</button>` : ''}
    </div>`;
  }

  /* 设计稿风格表尾：左侧统计摘要，右侧上下文操作链接 */
  function footFor(tab, rows, scrollMode) {
    const ifTab = tab === 'ifaces' || tab === 'bridge';
    const scrollHint = scrollMode ? `<span class="ui-scroll-hint">${esc(L('向下滚动浏览全部', 'Scroll to browse all'))}</span>` : '';
    const time = relTimeT(ifTab ? IV.ifLoadedAt : IV.loadedAt);
    if (tab === 'ifaces') {
      return `<div class="table-foot"><span>${esc(L('显示', 'Showing'))} ${rows.length} / ${ifaceBase().length} · ${time}</span>
        <button class="link" type="button" data-act="iv-goto-logs">${esc(L('接口日志', 'Interface log'))}${ic('chevron')}</button></div>`;
    }
    if (tab === 'bridge') {
      const total = rows.length;
      const up = rows.filter((r) => portStatus(r).d === 'is-green').length;
      const summary = `${total} ${L('个端口', 'ports')} · ${up === total ? L('全部转发', 'All forwarding') : L(`${up} 个转发`, `${up} forwarding`)}`;
      const br = bridgeIfaces()[0] || {};
      return `<div class="table-foot"><span>${esc(summary)} · ${time}</span>
        ${br.name && canEditNow() ? `<button class="link" type="button" data-act="iv-row-edit" data-tab="ifaces" data-id="${ex(br['.id'] || '')}" data-name="${ex(br.name)}">${esc(L('STP 设置', 'STP settings'))}${ic('chevron')}</button>` : ''}</div>`;
    }
    const countText = `${rows.length} ${tab === 'addrs' ? L('个地址', 'addresses') : L('条记录', 'entries')}`
      + (tab === 'addrs' ? ` · ${(IV.data.ipv6Addresses || []).length ? 'IPv6 ' + (IV.data.ipv6Addresses || []).length : L('IPv6 未配置', 'IPv6 not configured')}` : '');
    const canAdd = canEditNow() && ['addrs', 'ipv6', 'pools', 'addrlists', 'addrlists6'].includes(tab);
    const label = tab === 'addrs' ? L('添加地址', 'Add address') : L('新增', 'Add');
    return `<div class="table-foot"><span>${esc(countText)} · ${time}</span>
      ${canAdd ? `<button class="link" type="button" data-act="iv-add" data-scope="addr">${esc(label)}${ic('chevron')}</button>` : ''}${scrollHint}</div>`;
  }

  /* ---------- 面板 ---------- */
  function ifacesPanel() {
    if (!IV.ifLoadedAt && !(IV.data.interfaces || []).length && !liveIfaces().length) {
      const head = `<colgroup><col style="width:25%"><col style="width:9%"><col style="width:21%"><col style="width:16%"><col style="width:13%"><col></colgroup>
        <thead><tr><th>${esc(L('接口', 'Interface'))}</th><th>${esc(L('状态', 'Status'))}</th><th>${esc(L('地址', 'Address'))}</th><th class="r">${esc(L('实时速率', 'Live rate'))}</th><th class="r">${esc(L('累计', 'Total'))}</th><th></th></tr></thead>`;
      return `<div class="table-scroll"><table class="dt">${head}<tbody>${skeletonRows(6, 5)}</tbody></table></div>`;
    }
    const rows = ifaceRows();
    const body = rows.map((r) => {
      const name = r.name || '—';
      const live = ifaceRaw(name), st = ifaceState(Object.assign({}, r, live));
      const a = addrsFor(name);
      const addr = a.v4[0] ? a.v4[0].address : (a.v6[0] ? a.v6[0].address : '—');
      const addrSub = a.v4.length + a.v6.length ? (a.v4.length + a.v6.length) + ' ' + L('个地址', 'addresses') : (r.comment || r.type || '');
      const rx = fmtRate(live.rxBps), tx = fmtRate(live.txBps);
      const total = (live.rxBytes == null && live.txBytes == null) ? '—' : fmtBytes(num(live.rxBytes) + num(live.txBytes));
      const vals = sparkValues(name);
      const spark = vals.length > 1 ? `<span class="iv-spark-wrap" data-iv-spark="${ex(name)}">${sparkSvg(vals)}${sparkCard(name, vals)}</span>` : '';
      const wanTags = `<span class="iv-wantags"><button type="button" class="iv-wantag ${isWanName(name) ? 'on' : ''}" data-act="iv-tag-wan" data-name="${ex(name)}" title="${esc(L('切换 WAN 口标记', 'Toggle WAN mark'))}">WAN</button><button type="button" class="iv-wantag w6 ${isWan6Name(name) ? 'on' : ''}" data-act="iv-tag-wan6" data-name="${ex(name)}" title="${esc(L('切换 WAN6 口标记', 'Toggle WAN6 mark'))}">WAN6</button></span>`;
      return `<tr>
        <td><div class="if-name">${ifaceBadge(name, r.type)}<div><b>${ex(name)}</b><small>${ex(r.type || 'Ethernet')} · ${mtuTag(r.mtu)}</small>${wanTags}</div></div></td>
        <td><span class="status"><span class="dot ${st.d}"></span>${st.t}</span></td>
        <td><div class="cell"><b class="addr">${ex(addr)}</b><small>${ex(addrSub)}</small></div></td>
        <td class="r" data-iv-rate="${ex(name)}"><div class="cell-num"><b class="rate-down">↓ ${ex(rx)}</b><small class="rate-up">↑ ${ex(tx)}</small></div>${spark}</td><td class="r num" data-iv-total="${ex(name)}">${ex(total)}</td>
        <td><button class="row-more" type="button" data-act="iv-more" data-tab="ifaces" data-id="${ex(r['.id'] || '')}" data-name="${ex(name)}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td>
      </tr>`;
    }).join('');
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:25%"><col style="width:9%"><col style="width:21%"><col style="width:16%"><col style="width:13%"><col></colgroup>
      <thead><tr><th>${esc(L('接口', 'Interface'))}</th><th>${esc(L('状态', 'Status'))}</th><th>${esc(L('地址', 'Address'))}</th><th class="r">${esc(L('实时速率', 'Live rate'))}</th><th class="r">${esc(L('累计', 'Total'))}</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="6" style="text-align:center;color:var(--v2-faint);padding:28px">${esc(L('暂无接口', 'No interfaces'))}</td></tr>`}</tbody></table></div>
      ${footFor('ifaces', rows)}`;
  }
  function bridgePanel(rows) {
    if (!IV.loadedAt && !rows.length) {
      const head = `<thead><tr><th>${esc(L('端口', 'Port'))}</th><th>${esc(L('角色', 'Role'))}</th><th>${esc(L('状态', 'State'))}</th><th>${esc(L('路径开销', 'Path cost'))}</th><th>${esc(L('边缘', 'Edge'))}</th><th></th></tr></thead>`;
      return `<div class="table-scroll"><table class="dt"><colgroup><col style="width:34%"><col style="width:14%"><col style="width:16%"><col style="width:14%"><col style="width:10%"><col></colgroup>${head}<tbody>${skeletonRows(5, 5)}</tbody></table></div>`;
    }
    const body = rows.map((p) => {
      const name = p.interface || p.name || '—';
      const st = portStatus(p);
      const cost = String(p['path-cost'] || '');
      return `<tr>
        <td><div class="if-name">${ifaceBadge(name, 'ether')}<div><b>${ex(name)}</b>${portRateHtml(p) || `<small>${esc('bridge ' + (p.bridge || '—'))}</small>`}${bridgeMetaRow(p)}</div></div></td>
        <td>${bridgeRoleBadge(p.role)}</td>
        <td><span class="status"><span class="dot ${st.d}"></span>${esc(st.t)}</span></td>
        <td>${bridgeCostTag(cost)}</td>
        <td>${bridgeEdgeTag(p.edge)}</td>
        <td><button class="row-more" type="button" data-act="iv-more" data-tab="bridge" data-id="${ex(p['.id'] || '')}" data-name="${ex(name)}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td>
      </tr>`;
    }).join('');
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:34%"><col style="width:14%"><col style="width:16%"><col style="width:14%"><col style="width:10%"><col></colgroup>
      <thead><tr><th>${esc(L('端口', 'Port'))}</th><th>${esc(L('角色', 'Role'))}</th><th>${esc(L('状态', 'State'))}</th><th>${esc(L('路径开销', 'Path cost'))}</th><th>${esc(L('边缘', 'Edge'))}</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="6" style="text-align:center;color:var(--v2-faint);padding:28px">${esc(L('暂无桥接端口', 'No bridge ports'))}</td></tr>`}</tbody></table></div>
      ${footFor('bridge', rows)}`;
  }
  /* 地址列表：与接口卡片一致的富单元格（地址 / 接口 / 类别 / 状态 / 备注） */
  function addrRichPanel(tab) {
    const rows = genericRows(tab);
    if (!IV.loadedAt && !rows.length) {
      return `<div class="table-scroll"><table class="dt"><thead><tr><th>${esc(L('地址', 'Address'))}</th><th>${esc(L('接口', 'Interface'))}</th><th>${esc(L('类别', 'Type'))}</th><th>${esc(L('状态', 'Status'))}</th><th>${esc(L('备注', 'Comment'))}</th><th></th></tr></thead><tbody>${skeletonRows(5, 5)}</tbody></table></div>`;
    }
    const body = rows.map((r) => {
      const dynamic = r.dynamic === 'true' || r.dynamic === true;
      const disabled = r.disabled === 'true' || r.disabled === true;
      const sla = tab === 'ipv6' && (r.advertise === 'true' || r.advertise === true);
      /* IPv6 SLAAC：advertise 转状态胶囊，绿点已开启 / 灰点关闭，一眼看出哪些地址在发 RA */
      const slaHtml = tab === 'ipv6'
        ? `<span class="iv-slaac ${sla ? 'on' : 'off'}" title="SLAAC advertise"><i class="dot ${sla ? 'is-green' : 'is-muted'}"></i>${esc(sla ? L('已开启', 'On') : L('关闭', 'Off'))}</span>`
        : '';
      const note = r.comment ? esc(r.comment) : (sla ? '' : '—');
      const addrText = String(r.address == null ? '' : r.address).trim();
      /* IPv4 / IPv6 地址统一富渲染：主地址等宽彩色 + 掩码灰色分色；IPv6 用紫色 .v6，IPv4 用蓝色 .iv-ip */
      const addrHtml = /^(.*?)(\/\d{1,3})$/.test(addrText)
        ? (() => { const m = addrText.match(/^(.*?)(\/\d{1,3})$/); return `<span class="iv-ip${tab === 'ipv6' ? ' v6' : ''}"><b>${ex(m[1])}</b><small>${ex(m[2])}</small></span>`; })()
        : `<span class="addr mono iv-val">${esc(addrText || '—')}</span>`;
      return `<tr>
        <td>${addrHtml}</td>
        <td><span class="chain">${esc(r.interface || '—')}</span></td>
        <td><span class="badge ${dynamic ? 'teal' : 'info'}">${esc(dynamic ? L('动态', 'Dynamic') : L('静态', 'Static'))}</span>${slaHtml}</td>
        <td><span class="status"><span class="dot ${disabled ? 'is-muted' : 'is-green'}"></span>${esc(disabled ? L('已禁用', 'Disabled') : L('已启用', 'Enabled'))}</span></td>
        <td class="note">${note}</td>
        <td><button class="row-more" type="button" data-act="iv-more" data-tab="${esc(tab)}" data-id="${ex(r['.id'] || '')}" data-name="${ex(r.address || '')}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td>
      </tr>`;
    }).join('');
    return `<div class="table-scroll"><table class="dt">
      <thead><tr><th>${esc(L('地址', 'Address'))}</th><th>${esc(L('接口', 'Interface'))}</th><th>${esc(L('类别', 'Type'))}</th><th>${esc(L('状态', 'Status'))}</th><th>${esc(L('备注', 'Comment'))}</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="6" style="text-align:center;color:var(--v2-faint);padding:28px">${esc(L('暂无数据', 'No data'))}</td></tr>`}</tbody></table></div>
      ${footFor(tab, rows)}`;
  }
  function genericPanel(tab, rowsOverride) {
    const rows = rowsOverride || genericRows(tab);
    const cols = columnsFor(tab);
    const isPool = tab === 'pools';
    const headCols = isPool ? cols.concat([[null, L('使用率', 'Usage')]]) : cols;
    /* ARP / 邻居 / IPv6 邻居：全量渲染后改为固定高度容器滚动浏览 */
    const scrollMode = ['arp', 'neighbors', 'ipv6n'].indexOf(tab) >= 0;
    if (!IV.loadedAt && !rows.length) {
      return `<div class="table-scroll${scrollMode ? ' ui-scroll-table' : ''}"><table class="dt"><thead><tr>${headCols.map(([, l]) => `<th>${esc(l)}</th>`).join('')}<th></th></tr></thead>
        <tbody>${skeletonRows(5, headCols.length)}</tbody></table></div>`;
    }
    /* 数据值字段（地址/名称/范围/设备名）加粗；MAC 与 IP 同行时退为灰色常规等宽，避免两个值都粗；
       接口列做灰色胶囊，与 IPv4 地址卡片一致。布尔值/状态/平台等仍为常规字重。 */
    const IV_VAL = ['address', 'name', 'ranges', 'identity'];
    const body = rows.map((r) => `<tr>${cols.map(([k]) => {
      let v = r[k];
      const raw = v;
      if (v === 'true') v = L('是', 'Yes'); else if (v === 'false') v = L('否', 'No');
      /* ARP：dynamic 转静态/动态胶囊，complete 转状态灯 */
      if (tab === 'arp' && k === 'dynamic') {
        const dyn = String(raw) === 'true';
        return `<td data-label="${esc(k)}"><span class="iv-tag ${dyn ? 'dyn' : 'static'}">${esc(dyn ? L('动态', 'Dynamic') : L('静态', 'Static'))}</span></td>`;
      }
      if (tab === 'arp' && k === 'complete') {
        const ok = String(raw) === 'true';
        return `<td data-label="${esc(k)}"><span class="status"><span class="dot ${ok ? 'is-green' : 'is-muted'}"></span>${esc(ok ? L('已解析', 'Resolved') : L('未解析', 'Pending'))}</span></td>`;
      }
      /* IPv6 邻居：status 按 reachable/stale/failed 分级状态灯 */
      if (tab === 'ipv6n' && k === 'status') {
        const s = String(raw == null ? '' : raw).trim().toLowerCase();
        let tone = 'is-muted', label = ex(v);
        if (/reachable|reach|complete|yes/.test(s)) { tone = 'is-green'; label = esc(L('可达', 'Reachable')); }
        else if (/stale|delay|probe|incomplete/.test(s)) { tone = 'is-amber'; label = esc(L('待确认', 'Stale')); }
        else if (/failed|invalid|no|down/.test(s)) { tone = 'is-red'; label = esc(L('不可达', 'Failed')); }
        return `<td data-label="${esc(k)}"><span class="status"><span class="dot ${tone}"></span>${label}</span></td>`;
      }
      /* 邻居：platform 按设备平台分色胶囊 */
      if (tab === 'neighbors' && k === 'platform') {
        const p = String(raw == null || raw === '' ? '' : raw);
        const tone = /routeros|mikrotik/i.test(p) ? 'purple' : (/linux|ubuntu|debian|centos/i.test(p) ? 'teal' : (/windows|win/i.test(p) ? 'blue' : 'gray'));
        return `<td data-label="${esc(k)}"><span class="iv-tag ${tone}">${ex(p || '—')}</span></td>`;
      }
      /* 邻居设备名：按同排 platform 推断设备类型图标（路由/服务器/主机），
         与 platform 分色胶囊配套，一眼识别邻居是什么设备 */
      if (tab === 'neighbors' && k === 'identity') {
        const name = String(raw == null || raw === '' ? '' : raw).trim();
        const p = String(r.platform == null ? '' : r.platform).toLowerCase();
        let kind = 'dev', tip = L('网络设备', 'Network device');
        if (/routeros|mikrotik/i.test(p)) { kind = 'router'; tip = L('RouterOS 设备', 'RouterOS device'); }
        else if (/linux|ubuntu|debian|centos/i.test(p)) { kind = 'server'; tip = L('Linux 主机', 'Linux host'); }
        else if (/windows|win/i.test(p)) { kind = 'host'; tip = L('Windows 主机', 'Windows host'); }
        if (!name) return `<td data-label="${esc(k)}"><span class="mono">—</span></td>`;
        return `<td data-label="${esc(k)}"><span class="iv-nb-id"><i class="iv-nb-ico ${kind}" title="${esc(tip)}"></i>${ex(name)}</span></td>`;
      }
      if ((tab === 'addrlists' || tab === 'addrlists6') && k === 'address')
        return `<td data-label="${esc(k)}">${addrListHtml(raw, tab === 'addrlists6')}</td>`;
      /* IPv4 地址：主 IP 蓝色 + 掩码 /24 灰色分色，一眼分辨地址与前缀 */
      if (tab === 'addrs' && k === 'address') {
        const s = String(raw == null ? '' : raw).trim();
        const m = s.match(/^(.*?)(\/\d{1,2})$/);
        if (m) return `<td data-label="${esc(k)}"><span class="iv-ip"><b>${ex(m[1])}</b><small>${ex(m[2])}</small></span></td>`;
        return `<td data-label="${esc(k)}"><span class="iv-ip"><b>${ex(s || '—')}</b></span></td>`;
      }
      /* IPv4 网段：network 做成蓝色网段胶囊 + 「网段」小标，与主 IP 分色呼应 */
      if (tab === 'addrs' && k === 'network') {
        const s = String(raw == null ? '' : raw).trim();
        if (!s) return `<td data-label="${esc(k)}"><span class="mono">—</span></td>`;
        return `<td data-label="${esc(k)}"><span class="iv-net" title="${esc(L('网络地址', 'Network address'))}"><b>${ex(s)}</b><i>${esc(L('网段', 'Net'))}</i></span></td>`;
      }
      if (isPool && k === 'ranges')
        return `<td data-label="${esc(k)}">${poolRangesHtml(raw)}</td>`;
      if (k === 'interface') return `<td data-label="${esc(k)}"><span class="chain">${ex(v == null || v === '' ? '—' : v)}</span></td>`;
      if (k === 'mac-address') return `<td data-label="${esc(k)}"><span class="iv-mac">${ex(v == null || v === '' ? '—' : v)}</span></td>`;
      /* ARP / 邻居 / IPv6 邻居的地址列：与地址卡片统一——IPv4 蓝色、IPv6 紫色等宽，掩码 /xx 灰色分色 */
      if (['arp', 'neighbors', 'ipv6n'].indexOf(tab) >= 0 && k === 'address') {
        const s = String(raw == null ? '' : raw).trim();
        const cls = 'iv-ip' + (s.indexOf(':') >= 0 ? ' v6' : '');
        const m = s.match(/^(.*?)(\/\d{1,3})$/);
        if (m) return `<td data-label="${esc(k)}"><span class="${cls}"><b>${ex(m[1])}</b><small>${ex(m[2])}</small></span></td>`;
        return `<td data-label="${esc(k)}"><span class="${cls}"><b>${ex(s || '—')}</b></span></td>`;
      }
      const cls = [k === 'address' ? 'mono' : '', IV_VAL.indexOf(k) >= 0 ? 'iv-val' : ''].filter(Boolean).join(' ');
      return `<td data-label="${esc(k)}"><span${cls ? ' class="' + cls + '"' : ''}>${ex(v == null || v === '' ? '—' : v)}</span></td>`;
    }).join('')}${isPool ? `<td data-label="${esc(L('使用率', 'Usage'))}">${poolUseHtml(r)}</td>` : ''}<td><button class="row-more" type="button" data-act="iv-more" data-tab="${esc(tab)}" data-id="${ex(r['.id'] || '')}" data-name="${ex(r.name || r.address || '')}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td></tr>`).join('');
    return `<div class="table-scroll${scrollMode ? ' ui-scroll-table' : ''}"><table class="dt"><thead><tr>${headCols.map(([, l]) => `<th>${esc(l)}</th>`).join('')}<th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="${headCols.length + 1}" style="text-align:center;color:var(--v2-faint);padding:28px">${esc(L('暂无数据', 'No data'))}</td></tr>`}</tbody></table></div>
      ${footFor(tab, rows, scrollMode)}`;
  }

  /* ---------- KPI ---------- */
  function kpiRate(r) {
    const f = fmtRate(r.rx + r.tx);
    return `<article class="card kpi"><div class="kpi-top"><span class="kpi-ico teal">${ic('pulse')}</span>${esc(L('实时速率', 'Live rate'))}</div>
      <div class="kpi-main"><div class="kpi-num"><span id="ivRateMain">${f.split(' ')[0]}</span><span class="u" id="ivRateUnit">${f.split(' ')[1]}</span></div></div>
      <div class="kpi-foot"><span id="ivRateFoot">RX ${fmtRate(r.rx)} · TX ${fmtRate(r.tx)}</span><span>${esc(L('全部接口', 'All interfaces'))}</span></div></article>`;
  }
  function kpisHtml(r) {
    const ifs = ifaceBase(), v4 = IV.data.ipAddresses || [], v6 = IV.data.ipv6Addresses || [];
    const online = ifs.filter((x) => { const l = ifaceRaw(x.name); return (x.running === 'true' || (l && l.running === 'true')) && x.disabled !== 'true'; }).length;
    const totalBytes = liveIfaces().reduce((s, i) => s + num(i.rxBytes) + num(i.txBytes), 0);
    /* 分类口径：Ethernet = 物理网卡；bridge = 桥接端口数（无端口数据时退化桥接接口数）；
       逻辑接口 = PPPoE / WireGuard / VLAN / 隧道等虚拟接口（不含 lo 本地环回）。 */
    const ethCount = ifs.filter((x) => /ether|ethernet|sfp/i.test(x.type || '')).length;
    const bridgePorts = IV.data.bridgePorts || [];
    const bridgeCount = bridgePorts.length || ifs.filter((x) => /bridge/i.test(x.type || '')).length;
    const logicCount = ifs.filter((x) => !/ether|ethernet|sfp|bridge|loopback|^lo$/i.test(String(x.type || x.name || ''))).length;
    return `<section class="kpis">
      <article class="card kpi"><div class="kpi-top"><span class="kpi-ico blue">${ic('layers')}</span>${esc(L('接口总数', 'Interfaces'))}</div>
        <div class="kpi-main"><div class="kpi-num">${ifs.length}<span class="of">/ ${ifs.length}</span></div><span class="status"><span class="dot is-green"></span>${online} ${esc(L('在线', 'online'))}</span></div>
        <div class="kpi-foot"><span>Ethernet ${ethCount}</span><span>bridge ${bridgeCount}</span><span>${esc(L('逻辑接口', 'Logical'))} ${logicCount}</span></div></article>
      ${kpiRate(r)}
      <article class="card kpi"><div class="kpi-top"><span class="kpi-ico violet">${ic('chart')}</span>${esc(L('累计流量', 'Total traffic'))}</div>
        <div class="kpi-main"><div class="kpi-num">${fmtBytes(totalBytes).split(' ')[0]}<span class="u">${fmtBytes(totalBytes).split(' ')[1]}</span></div></div>
        <div class="kpi-foot"><span>${esc(L('所有接口累计', 'All interfaces'))}</span><span>${ifs.length} ${esc(L('个接口', 'interfaces'))}</span></div></article>
      <article class="card kpi"><div class="kpi-top"><span class="kpi-ico green">${ic('globe')}</span>${esc(L('IP 地址', 'IP addresses'))}</div>
        <div class="kpi-main"><div class="kpi-num">${v4.length + v6.length}</div><span class="status"><span class="dot is-green"></span>${esc(L('正常', 'OK'))}</span></div>
        <div class="kpi-foot"><span>IPv4 ${v4.length}</span><span>IPv6 ${v6.length}</span></div></article>
    </section>`;
  }

  /* ---------- 右侧卡片：WAN 连接 / 错误与丢包 ---------- */
  function wanCard() {
    /* WAN 连接卡片来自本页三点菜单勾选的 WAN（IPv4 主连接）与 WAN6（IPv6 来源）。
       WAN6 独立勾选、独立展示：常见场景是 WAN 口无 IPv6、LAN 口从上层拿到 IPv6 前缀。 */
    const names = wanNames();
    const wan6Names_ = wan6Names();
    if (!names.length && !wan6Names_.length) {
      return `<section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('WAN 连接', 'WAN connection'))}</h2>
          <div class="card-sub">${esc(L('在接口三点菜单中勾选 WAN / WAN6 口', 'Mark a WAN / WAN6 in the interface row menu'))}</div></div>
          <span class="status"><span class="dot is-amber"></span>${esc(L('未选择', 'None'))}</span></div>
        <div class="rail-body"><div class="empty">${esc(L('尚未勾选 WAN / WAN6 口', 'No WAN / WAN6 port selected'))}</div></div></section>`;
    }
    const mkItem = (name, role) => {
      const row = (IV.data.interfaces || []).find((r) => r.name === name) || {};
      const live = ifaceRaw(name);
      const st = ifaceState(Object.assign({}, row, live));
      const all = wanAddrs(name, role); // 已按角色过滤：wan=IPv4+公网IPv6，wan6=仅公网IPv6
      const primary = all[0] || {};
      const ip = primary.ip || '—';
      const prefix = primary.prefix || '';
      const dynamic = /pppoe|dhcp/i.test(String(row.type || '')) || all.some((a) => a.dynamic);
      return { name, role, row, live, st, all, ip, prefix, dynamic, connected: st.d === 'is-green' };
    };
    /* 同一接口可同时被勾为 WAN 和 WAN6：出两个独立条目，WAN 显 IPv4、WAN6 显公网 IPv6。 */
    const items = names.map((n) => mkItem(n, 'wan'))
      .concat(wan6Names_.map((n) => mkItem(n, 'wan6')));
    const up = items.filter((x) => x.connected).length;
    const stText = (x) => x.connected ? L('已连接', 'Connected')
      : (x.st.d === 'is-muted' ? L('已禁用', 'Disabled') : L('未连接', 'Disconnected'));
    const kindOf = (a) => isGlobalIPv6(a.ip) ? L('公网 IPv6', 'Public IPv6')
      : (a.v6 ? 'IPv6' : (isPrivateIp(a.ip) ? L('私网 IPv4', 'Private IPv4') : L('公网 IPv4', 'Public IPv4')));
    const roleTag = (x) => x.role === 'wan6' ? 'WAN6' : 'WAN';
    const noAddrNote = (x) => x.role === 'wan6'
      ? L('该口未发现公网 IPv6', 'No public IPv6 on this interface')
      : L('该口未发现 IPv4 地址', 'No IPv4 address on this interface');
    if (items.length === 1) {
      const x = items[0];
      const isV6 = x.ip.indexOf(':') >= 0;
      const bigStyle = isV6 ? ' style="font-size:12px;overflow-wrap:anywhere;line-height:1.5"' : '';
      return `<section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('WAN 连接', 'WAN connection'))}</h2>
          <div class="card-sub">${ex(x.name)} · ${esc(roleTag(x))} · ${esc(x.dynamic ? L('动态获取', 'Dynamic') : L('静态配置', 'Static'))}</div></div>
          <span class="status"><span class="dot ${x.connected ? 'is-green' : 'is-muted'}"></span>${esc(stText(x))}</span></div>
        <div class="rail-body">
          <div class="ip-big"${bigStyle}>${x.all.length ? ex(x.ip) : esc(noAddrNote(x))}${x.all.length && x.prefix ? `<span style="font:500 11px var(--v2-font);color:var(--v2-faint);margin-left:6px">${ex(x.prefix)}</span>` : ''}</div>
          <div class="sub-note" style="margin-top:3px">${x.all.length ? esc(kindOf({ ip: x.ip, v6: isV6 })) + ' · ' : ''}${esc(String(x.row.type || '—'))}</div>
          ${x.all.length > 1 ? `<div style="height:6px"></div>${x.all.slice(1).map((a) => `<div class="kv"><span>${esc(kindOf(a))}</span><b class="mono" style="font-size:11px;overflow-wrap:anywhere;text-align:right" title="${ex(a.address)}">${ex(a.address)}</b></div>`).join('')}` : ''}
          <div style="height:10px"></div>
          <div class="kv"><span>${esc(L('下行', 'RX'))}</span><b class="mono" id="ivWanRx">${fmtRate(x.live.rxBps)}</b></div>
          <div class="kv"><span>${esc(L('上行', 'TX'))}</span><b class="mono" id="ivWanTx">${fmtRate(x.live.txBps)}</b></div>
          <div class="kv"><span>${esc(L('接口', 'Interface'))}</span><b class="mono">${ex(x.name)}</b></div>
          <div class="kv"><span>MTU</span><b>${ex(x.row.mtu || '—')}</b></div>
        </div></section>`;
    }
    return `<section class="card">
      <div class="card-head"><div><h2 class="card-title">${esc(L('WAN 连接', 'WAN connection'))}</h2>
        <div class="card-sub">${esc(L('已勾选的 WAN / WAN6 口', 'WAN / WAN6 marked in Interfaces'))}</div></div>
        <span class="status"><span class="dot ${up ? 'is-green' : 'is-muted'}"></span>${up}/${items.length} ${esc(L('已连接', 'up'))}</span></div>
      <div class="ssid-grid" style="grid-template-columns:1fr;padding:12px 14px 14px">
        ${items.map((x) => {
          const isV6 = String(x.ip).indexOf(':') >= 0;
          const kind = x.all.length ? kindOf({ ip: x.ip, v6: isV6 }) : (x.role === 'wan6' ? L('公网 IPv6', 'Public IPv6') : L('公网 IPv4', 'Public IPv4'));
          const addrMain = x.all.length ? x.ip : (x.role === 'wan6' ? L('公网 IPv6', 'Public IPv6') : L('公网 IPv4', 'Public IPv4'));
          return `<div class="ssid-card"><div class="ssid-head"><span class="ssid-ico">${ic('globe')}</span>
            <div class="ssid-name"><b title="${ex(x.name)}">${ex(x.name)}</b><small>${esc(String(x.row.type || '—'))} · ${esc(x.dynamic ? L('动态获取', 'Dynamic') : L('静态配置', 'Static'))}</small></div>
            <span class="badge ${x.connected ? 'allow' : 'neutral'}">${esc(stText(x))}</span></div>
            <div class="ssid-stats wan-stats" style="grid-template-columns:1fr;gap:8px">
              <div class="wan-addr"><small>${esc(L('地址', 'Address'))}</small><b class="mono" style="font-size:${isV6 ? '10.5' : '12'}px;overflow-wrap:anywhere;word-break:break-all;white-space:normal;line-height:1.45" title="${ex(x.all.map((a) => a.address).join(' · ') || x.ip)}">${ex(addrMain)}</b></div>
              <div class="wan-rates"><div><small>${esc(L('下行', 'RX'))}</small><b data-iv-wan-rx="${ex(x.name)}">${fmtRate(x.live.rxBps)}</b></div><div><small>${esc(L('上行', 'TX'))}</small><b data-iv-wan-tx="${ex(x.name)}">${fmtRate(x.live.txBps)}</b></div></div>
            </div>
            <div class="ssid-foot"><span>${esc(roleTag(x))} · ${esc(kind)}</span><span>MTU ${ex(x.row.mtu || '—')}</span></div></div>`;
        }).join('')}
      </div>
      <div class="table-foot"><span>${esc(L('在接口三点菜单中勾选 WAN / WAN6 口', 'Mark a WAN / WAN6 in the interface row menu'))}</span></div>
    </section>`;
  }
  function errCard() {
    /* 两路数据按接口名合并、逐字段取最大值：
       config(/interface/print) 可能缺部分字段，snapshot 轮询计数器可能滞后，
       任一路有真实非零值都不应被另一路的 0 覆盖。 */
    const cfg = {}; // name -> { rxErr, txErr, rxDrop, txDrop, coll }
    (IV.data.interfaces || []).forEach((r) => {
      const name = String(r.name || r['default-name'] || '');
      if (!name) return;
      if (!cfg[name]) cfg[name] = { rxErr: 0, txErr: 0, rxDrop: 0, txDrop: 0, coll: 0 };
      const c = cfg[name];
      c.rxErr  = Math.max(c.rxErr,  num(r['rx-error'] != null ? r['rx-error'] : r.rxErrors));
      c.txErr  = Math.max(c.txErr,  num(r['tx-error'] != null ? r['tx-error'] : r.txErrors));
      c.rxDrop = Math.max(c.rxDrop, num(r['rx-drop'] != null ? r['rx-drop'] : r.rxDrops));
      c.txDrop = Math.max(c.txDrop, num(r['tx-drop'] != null ? r['tx-drop'] : r.txDrops));
      c.coll   = Math.max(c.coll,   num(r.collisions != null ? r.collisions : r.collision));
    });
    const live = {}; // name -> { rxErr, txErr, rxDrop, txDrop }
    liveIfaces().forEach((i) => {
      const name = String(i.name || '');
      if (!name) return;
      if (!live[name]) live[name] = { rxErr: 0, txErr: 0, rxDrop: 0, txDrop: 0 };
      const l = live[name];
      l.rxErr  = Math.max(l.rxErr,  num(i.rxErrors));
      l.txErr  = Math.max(l.txErr,  num(i.txErrors));
      l.rxDrop = Math.max(l.rxDrop, num(i.rxDrops));
      l.txDrop = Math.max(l.txDrop, num(i.txDrops));
    });
    let rxErr = 0, txErr = 0, rxDrop = 0, txDrop = 0, coll = 0;
    const perIf = {}; // name -> 与汇总口径完全一致的逐接口明细
    new Set([...Object.keys(cfg), ...Object.keys(live)]).forEach((name) => {
      const c = cfg[name] || {}, l = live[name] || {};
      const row = {
        name,
        rxErr:  Math.max(num(c.rxErr),  num(l.rxErr)),
        txErr:  Math.max(num(c.txErr),  num(l.txErr)),
        rxDrop: Math.max(num(c.rxDrop), num(l.rxDrop)),
        txDrop: Math.max(num(c.txDrop), num(l.txDrop)),
        coll:   num(c.coll),
      };
      row.total = row.rxErr + row.txErr + row.rxDrop + row.txDrop + row.coll;
      perIf[name] = row;
      rxErr += row.rxErr; txErr += row.txErr; rxDrop += row.rxDrop; txDrop += row.txDrop; coll += row.coll;
    });
    const drops = rxDrop + txDrop;
    const bad = rxErr + txErr + drops + coll;
    const rows = Object.keys(perIf).map((k) => perIf[k])
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    const badRows = rows.filter((r) => r.total > 0);
    const detail = `<div class="iv-err-detail">
      <div class="iv-err-table-wrap"><table class="iv-err-table">
        <thead><tr>
          <th>${esc(L('接口', 'Interface'))}</th>
          <th>${esc(L('RX 错误', 'RX err'))}</th>
          <th>${esc(L('TX 错误', 'TX err'))}</th>
          <th>${esc(L('RX 丢包', 'RX drop'))}</th>
          <th>${esc(L('TX 丢包', 'TX drop'))}</th>
          <th>${esc(L('冲突', 'Coll'))}</th>
          <th>${esc(L('合计', 'Total'))}</th>
        </tr></thead>
        <tbody>${badRows.length ? badRows.map((r) => `<tr class="has-err">
          <td class="iv-err-name" title="${ex(r.name)}">${ex(r.name)}</td>
          <td class="mono">${r.rxErr}</td><td class="mono">${r.txErr}</td>
          <td class="mono">${r.rxDrop}</td><td class="mono">${r.txDrop}</td><td class="mono">${r.coll}</td>
          <td class="mono iv-err-total">${r.total}</td>
        </tr>`).join('') : `<tr><td colspan="7" class="iv-err-empty">${esc(L('暂无异常接口', 'No interfaces with errors'))}</td></tr>`}</tbody>
      </table></div>
    </div>`;
    return `<section class="card iv-card-errors">
      <div class="card-head"><div><h2 class="card-title">${esc(L('错误与丢包', 'Errors & drops'))}</h2>
        <div class="card-sub">${esc(L('所有接口 · 自上次启动', 'All interfaces · since boot'))}</div></div>
        <span class="status"><span class="dot ${bad ? 'is-amber' : 'is-green'}"></span>${esc(bad ? L('有异常', 'Attention') : L('正常', 'OK'))}</span></div>
      <div class="rail-body"><div class="mini-stats">
        <div class="mini-stat"><small>${esc(L('RX 错误', 'RX errors'))}</small><b>${rxErr}</b></div>
        <div class="mini-stat"><small>${esc(L('TX 错误', 'TX errors'))}</small><b>${txErr}</b></div>
        <div class="mini-stat"><small>${esc(L('丢包', 'Drops'))}</small><b style="color:${drops ? 'var(--v2-amber)' : ''}">${drops}</b></div>
        <div class="mini-stat"><small>${esc(L('冲突', 'Collisions'))}</small><b>${coll}</b></div>
      </div>${detail}</div></section>`;
  }

  /* ---------- 页签 HTML ---------- */
  function ifaceTabsHtml() {
    return IFACE_TABS.map(([k, zh, en]) => {
      const n = k === 'ifaces' ? ifaceBase().length : bridgePortRows().length;
      return `<button class="panel-tab ${k === IV.tab ? 'on' : ''}" type="button" data-act="iv-tab" data-tab="${k}">${esc(L(zh, en))}<span class="pt-count">${n}</span></button>`;
    }).join('');
  }
  function addrTabsHtml() {
    return ADDR_TABS.map(([k, zh, en]) => {
      const n = (IV.data[sectionOf(k)] || []).length;
      return `<button class="panel-tab ${k === IV.addrTab ? 'on' : ''}" type="button" data-act="iv-atab" data-tab="${k}">${esc(L(zh, en))}<span class="pt-count">${n}</span></button>`;
    }).join('');
  }

  /* 接口负载排行：按每个接口实时速率（rx+tx）降序取 TOP3。
     与顶部 KPI「实时速率」不重复——这里回答的是「带宽被谁吃掉」。 */
  /* 把实时接口速率切片交给 Vue 状态中心，TOP3 占比口径由 PageRuntime.computed 统一派生 */
  function syncIfaceDerived() {
    window.PageRuntime.sync({ ifaceRates: liveIfaces().map((i) => ({ name: i.name || '—', rxBps: num(i.rxBps), txBps: num(i.txBps) })) });
  }
  function topLoad() { return window.PageRuntime.derived.ifaceTopLoad.value; }
  function loadRankInner() {
    syncIfaceDerived();
    const t = topLoad();
    const color = ['var(--v2-accent)', 'var(--v2-teal)', 'var(--v2-violet)'];
    if (!t) {
      return '<div class="usage-summary"><b>—</b><span>' + esc(L('等待接口速率采样', 'Waiting for samples')) + '</span></div>' +
        '<div class="usage-bar" style="height:7px;margin:10px 0 8px"></div>' +
        '<div class="bw-legend"><span>' + esc(L('暂无实时速率数据', 'No live rate data yet')) + '</span></div>';
    }
    const topPct = Math.round(t.top.rate / t.total * 100);
    const segs = t.rows.map((x, idx) =>
      '<i style="width:' + (x.rate / t.total * 100).toFixed(1) + '%;background:' + color[idx] + '"></i>').join('');
    const legend = t.rows.map((x, idx) =>
      '<span><i style="background:' + color[idx] + '"></i>' + ex(x.name) + ' <b>' + ex(fmtRate(x.rate)) + '</b></span>').join('');
    return '<div class="usage-summary"><b>' + topPct + '%</b>' +
      '<span>' + ex(t.top.name) + ' · ' + esc(L('最忙接口', 'busiest')) + '</span>' +
      '<span class="badge info" style="margin-left:auto">' + esc(L('合计', 'Total')) + ' ' + ex(fmtRate(t.total)) + '</span></div>' +
      '<div class="usage-bar" style="height:7px;margin:10px 0 8px">' + segs + '</div>' +
      '<div class="bw-legend">' + legend + '</div>';
  }

  function html() {
    const r = rateSources();
    /* 页头副标题：与 DHCP 页同款口径，切页时不突兀。 */
    const ifs = ifaceBase();
    const online = ifs.filter((x) => { const l = ifaceRaw(x.name); return (x.running === 'true' || (l && l.running === 'true')) && x.disabled !== 'true'; }).length;
    const v4n = (IV.data.ipAddresses || []).length, v6n = (IV.data.ipv6Addresses || []).length;
    const meta = [
      L('主路由', 'Main router'), 'RouterOS',
      ifs.length + ' ' + L('个接口', 'interfaces') + ' · ' + online + ' ' + L('在线', 'online'),
      wanNames().length + ' ' + L('个 WAN', 'WANs'),
      (v4n + v6n) + ' ' + L('个 IP 地址', 'IP addresses'),
    ];
    return `<div class="page-head"><div><h1>${esc(L('接口与地址', 'Interfaces & addresses'))}</h1>
      <div class="meta">${meta.map((m, i) => (i ? '<span class="sep"></span>' : '') + `<span${i >= 2 ? ' class="hide-sm"' : ''}>${esc(m)}</span>`).join('')}</div></div>
      <div class="actions"><span class="live"><span class="dot"></span>${relTimeT(IV.loadedAt)}</span></div></div>
    ${IV.err ? `<div class="notice" style="color:var(--v2-red)">${ex(IV.err)}</div>` : ''}
    <div class="grid align-start">
      ${kpisHtml(r)}
      <div class="span8 iv-main-col">
        <section class="card iv-card-ifaces"><div class="card-head"><div><h2 class="card-title">${esc(L('接口列表', 'Interface list'))}</h2>
          <div class="card-sub">${esc(L('接口 / 桥接 / VLAN', 'Interfaces / bridge / VLAN'))}</div></div>
          <button class="btn icon-only" type="button" data-act="iv-menu" title="${esc(L('表格选项', 'Table options'))}" aria-label="${esc(L('表格选项', 'Table options'))}">${ic('more')}</button></div>
          <div class="bw-summary"><div id="ivLoadRank">${loadRankInner()}</div></div>
          <div class="panel-tabs" data-tabs>${ifaceTabsHtml()}</div>
          <div class="tab-panel on">${toolbarHtml('if')}${IV.tab === 'ifaces' ? ifacesPanel() : bridgePanel(bridgePortRows())}</div>
        </section>
        <section class="card iv-card-addrs"><div class="card-head"><div><h2 class="card-title">${esc(L('地址', 'Addresses'))}</h2>
          <div class="card-sub">${esc(L('IPv4 / IPv6 / ARP / 邻居 / 地址池', 'IPv4 / IPv6 / ARP / neighbors / pools'))}</div></div></div>
          <div class="panel-tabs" data-tabs>${addrTabsHtml()}</div>
          <div class="tab-panel on">${toolbarHtml('addr')}${['addrs', 'ipv6'].indexOf(IV.addrTab) >= 0 ? addrRichPanel(IV.addrTab) : genericPanel(IV.addrTab)}</div>
        </section>
      </div>
      <div class="span4 rail">${wanCard()}${errCard()}</div>
    </div>`;
  }

  /* ---------- 渲染 ---------- */
  function setText(id, t) { const n = $(id); if (n) window.PageRuntime.patchText(n, t); }
  function updateLive() {
    if (state.section !== 'interfacesCenter' || !$('ivRateMain')) return;
    const PR = window.PageRuntime;
    const r = rateSources();
    const f = fmtRate(r.rx + r.tx);
    setText('ivRateMain', f.split(' ')[0]);
    setText('ivRateUnit', f.split(' ')[1]);
    setText('ivRateFoot', 'RX ' + fmtRate(r.rx) + ' · TX ' + fmtRate(r.tx));
    const rank = $('ivLoadRank');
    if (rank) PR.patch(rank, loadRankInner(), { source: 'interfaces:rank' });
    /* 表格内每个接口的实时速率（↑/↓ 两行）/ 累计跟随快照逐帧刷新，不必等整表重绘 */
    const byName = new Map(liveIfaces().map((i) => [i.name, i]));
    document.querySelectorAll('[data-iv-rate]').forEach((td) => {
      const i = byName.get(td.dataset.ivRate);
      if (!i) return;
      const down = td.querySelector('.rate-down'), up = td.querySelector('.rate-up');
      if (down) PR.patchText(down, '↓ ' + fmtRate(i.rxBps));
      if (up) PR.patchText(up, '↑ ' + fmtRate(i.txBps));
      /* 迷你走势线每秒滚动一格：把当前速率追加进实时缓冲，定点重绘 SVG 与悬停卡 */
      const wrap = td.querySelector('.iv-spark-wrap');
      if (wrap) {
        const name = td.dataset.ivRate;
        let s = IV.sparkLive[name];
        if (!s) s = IV.sparkLive[name] = [];
        s.push(num(i.rxBps) + num(i.txBps));
        if (s.length > 24) s.shift();
        if (s.length >= 2) PR.patch(wrap, sparkSvg(s) + sparkCard(name, s), { source: 'interfaces:spark' });
      }
    });
    document.querySelectorAll('[data-iv-total]').forEach((td) => {
      const i = byName.get(td.dataset.ivTotal);
      if (i) PR.patchText(td, (i.rxBytes == null && i.txBytes == null) ? '—' : fmtBytes(num(i.rxBytes) + num(i.txBytes)));
    });
    const name = wanName(), li = liveIfaces().find((i) => i.name === name);
    setText('ivWanRx', fmtRate(li ? li.rxBps : 0));
    setText('ivWanTx', fmtRate(li ? li.txBps : 0));
    /* 多 WAN 卡片：每条 WAN 的下行 / 上行跟随快照刷新 */
    document.querySelectorAll('[data-iv-wan-rx]').forEach((n) => {
      const i = byName.get(n.dataset.ivWanRx);
      if (i) PR.patchText(n, fmtRate(i.rxBps));
    });
    document.querySelectorAll('[data-iv-wan-tx]').forEach((n) => {
      const i = byName.get(n.dataset.ivWanTx);
      if (i) PR.patchText(n, fmtRate(i.txBps));
    });
  }
  function focusInput(id) { const n = $(id); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } }
  function bindSearch() {
    const s = $('ivSearch');
    if (s) s.oninput = () => { IV.q = s.value; repaintCard('.iv-card-ifaces'); focusInput('ivSearch'); };
    const a = $('ivAddrSearch');
    if (a) a.oninput = () => { IV.aq = a.value; repaintCard('.iv-card-addrs'); focusInput('ivAddrSearch'); };
  }
  function paint() {
    const c = $('content'); if (!c || state.section !== 'interfacesCenter') return;
    const active = document.activeElement;
    const fid = active && (active.id === 'ivSearch' || active.id === 'ivAddrSearch') ? active.id : null;
    const pos = fid ? active.selectionStart : 0;
    c.className = 'content dash pg-interfaces';
    window.PageRuntime.patch(c, html(), { source: 'interfaces:paint' });
    bindSearch();
    if (fid) { const n = $(fid); if (n) { try { n.setSelectionRange(pos, pos); } catch (e) { /* ignore */ } n.focus(); } }
    IV.softSig = dataSig();
  }
  /* 配置数据签名：定时刷新数据未变时不整页重建（速率由 updateLive 每秒局部更新） */
  function dataSig() {
    return ALL_SECTIONS.map((s) => {
      const rs = IV.data[s] || [];
      return s + ':' + rs.length + ':' + rs.map((r) => r['.id'] || '').join(',');
    }).join('#');
  }
  function paintIfChanged(soft) {
    if (soft) {
      const sig = dataSig();
      if (sig === IV.softSig) return;
      IV.softSig = sig;
    }
    paint();
  }
  function repaintCard(cls) {
    const card = document.querySelector('.pg-interfaces ' + cls); if (!card) return;
    const PR = window.PageRuntime;
    const tabs = card.querySelector('.panel-tabs'), panel = card.querySelector('.tab-panel');
    if (cls === '.iv-card-ifaces') {
      if (tabs) PR.patch(tabs, ifaceTabsHtml(), { source: 'interfaces:tabs' });
      if (panel) PR.patch(panel, toolbarHtml('if') + (IV.tab === 'ifaces' ? ifacesPanel() : bridgePanel(bridgePortRows())), { source: 'interfaces:panel' });
    } else {
      if (tabs) PR.patch(tabs, addrTabsHtml(), { source: 'interfaces:tabs' });
      if (panel) PR.patch(panel, toolbarHtml('addr') + (['addrs', 'ipv6'].indexOf(IV.addrTab) >= 0 ? addrRichPanel(IV.addrTab) : genericPanel(IV.addrTab)), { source: 'interfaces:panel' });
    }
    bindSearch();
  }

  /* ---------- 弹窗：查看 / 复制摘要 / 编辑 / 删除 ---------- */
  function rowMenu(id, name, anchor, tab) {
    tab = tab || IV.tab;
    const head = `<div class="ui-menu-head"><b>${esc(name)}</b><small>${esc(rowSectionLabel(tab))}</small></div>`;
    /* ARP / 邻居 / IPv6 邻居为只读表格：三点菜单仅有「复制摘要」 */
    if (READONLY_TABS.indexOf(tab) >= 0) {
      UI.openMenu(anchor, [{ label: L('复制摘要', 'Copy summary'), checkSlot: true, action: () => copySummary(id, name, tab) }], { head });
      return;
    }
    UI.openMenu(anchor, [
      { label: L('查看', 'View'), checkSlot: true, action: () => openView(id, name, tab) },
      { label: L('复制摘要', 'Copy summary'), checkSlot: true, action: () => copySummary(id, name, tab) },
      ...(tab === 'ifaces' ? [
        { sep: true },
        { label: L('WAN 口', 'WAN port'), checkSlot: true, checked: isWanName(name), action: () => toggleWanName(name) },
        { label: L('WAN6 口', 'WAN6 port'), checkSlot: true, checked: isWan6Name(name), action: () => toggleWan6Name(name) },
      ] : []),
      ...(canEditNow() ? [
        { sep: true },
        { label: L('编辑', 'Edit'), checkSlot: true, action: () => openEdit(id, name, tab) },
        { label: L('删除', 'Delete'), checkSlot: true, danger: true, action: () => openDelete(id, name, tab) },
      ] : []),
    ], { head });
  }
  function rowSectionLabel(tab) {
    const t = TABS.find((x) => x[0] === tab);
    return t ? L(t[1], t[2]) : L('接口', 'Interface');
  }
  function currentRow(id, name, tab) {
    const base = tab === 'bridge' ? (IV.data.bridgePorts || []) : tab === 'ifaces' ? ifaceBase() : (IV.data[sectionOf(tab)] || []);
    return base.find((r) => r['.id'] === id) || base.find((r) => (r.name || r.address || r.interface) === name) || {};
  }
  function yesNo(v) { return (v === true || v === 'true') ? L('是', 'Yes') : (v === false || v === 'false') ? L('否', 'No') : '—'; }
  function summarize(id, name, tab) {
    const r = currentRow(id, name, tab);
    if (tab === 'arp') return [
      [L('IP 地址', 'IP'), r.address || name], ['MAC', r['mac-address'] || '—'],
      [L('接口', 'Interface'), r.interface || '—'], [L('动态', 'Dynamic'), yesNo(r.dynamic)],
      [L('完成', 'Complete'), yesNo(r.complete)],
    ];
    if (tab === 'neighbors') return [
      [L('设备名', 'Identity'), r.identity || '—'], [L('地址', 'Address'), r.address || name],
      ['MAC', r['mac-address'] || '—'], [L('接口', 'Interface'), r.interface || '—'],
      [L('平台', 'Platform'), r.platform || '—'], [L('版本', 'Version'), r.version || '—'],
    ];
    if (tab === 'ipv6n') return [
      [L('IPv6 地址', 'IPv6'), r.address || name], ['MAC', r['mac-address'] || '—'],
      [L('接口', 'Interface'), r.interface || '—'], [L('状态', 'Status'), r.status || '—'],
    ];
    if (tab === 'addrlists' || tab === 'addrlists6') return [
      [L('列表名', 'List'), r.list || '—'], [L('地址', 'Address'), r.address || name],
      [L('超时', 'Timeout'), r.timeout || '—'], [L('禁用', 'Disabled'), yesNo(r.disabled)],
      [L('备注', 'Comment'), r.comment || '—'],
    ];
    if (tab === 'pools') return [
      [L('名称', 'Name'), r.name || name], [L('范围', 'Ranges'), r.ranges || '—'],
      [L('备注', 'Comment'), r.comment || '—'],
    ];
    if (tab === 'addrs' || tab === 'ipv6') return [
      [L('地址', 'Address'), r.address || name], [L('接口', 'Interface'), r.interface || '—'],
      [tab === 'addrs' ? L('网络', 'Network') : 'SLAAC', tab === 'addrs' ? (r.network || '—') : yesNo(r.advertise)],
      [L('禁用', 'Disabled'), yesNo(r.disabled)], [L('备注', 'Comment'), r.comment || '—'],
    ];
    if (tab === 'bridge') {
      const st = portStatus(r);
      return [
        [L('端口', 'Port'), r.interface || name], [L('桥接', 'Bridge'), r.bridge || '—'],
        [L('角色', 'Role'), r.role || '—'], [L('状态', 'State'), st.t],
        [L('路径开销', 'Path cost'), r['path-cost'] || L('自动', 'Auto')],
        [L('边缘端口', 'Edge'), edgeLabel(r.edge)], ['PVID', r.pvid || '—'],
        [L('优先级', 'Priority'), r.priority || '—'], [L('备注', 'Comment'), r.comment || '—'],
      ];
    }
    const a = addrsFor(name);
    const live = ifaceRaw(name);
    return [
      [L('名称', 'Name'), r.name || name],
      [L('类型', 'Type'), r.type || '—'],
      [L('状态', 'Status'), ifaceState(Object.assign({}, r, live)).t],
      [L('MAC', 'MAC'), r['mac-address'] || '—'],
      [L('MTU', 'MTU'), r.mtu || '—'],
      [L('IPv4 地址', 'IPv4'), a.v4.map((x) => x.address).join(', ') || '—'],
      [L('IPv6 本地', 'IPv6 link-local'), a.v6.filter((x) => isLinkLocal(x.address)).map((x) => x.address).join(', ') || '—'],
      [L('IPv6 GUA', 'IPv6 GUA'), a.v6.filter((x) => !isLinkLocal(x.address)).map((x) => x.address).join(', ') || '—'],
      [L('速率', 'Speed'), live.linkBps ? fmtRate(live.linkBps) : '—'],
      [L('备注', 'Comment'), r.comment || '—'],
    ];
  }
  function openView(id, name, tab) {
    const rows = summarize(id, name, tab);
    UI.openModal({ title: name, sub: L('接口详情 · 真实数据', 'Interface details · live'),
      body: `<div class="ui-detail">${rows.map(([k, v]) => `<div class="ui-detail-row"><small>${esc(k)}</small><b>${esc(v)}</b></div>`).join('')}</div>`,
      actions: [
        { label: L('复制摘要', 'Copy summary'), onClick: () => v2Copy(rows.map(([k, v]) => k + '：' + v).join('\n'), L('已复制摘要', 'Summary copied')) },
        { label: L('编辑', 'Edit'), cls: 'primary', onClick: () => openEdit(id, name, tab) },
        { label: L('删除', 'Delete'), cls: 'danger', onClick: () => openDelete(id, name, tab) },
        { label: L('关闭', 'Close') },
      ] });
  }
  function v2Copy(text, tip) {
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => UI.toast(tip, 'ok')).catch(() => fallback());
    else fallback();
    function fallback() { const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select(); try { document.execCommand('copy'); UI.toast(tip, 'ok'); } catch (e) { UI.toast(L('复制失败', 'Copy failed'), 'err'); } t.remove(); }
  }
  function copySummary(id, name, tab) { const rows = summarize(id, name, tab); v2Copy(rows.map(([k, v]) => k + '：' + v).join('\n'), L('已复制摘要', 'Summary copied')); }
  function openEdit(id, name, tab) {
    const r = currentRow(id, name, tab);
    const isIface = tab === 'ifaces';
    const fields = [];
    if (tab === 'bridge') {
      const ifs = ifaceBase().map((i) => i.name).filter(Boolean);
      const brs = bridgeIfaces().map((i) => i.name).filter(Boolean);
      fields.push({ key: 'interface', label: L('端口', 'Port'), type: 'select', value: r.interface || name, options: ifs, required: true });
      fields.push({ key: 'bridge', label: L('桥接', 'Bridge'), type: 'select', value: r.bridge || (brs[0] || ''), options: brs, required: true });
      fields.push({ key: 'priority', label: L('优先级', 'Priority'), value: r.priority || '0x80', placeholder: '0x80' });
      fields.push({ key: 'edge', label: L('边缘端口', 'Edge'), type: 'select', value: String(r.edge || 'auto'), options: ['auto', 'yes', 'no'] });
      fields.push({ key: 'pvid', label: 'PVID', type: 'number', value: num(r.pvid, 1) });
      fields.push({ key: 'frame-types', label: L('帧类型', 'Frame types'), type: 'select', value: r['frame-types'] || 'admit-all',
        options: ['admit-all', 'admit-only-untagged-and-priority-tagged', 'admit-only-vlan-tagged'] });
      fields.push({ key: 'path-cost', label: L('路径开销', 'Path cost'), value: r['path-cost'] || '', placeholder: L('留空为自动', 'Blank = auto') });
      fields.push({ key: 'ingress-filtering', label: L('入口过滤', 'Ingress filtering'), type: 'switch', value: r['ingress-filtering'] !== 'false' && r['ingress-filtering'] !== false });
      fields.push({ key: 'bpdu-guard', label: 'BPDU Guard', type: 'switch', value: r['bpdu-guard'] === 'true' || r['bpdu-guard'] === true });
      fields.push({ key: 'hw', label: L('硬件卸载', 'Hardware offload'), type: 'switch', value: r.hw === 'true' || r.hw === true });
      fields.push({ key: 'comment', label: L('备注', 'Comment'), value: r.comment || '' });
      fields.push({ key: 'disabled', label: L('禁用', 'Disabled'), type: 'switch', value: r.disabled === 'true' || r.disabled === true });
    } else if (isIface) {
      fields.push({ key: 'name', label: L('名称', 'Name'), value: r.name || name, required: true });
      fields.push({ key: 'mtu', label: 'MTU', type: 'number', value: num(r.mtu, 1500) });
      fields.push({ key: 'comment', label: L('备注', 'Comment'), value: r.comment || '' });
      fields.push({ key: 'disabled', label: L('禁用', 'Disabled'), type: 'switch', value: r.disabled === 'true' || r.disabled === true });
      fields.push({ key: 'speed', label: L('链路带宽 (Mbps)', 'Link speed (Mbps)'), type: 'number', value: wanSpeed(name), hint: L('自动获取不到时可手动设定，用于利用率计算', 'Set manually when auto-detection fails') });
    } else if (tab === 'addrs') {
      fields.push({ key: 'address', label: L('IPv4 地址', 'IPv4 address'), value: r.address || '', required: true, placeholder: '10.0.0.1/24' });
      fields.push({ key: 'interface', label: L('接口', 'Interface'), type: 'select', value: r.interface || '', options: liveIfaces().map((i) => i.name) });
      fields.push({ key: 'comment', label: L('备注', 'Comment'), value: r.comment || '' });
    } else if (tab === 'ipv6') {
      fields.push({ key: 'address', label: L('IPv6 地址', 'IPv6 address'), value: r.address || '', required: true, placeholder: '2001:db8::1/64' });
      fields.push({ key: 'interface', label: L('接口', 'Interface'), type: 'select', value: r.interface || '', options: liveIfaces().map((i) => i.name) });
      fields.push({ key: 'advertise', label: L('SLAAC 发布', 'SLAAC advertise'), type: 'switch', value: r.advertise === 'true' || r.advertise === true });
      fields.push({ key: 'comment', label: L('备注', 'Comment'), value: r.comment || '' });
    } else if (tab === 'addrlists' || tab === 'addrlists6') {
      fields.push({ key: 'list', label: L('列表名', 'List'), value: r.list || '', required: true });
      fields.push({ key: 'address', label: tab === 'addrlists6' ? L('IPv6 地址', 'IPv6 address') : L('IP 地址', 'IP address'), value: r.address || '', required: true });
      fields.push({ key: 'timeout', label: L('超时（留空为永久）', 'Timeout (blank = never)'), value: r.timeout || '' });
      fields.push({ key: 'comment', label: L('备注', 'Comment'), value: r.comment || '' });
      fields.push({ key: 'disabled', label: L('禁用', 'Disabled'), type: 'switch', value: r.disabled === 'true' || r.disabled === true });
    } else if (tab === 'pools') {
      fields.push({ key: 'name', label: L('名称', 'Name'), value: r.name || name, required: true });
      fields.push({ key: 'ranges', label: L('范围', 'Ranges'), value: r.ranges || '', required: true });
      fields.push({ key: 'comment', label: L('备注', 'Comment'), value: r.comment || '' });
    } else {
      UI.toast(L('此表为只读', 'Read-only table'), 'info'); return;
    }
    UI.openForm({ title: L('编辑', 'Edit') + ' · ' + name, sub: L('修改后写入 RouterOS', 'Changes are written to RouterOS'), fields,
      note: L('IPv6 地址在「IPv6」页签管理；查看可同时看到本地链路与 GUA 地址。', 'IPv6 addresses are managed under the IPv6 tab; View shows both link-local and GUA.'),
      onSubmit: async (v) => {
        try {
          if (isIface && v.speed) saveWanSpeed(name, Number(v.speed));
          const values = Object.assign({}, v); delete values.speed;
          await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ section: sectionOf(tab), action: 'set', ids: [id], values }) });
          UI.toast(L('已保存', 'Saved'), 'ok'); loadAll(true);
        } catch (e) { UI.toast(e.message, 'err'); return false; }
      } });
  }
  function openDelete(id, name, tab) {
    if (READONLY_TABS.indexOf(tab) >= 0) { UI.toast(L('此表为只读，不能删除', 'Read-only, cannot delete'), 'warn'); return; }
    UI.openConfirm({ title: L('删除记录', 'Delete record'), warningTitle: L('确认删除？', 'Delete this record?'),
      message: `<b>${esc(name)}</b> ${L('将从 RouterOS 删除，此操作不可恢复。', 'will be removed from RouterOS. This cannot be undone.')}`,
      danger: true, confirmLabel: L('删除', 'Delete'), onConfirm: async () => {
        try { await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ section: sectionOf(tab), action: 'remove', ids: [id] }) });
          UI.toast(L('已删除', 'Deleted'), 'ok'); loadAll(true);
        } catch (e) { UI.toast(e.message, 'err'); return false; }
      } });
  }
  const IFACE_ADD_SECTION = { bridge: 'bridgeIfaces', vlan: 'vlanIfaces', veth: 'vethIfaces', wireguard: 'wireguard' };
  const IFACE_ADD_KEYS = {
    bridge: ['name', 'mtu', 'comment', 'disabled', 'protocol-mode', 'vlan-filtering', 'ageing-time', 'priority', 'arp', 'auto-mac', 'admin-mac', 'igmp-snooping', 'dhcp-snooping'],
    vlan: ['name', 'mtu', 'comment', 'disabled', 'arp', 'interface', 'vlan-id', 'use-service-tag'],
    veth: ['name', 'comment', 'disabled', 'address', 'gateway'],
    wireguard: ['name', 'mtu', 'comment', 'disabled', 'listen-port'],
  };
  function ifaceAddFields() {
    const ifs = ifaceBase().map((i) => i.name).filter(Boolean);
    return [
      { key: 'type', label: L('接口类型', 'Interface type'), type: 'select', value: 'bridge', options: ['bridge', 'vlan', 'veth', 'wireguard'], hint: L('不同类型对应 RouterOS 不同菜单，按需填写下方字段', 'Each type maps to a RouterOS menu; fill the fields that apply') },
      { key: 'name', label: L('名称', 'Name'), required: true, placeholder: 'bridge-lan / vlan100 / wg1' },
      { key: 'mtu', label: 'MTU', type: 'number', value: 1500 },
      { key: 'arp', label: 'ARP', type: 'select', value: 'enabled', options: ['enabled', 'disabled', 'proxy-arp', 'reply-only', 'local-proxy-arp'], hint: L('桥接 / VLAN', 'Bridge / VLAN') },
      { key: 'protocol-mode', label: L('STP 协议模式', 'STP protocol mode'), type: 'select', value: 'rstp', options: ['rstp', 'stp', 'mstp', 'none'], hint: L('仅桥接', 'Bridge only') },
      { key: 'vlan-filtering', label: L('VLAN 过滤', 'VLAN filtering'), type: 'switch', value: false, hint: L('仅桥接', 'Bridge only') },
      { key: 'ageing-time', label: L('MAC 老化时间', 'Ageing time'), value: '5m', hint: L('仅桥接，例如 5m', 'Bridge only, e.g. 5m') },
      { key: 'priority', label: L('桥优先级', 'Bridge priority'), value: '0x8000', hint: L('仅桥接', 'Bridge only') },
      { key: 'auto-mac', label: L('自动 MAC', 'Auto MAC'), type: 'switch', value: true, hint: L('仅桥接', 'Bridge only') },
      { key: 'admin-mac', label: L('管理 MAC', 'Admin MAC'), placeholder: 'AA:BB:CC:DD:EE:FF', hint: L('仅桥接，关闭自动 MAC 时使用', 'Bridge only, used when auto MAC is off') },
      { key: 'igmp-snooping', label: 'IGMP Snooping', type: 'switch', value: false, hint: L('仅桥接', 'Bridge only') },
      { key: 'dhcp-snooping', label: 'DHCP Snooping', type: 'switch', value: false, hint: L('仅桥接', 'Bridge only') },
      { key: 'interface', label: L('父接口（VLAN）', 'Parent interface (VLAN)'), type: 'select', value: (ifs[0] || ''), options: ifs, hint: L('仅 VLAN', 'VLAN only') },
      { key: 'vlan-id', label: 'VLAN ID', type: 'number', hint: L('仅 VLAN，1-4094', 'VLAN only, 1-4094') },
      { key: 'use-service-tag', label: 'Service Tag', type: 'switch', value: false, hint: L('仅 VLAN', 'VLAN only') },
      { key: 'listen-port', label: L('监听端口', 'Listen port'), type: 'number', value: 51820, hint: L('仅 WireGuard', 'WireGuard only') },
      { key: 'address', label: L('容器地址', 'VETH address'), placeholder: '172.17.0.2/24', hint: L('仅 VETH', 'VETH only') },
      { key: 'gateway', label: L('容器网关', 'VETH gateway'), placeholder: '172.17.0.1', hint: L('仅 VETH', 'VETH only') },
      { key: 'comment', label: L('备注', 'Comment') },
      { key: 'disabled', label: L('禁用', 'Disabled'), type: 'switch', value: false },
    ];
  }
  function bridgePortAddFields() {
    const ifs = ifaceBase().map((i) => i.name).filter(Boolean);
    const brs = bridgeIfaces().map((i) => i.name).filter(Boolean);
    return [
      { key: 'interface', label: L('端口', 'Port'), type: 'select', value: (ifs.filter((n) => brs.indexOf(n) < 0)[0] || ifs[0] || ''), options: ifs, required: true },
      brs.length
        ? { key: 'bridge', label: L('桥接', 'Bridge'), type: 'select', value: brs[0], options: brs, required: true }
        : { key: 'bridge', label: L('桥接', 'Bridge'), value: 'bridge-lan', required: true, placeholder: 'bridge-lan' },
      { key: 'priority', label: L('优先级', 'Priority'), value: '0x80', placeholder: '0x80' },
      { key: 'edge', label: L('边缘端口', 'Edge'), type: 'select', value: 'auto', options: ['auto', 'yes', 'no'] },
      { key: 'pvid', label: 'PVID', type: 'number', value: 1 },
      { key: 'frame-types', label: L('帧类型', 'Frame types'), type: 'select', value: 'admit-all',
        options: ['admit-all', 'admit-only-untagged-and-priority-tagged', 'admit-only-vlan-tagged'] },
      { key: 'path-cost', label: L('路径开销', 'Path cost'), placeholder: L('留空为自动', 'Blank = auto') },
      { key: 'ingress-filtering', label: L('入口过滤', 'Ingress filtering'), type: 'switch', value: true },
      { key: 'bpdu-guard', label: 'BPDU Guard', type: 'switch', value: false },
      { key: 'hw', label: L('硬件卸载', 'Hardware offload'), type: 'switch', value: true },
      { key: 'comment', label: L('备注', 'Comment') },
      { key: 'disabled', label: L('禁用', 'Disabled'), type: 'switch', value: false },
    ];
  }
  function openAdd(scope) {
    const tab = scope === 'addr' ? IV.addrTab : IV.tab;
    if (!['ifaces', 'bridge', 'addrs', 'ipv6', 'pools', 'addrlists', 'addrlists6'].includes(tab)) { UI.toast(L('此表不支持新增', 'Cannot add here'), 'warn'); return; }
    if (tab === 'bridge') {
      UI.openForm({ title: L('新增桥接端口', 'Add bridge port'), sub: '/interface/bridge/port', fields: bridgePortAddFields(), onSubmit: async (v) => {
        try { await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ section: 'bridgePorts', action: 'add', values: v }) }); UI.toast(L('已添加', 'Added'), 'ok'); loadAll(true); }
        catch (e) { UI.toast(e.message, 'err'); return false; }
      } });
      return;
    }
    if (tab === 'ifaces') {
      UI.openForm({ title: L('新增接口', 'Add interface'), sub: L('按类型写入对应 RouterOS 菜单', 'Written to the matching RouterOS menu'), fields: ifaceAddFields(), note: L('RouterOS 的 /interface 本身没有 add 命令：桥接、VLAN、VETH、WireGuard 分别写入各自菜单。', 'RouterOS /interface has no add command: bridge, VLAN, VETH and WireGuard each live in their own menu.'),
        onSubmit: async (v) => {
          try {
            const type = String(v.type || 'bridge');
            const section = IFACE_ADD_SECTION[type] || 'bridgeIfaces';
            const keep = IFACE_ADD_KEYS[type] || IFACE_ADD_KEYS.bridge;
            const values = {};
            keep.forEach((k) => { if (v[k] !== undefined && v[k] !== '' && v[k] !== null) values[k] = v[k]; });
            await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ section, action: 'add', values }) });
            UI.toast(L('已添加', 'Added'), 'ok'); loadAll(true);
          } catch (e) { UI.toast(e.message, 'err'); }
        } });
      return;
    }
    let fields;
    if (tab === 'addrs') fields = [{ key: 'address', label: L('IPv4 地址', 'IPv4 address'), required: true, placeholder: '10.0.0.1/24' }, { key: 'interface', label: L('接口', 'Interface'), type: 'select', options: liveIfaces().map((i) => i.name) }, { key: 'comment', label: L('备注', 'Comment') }];
    else if (tab === 'ipv6') fields = [{ key: 'address', label: L('IPv6 地址', 'IPv6 address'), required: true, placeholder: '2001:db8::1/64' }, { key: 'interface', label: L('接口', 'Interface'), type: 'select', options: liveIfaces().map((i) => i.name) }];
    else if (tab === 'addrlists' || tab === 'addrlists6') fields = [{ key: 'list', label: L('列表名', 'List'), required: true }, { key: 'address', label: tab === 'addrlists6' ? L('IPv6 地址', 'IPv6 address') : L('IP 地址', 'IP address'), required: true, placeholder: tab === 'addrlists6' ? '2001:db8::/32' : '203.0.113.10/32' }, { key: 'timeout', label: L('超时（留空为永久）', 'Timeout (blank = never)') }, { key: 'comment', label: L('备注', 'Comment') }];
    else fields = [{ key: 'name', label: L('名称', 'Name'), required: true }, { key: 'ranges', label: L('范围', 'Ranges'), required: true, placeholder: '10.0.0.100-10.0.0.200' }];
    UI.openForm({ title: L('新增', 'Add'), fields, onSubmit: async (v) => {
      try { await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ section: sectionOf(tab), action: 'add', values: v }) }); UI.toast(L('已添加', 'Added'), 'ok'); loadAll(true); }
      catch (e) { UI.toast(e.message, 'err'); }
    } });
  }
  function openWanSettings() {
    const ifs = liveIfaces();
    const cur = wanName();
    const cur6 = wan6Names()[0] || '';
    const opts = [{ value: '', label: L('未选择', 'None') }].concat(ifs.map((i) => ({ value: i.name, label: i.name })));
    UI.openForm({ title: L('WAN 口设置', 'WAN settings'), sub: L('WAN 用于流量统计；WAN6 用于识别公网 IPv6', 'WAN for traffic stats; WAN6 for public IPv6'),
      fields: [
        { key: 'name', label: L('WAN 接口', 'WAN interface'), type: 'select', value: cur, options: ifs.map((i) => i.name) },
        { key: 'wan6', label: L('WAN6 接口（IPv6）', 'WAN6 interface (IPv6)'), type: 'select', value: cur6, options: opts, hint: L('承载公网 IPv6 的接口，常见为 LAn 口；WAN 口无 IPv6 时在此指定', 'Interface carrying public IPv6, often a LAN port') },
        { key: 'capMbps', label: L('线路带宽 (Mbps)', 'Line speed (Mbps)'), type: 'number', value: (() => { try { const c = JSON.parse(localStorage.getItem('ros-center-wan') || 'null'); return c && c.capMbps ? c.capMbps : 100; } catch (e) { return 100; } })(), hint: L('100 / 1000 / 2500 / 10000 等；显示时自动换算为 100M / 1G / 2.5G / 10G', '100 / 1000 / 2500 / 10000 etc.') },
      ],
      onSubmit: (v) => {
        const names = v.name ? [String(v.name)] : [];
        localStorage.setItem('ros-center-wan', JSON.stringify({ names, name: names[0] || '', capMbps: Number(v.capMbps) || 100 }));
        const names6 = v.wan6 ? [String(v.wan6)] : [];
        localStorage.setItem('ros-center-wan6', JSON.stringify({ names: names6 }));
        UI.toast(L('WAN / WAN6 设置已保存', 'WAN / WAN6 settings saved'), 'ok'); paint();
      }
    });
  }

  /* ---------- 卡片表格菜单 ---------- */
  function visibleRowsFor(tab) { return tab === 'bridge' ? bridgePortRows() : ifaceBase(); }
  function exportIfaceCsv() {
    const tab = IV.tab;
    const rows = visibleRowsFor(tab);
    const fs = tab === 'bridge'
      ? [['interface', '端口'], ['bridge', '桥接'], ['role', '角色'], ['state', '状态'], ['rate', '速率'], ['full-duplex', '双工'], ['priority', '优先级'], ['pvid', 'PVID'], ['edge', '边缘'], ['path-cost', '路径开销'], ['comment', '备注']]
      : [['name', '接口'], ['type', '类型'], ['mtu', 'MTU'], ['mac-address', 'MAC'], ['comment', '备注'], ['disabled', '禁用']];
    const lines = [fs.map((f) => f[1]).join(',')];
    rows.forEach((r) => lines.push(fs.map((f) => '"' + String(r[f[0]] == null ? '' : r[f[0]]).replace(/"/g, '""') + '"').join(',')));
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'ros-' + (tab === 'bridge' ? 'bridge-ports' : 'interfaces') + '-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    UI.toast(L('已导出当前表格', 'Current table exported'), 'ok');
  }
  function openIfaceMenu(anchor) {
    if (!UI || !UI.openMenu) return;
    UI.openMenu(anchor, [
      { label: L('导出当前表格', 'Export current table'), sub: L('CSV · 当前筛选结果', 'CSV · current filter'), icon: 'i-download', action: () => exportIfaceCsv() },
      { sep: true },
      { label: L('回到顶部', 'Back to top'), icon: 'i-up', action: () => { try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); } } },
    ], { head: `<div class="ui-menu-head"><b>${esc(L('表格选项', 'Table options'))}</b><small>${esc(rowSectionLabel(IV.tab))}</small></div>` });
  }

  /* ---------- 事件 ---------- */
  /* 整行点击编辑：只读分类走查看菜单，其余直接打开编辑框（读取行内 more 按钮的数据，覆盖所有子分类） */
  function openRowFromTr(tr, anchor) {
    const more = tr && tr.querySelector('.row-more[data-act="iv-more"]');
    if (!more) return false;
    const tab = more.dataset.tab || IV.tab, id = more.dataset.id || '', name = more.dataset.name || '';
    if (READONLY_TABS.indexOf(tab) >= 0 || !canEditNow()) rowMenu(id, name, anchor || more, tab);
    else openEdit(id, name, tab);
    return true;
  }
  function onClick(e) {
    const el = e.target.closest('[data-act]');
    if (!el && state.section === 'interfacesCenter') {
      const tr = e.target.closest('tr');
      if (tr && tr.querySelector('.row-more[data-act="iv-more"]')) { openRowFromTr(tr); return; }
    }
    if (!el || state.section !== 'interfacesCenter') return;
    const a = el.dataset.act;
    if (a === 'iv-tab') { IV.tab = el.dataset.tab; IV.q = ''; repaintCard('.iv-card-ifaces'); return; }
    if (a === 'iv-atab') { IV.addrTab = el.dataset.tab; IV.aq = ''; repaintCard('.iv-card-addrs'); return; }
    if (a === 'iv-menu') { openIfaceMenu(el); return; }
    if (a === 'iv-add') { openAdd(el.dataset.scope); return; }
    if (a === 'iv-row-edit') { openEdit(el.dataset.id, el.dataset.name, el.dataset.tab || IV.tab); return; }
    if (a === 'iv-goto-logs') { navigate('logsCenter'); return; }
    if (a === 'iv-wan') { openWanSettings(); return; }
    if (a === 'iv-tag-wan') { e.stopPropagation(); toggleWanName(el.dataset.name); return; }
    if (a === 'iv-tag-wan6') { e.stopPropagation(); toggleWan6Name(el.dataset.name); return; }
    if (a === 'iv-more') { rowMenu(el.dataset.id, el.dataset.name, el, el.dataset.tab || IV.tab); return; }
    if (a === 'iv-filter') { IV.filter = el.dataset.filter; repaintCard('.iv-card-ifaces'); return; }
  }
  function onInput(e) { /* 搜索在 paint 中通过 oninput 绑定 */ }

  function render() {
    const c = $('content'); if (!c) return;
    paint();
    if (!IV.ifLoadedAt && !IV.loading) loadAll(false);
  }

  function install() {
    const content = $('content');
    if (content) { content.addEventListener('click', onClick); content.addEventListener('input', onInput); }
    if (typeof window.renderPage === 'function') {
      const orig = window.renderPage;
      window.renderPage = function () { const r = orig.apply(this, arguments); if (state.section === 'interfacesCenter') render(); return r; };
    }
    /* 1s 实时速率 + 8s 配置轮询由 PageRuntime 统一调度（单飞 / 序号丢弃 / 焦点与滚动保护） */
    window.PageRuntime.register({
      id: 'interfacesCenter',
      sections: ['interfacesCenter'],
      defer: true,
      live: { interval: 1000, run: () => updateLive() },
      poll: { interval: 8000, run: (ctx) => loadAll(true, true, ctx) }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install); else install();
})();
