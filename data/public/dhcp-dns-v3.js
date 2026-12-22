'use strict';
/* ============================================================
   DHCP & DNS v3 · 设计稿 dhcp-dns.html 复刻
   - 覆盖 section：dhcpLeases / dhcpNetworks / dhcpServers / dhcpClients / dhcpClients6 /
     dhcpOptions / dhcpOptionSets / dnsStatic / dns
   - 数据全部来自 /api/config?section=<id>，写入 /api/config（POST）
   - 表单字段由 state.schema.sections[*].fields 动态生成（只读字段不可编辑）
   - 结构：page-head + 4 KPI + span8 主卡片（tab/toolbar/dt/table-foot）
           + span4 rail（地址池 / DNS 服务 / 静态 DNS）
   ============================================================ */
(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ex = esc;
  const ic = (id) => `<svg class="i" aria-hidden="true"><use href="#i-${id}"/></svg>`;
  const boolOn = (v) => v === true || v === 'true' || v === 'yes' || v === 1 || v === '1';
  const uniq = (arr) => arr.filter((x, i) => x && arr.indexOf(x) === i);
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d == null ? 0 : d); };
  /* L(zh,en) 复用 app.js 顶层定义；此处不遮蔽 */

  const SECTIONS = [
    'dhcpLeases', 'dhcpNetworks', 'dhcpServers', 'dhcpClients', 'dhcpClients6',
    'dhcpOptions', 'dhcpOptionSets', 'dnsStatic', 'dns',
  ];
  const TABS = [
    ['dhcpLeases', '租约', 'Leases'],
    ['dhcpNetworks', '网络', 'Networks'],
    ['dhcpServers', '服务端', 'Servers'],
    ['dhcpClients', '客户端', 'Clients'],
    ['dhcpClients6', 'IPv6 客户端', 'IPv6 clients'],
    ['dhcpOptions', '选项', 'Options'],
    ['dhcpOptionSets', '选项集', 'Option sets'],
    ['dnsStatic', '静态 DNS', 'Static DNS'],
    ['dns', 'DNS 服务', 'DNS service'],
  ];
  const FALLBACK = {
    dhcpLeases: ['DHCP 租约', 'DHCP leases'], dhcpNetworks: ['DHCP 网络', 'DHCP networks'],
    dhcpServers: ['DHCP 服务端', 'DHCP servers'], dhcpClients: ['DHCP 客户端', 'DHCP clients'],
    dhcpClients6: ['IPv6 DHCP 客户端', 'IPv6 DHCP clients'],
    dhcpOptions: ['DHCP 选项', 'DHCP options'], dhcpOptionSets: ['DHCP 选项集', 'DHCP option sets'],
    dnsStatic: ['静态 DNS', 'Static DNS'], dns: ['DNS 服务', 'DNS service'],
  };
  const LEASE_SECS = ['dhcpLeases', 'dhcpClients'];
  const PAGE_SIZE = 12;

  const R = {
    section: 'dhcpLeases', q: '', chip: 'all', page: 1,
    data: {}, err: {}, loadedAt: 0, loading: false, softSig: '',
    interfaces: [], pools: [],
  };

  /* ---------- 基础工具 ---------- */
  function sectionDef(sec) {
    return (state.schema && state.schema.sections || []).find((s) => s.id === sec) || null;
  }
  function fieldsOf(sec) {
    const d = sectionDef(sec);
    return (d && Array.isArray(d.fields)) ? d.fields : [];
  }
  function secTitle(sec) {
    const d = sectionDef(sec), f = FALLBACK[sec] || [sec, sec];
    return d && d.title ? L(d.title.zh, d.title.en) : L(f[0], f[1]);
  }
  function secPath(sec) { const d = sectionDef(sec); return d && d.path || ''; }
  function canWrite(sec) { const d = sectionDef(sec); return !!d && d.writable !== false && !d.readonly; }
  function canToggle(sec) { const d = sectionDef(sec); return canWrite(sec) && !!d && d.toggle !== false; }
  function rows(sec) { return R.data[sec] || []; }
  function findRow(sec, id) { return rows(sec).find((r) => String(r['.id']) === String(id)) || null; }
  function isOn(r) { return !boolOn(r && r.disabled); }
  function tabLabel(sec) {
    const t = TABS.find((x) => x[0] === sec);
    return t ? L(t[1], t[2]) : secTitle(sec);
  }
  function relTime(ts) {
    if (!ts) return '—';
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 2) return L('刚刚', 'just now');
    if (s < 60) return s + L(' 秒前', 's ago');
    return Math.round(s / 60) + L(' 分钟前', ' min ago');
  }
  /* 相对时间 + 精确时刻 title（悬停显示），纯展示，不改变相对文本 */
  function relTimeT(ts) {
    if (!ts) return esc(relTime(ts));
    const d = new Date(ts), p = (n) => String(n).padStart(2, '0');
    const abs = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    return '<span class="ui-rt" title="' + esc(abs) + '">' + esc(relTime(ts)) + '</span>';
  }
  function say(msg, kind) {
    const u = window.UI;
    if (u && typeof u.toast === 'function') u.toast(msg, kind || 'ok');
    else if (typeof toast === 'function') toast(msg, kind || 'ok');
  }
  function write(sec, action, ids, values) {
    const body = { section: sec, action };
    if (ids && ids.length) body.ids = ids;
    if (values) body.values = values;
    return api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  function statusDot(on, zh, en, offZh, offEn) {
    return `<span class="dot ${on ? 'is-green' : 'is-muted'}"></span>${esc(on ? L(zh, en) : L(offZh || '未启用', offEn || 'Inactive'))}`;
  }
  function kvRow(k, v, cls) {
    return `<div class="kv"><span>${esc(k)}</span><b class="${cls || ''}">${esc(v == null || v === '' ? '—' : v)}</b></div>`;
  }
  function miniCard(title, sub, body) {
    return `<section class="card"><div class="card-head"><div><h2 class="card-title">${esc(title)}</h2><div class="card-sub">${esc(sub)}</div></div></div><div class="rail-body">${body}</div></section>`;
  }

  /* ---------- 地址池工具（真实 pools 数据，用于 KPI / rail） ---------- */
  function ipToLong(ip) {
    const p = String(ip || '').trim().split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
    return (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0);
  }
  function rangeBounds(range) {
    const s = String(range || '').trim();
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
  function poolStats() {
    const bounds = [];
    let total = 0;
    R.pools.forEach((p) => {
      String(p.ranges || '').split(',').map((x) => x.trim()).filter(Boolean).forEach((rg) => {
        const b = rangeBounds(rg);
        if (b) { bounds.push(b); total += (b[1] >= b[0] ? (b[1] - b[0] + 1) : 0); }
      });
    });
    let used = 0, reserved = 0;
    rows('dhcpLeases').forEach((l) => {
      const ip = ipToLong(l.address);
      if (ip == null || !bounds.some((b) => ip >= b[0] && ip <= b[1])) return;
      /* 静态租约（dynamic=false）在 RouterOS /ip/pool/used 中记为 reserved */
      if ('dynamic' in l && !boolOn(l.dynamic)) reserved++;
      else used++;
    });
    const free = Math.max(0, total - used - reserved);
    return {
      total: total, used: used, reserved: reserved, free: free,
      pct: total ? (used * 100 / total) : 0,
      reservedPct: total ? (reserved * 100 / total) : 0,
      freePct: total ? (free * 100 / total) : 0,
      hasPool: total > 0,
    };
  }
  function dnsRow() { return rows('dns')[0] || {}; }
  /* RouterOS 的 cache-size / cache-used 以 KiB 字符串返回（如 "4096KiB"），统一换算成 KiB */
  function kib(v) {
    if (v == null || v === '') return null;
    const m = String(v).trim().match(/^([\d.]+)\s*(KiB|MiB|GiB|B)?/i);
    if (!m) return null;
    const n = parseFloat(m[1]);
    if (!isFinite(n)) return null;
    const unit = (m[2] || 'KiB').toLowerCase();
    if (unit === 'b') return n / 1024;
    if (unit === 'mib') return n * 1024;
    if (unit === 'gib') return n * 1024 * 1024;
    return n;
  }
  /* 把 KiB 数值翻成易读单位（4096KiB → 4 MiB），原值由调用方放进 title */
  function kibHuman(v) {
    const kb = kib(v);
    if (kb == null) return null;
    if (kb >= 1048576) return (kb / 1048576).toFixed(kb % 1048576 ? 1 : 0) + ' GiB';
    if (kb >= 1024) return (kb / 1024).toFixed(kb % 1024 ? 1 : 0) + ' MiB';
    return kb + ' KiB';
  }
  function dnsCache() {
    const d = dnsRow();
    const total = kib(d['cache-size']);
    const used = kib(d['cache-used']);
    return {
      total, used,
      pct: total > 0 && used != null ? Math.min(100, used * 100 / total) : null,
      totalLabel: d['cache-size'] ? String(d['cache-size']) : '—',
      usedLabel: d['cache-used'] ? String(d['cache-used']) : '—',
    };
  }
  /* /ip/dns 的 servers 同时承载 IPv4 / IPv6；按地址形态拆分，仅用于展示与编辑 */
  function splitDnsServers(v) {
    const parts = String(v == null ? '' : v).split(/[,\s]+/).filter(Boolean);
    return {
      v4: parts.filter((x) => x.indexOf(':') < 0).join(', '),
      v6: parts.filter((x) => x.indexOf(':') >= 0).join(', '),
    };
  }
  function poolLabel() {
    const p = R.pools[0];
    if (!p) return L('未配置地址池', 'No pool configured');
    return String(p.name || '') + ' · ' + String(p.ranges || '');
  }
  /* 地址池区间：把 RouterOS ranges（10.0.0.100-10.0.0.200 / 10.0.0.0/24）
     翻成「起 → 止 · N 个地址」胶囊，保留原串到 title，便于一眼看清分配段 */
  function longToIp(n) {
    n = n >>> 0;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  function poolRangesHtml() {
    const segs = [];
    R.pools.forEach((p) => {
      String(p.ranges || '').split(',').map((x) => x.trim()).filter(Boolean).forEach((rg) => {
        const b = rangeBounds(rg);
        if (!b) { segs.push(`<span class="dh-range"><span class="mono">${ex(rg)}</span></span>`); return; }
        const count = b[1] >= b[0] ? (b[1] - b[0] + 1) : 0;
        segs.push(`<span class="dh-range" title="${esc(L('地址池', 'Pool') + ' ' + String(p.name || '') + ' · ' + rg)}">` +
          `<span class="mono">${ex(longToIp(b[0]))}</span><i>→</i><span class="mono">${ex(longToIp(b[1]))}</span>` +
          `<small>${count}</small></span>`);
      });
    });
    if (!segs.length) return `<div class="dh-ranges none">${esc(L('未配置地址区间', 'No ranges configured'))}</div>`;
    return `<div class="dh-ranges">${segs.join('')}</div>`;
  }

  /* ---------- 真实数据读取 ---------- */
  async function loadAll(force, soft, ctx) {
    if (R.loading) return;
    if (!force && R.loadedAt && Date.now() - R.loadedAt < 8000) { safePaint(soft, ctx); return; }
    R.loading = true;
    const all = SECTIONS.concat(['pools']);
    const [results] = await Promise.all([
      Promise.all(all.map((s) => api('/api/config?section=' + encodeURIComponent(s)).then((d) => {
        const list = (d && d.rows) || [];
        const err = (d && d.offline && !list.length) ? L('路由器未连接，未读取到真实配置', 'Router offline - no live configuration') : '';
        return { rows: list, err, ok: true };
      }).catch((e) => ({ rows: null, err: (e && e.message) || L('加载失败', 'Load failed'), ok: false })))),
      /* 主机名列复用拓扑图标：先建 MAC / IP 索引（config.js 全局helper，60 秒缓存） */
      loadTopoIcons({ fields: [{ key: 'mac-address' }] }).catch(() => {}),
    ]);
    all.forEach((s, i) => {
      const res = results[i];
      if (res && res.rows) R.data[s] = res.rows;
      if (res && res.err) R.err[s] = res.err;
      else delete R.err[s];
    });
    R.pools = R.data.pools || [];
    delete R.data.pools;
    R.loadedAt = Date.now();
    R.loading = false;
    /* 接口名仅用于 interface 字段下拉，失败不影响页面 */
    try {
      const d = await loadInterfacesData();
      R.interfaces = uniq(((d && d.rows) || []).map((r) => r.name));
    } catch (e) { /* ignore */ }
    if (SECTIONS.indexOf(state.section) >= 0 && (!ctx || ctx.isCurrent())) safePaint(soft, ctx);
  }
  /* 当前页全部数据签名：定时刷新时数据未变则完全不重建 DOM，消除闪烁 */
  function dataSig() {
    return SECTIONS.map((s) => {
      const rs = rows(s);
      return s + ':' + rs.length + ':' + rs.map((r) => JSON.stringify(r)).join('|');
    }).join('#');
  }
  function safePaint(soft, ctx) {
    if (ctx && !ctx.isCurrent()) return;
    const ae = document.activeElement, c = $('content');
    /* 自动刷新不打断用户正在输入的搜索框 */
    if (ae && c && c.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
    if (soft) {
      const sig = dataSig();
      if (sig === R.softSig) return; /* 数据未变，跳过整页重建 */
      R.softSig = sig;
    }
    paint();
  }

  /* ---------- schema 字段 → 表单 ---------- */
  function editableFields(sec) {
    return fieldsOf(sec).filter((f) => f && f.key !== '.id' && f.type !== 'id' && f.type !== 'readonly');
  }
  function displayValue(f, v) {
    if (v == null || v === '') return '—';
    if (f && (f.type === 'bool' || f.type === 'bool-invert')) return boolOn(v) ? L('是', 'Yes') : L('否', 'No');
    return String(v);
  }
  function formFields(sec, row, adding) {
    return editableFields(sec).map((f) => {
      const raw = row ? row[f.key] : (f.default != null ? f.default : '');
      let type = 'text', options = null;
      if (f.type === 'bool' || f.type === 'bool-invert') type = 'switch';
      else if (f.type === 'select') { type = 'select'; options = (f.options || []).slice(); }
      else if (f.type === 'interface') {
        type = 'select';
        options = R.interfaces.slice();
        if (raw && options.indexOf(String(raw)) < 0) options.unshift(String(raw));
      } else if (sec === 'dhcpLeases' && (f.key === 'dhcp-option' || f.key === 'dhcp-option-set')) {
        /* 选项集 / 选项来自页面已加载的真实数据，避免手打拼错被 RouterOS 拒绝。
           首项空值=不设置（submitValues 会跳过空串，保持原样）。 */
        const src = f.key === 'dhcp-option-set' ? 'dhcpOptionSets' : 'dhcpOptions';
        options = [{ value: '', label: L('（不设置 · 保持原样）', '(unset · keep as-is)') }]
          .concat(rows(src).map((x) => String(x.name || '')).filter(Boolean).map((n) => ({ value: n, label: n })));
        if (raw && !options.some((o) => o.value === String(raw))) options.push({ value: String(raw), label: String(raw) + ' (' + L('当前', 'current') + ')' });
        type = 'select';
      } else if (f.type === 'number') type = 'number';
      else if (f.type === 'password') type = 'password';
      else if (f.type === 'textarea') type = 'textarea';
      const field = {
        key: f.key,
        label: L(f.label && f.label.zh || f.key, f.label && f.label.en || f.key),
        type,
        value: type === 'switch' ? (f.type === 'bool-invert' ? !boolOn(raw) : boolOn(raw)) : (raw == null ? '' : raw),
        required: !!f.required,
        placeholder: f.placeholder || '',
        full: type === 'textarea',
      };
      if (options) field.options = options;
      if (adding && type === 'select' && !field.value && options && options.length && f.type !== 'interface') {
        /* 租约的选项/选项集默认留空（不设置），其余下拉取第一项；兼容 {value,label} 形式 */
        const leaseOpt = sec === 'dhcpLeases' && (f.key === 'dhcp-option' || f.key === 'dhcp-option-set');
        if (!leaseOpt) field.value = (options[0] && typeof options[0] === 'object') ? options[0].value : options[0];
      }
      return field;
    });
  }
  /* RouterOS 不接受这些字段的空串（set 时会整条被拒），编辑时空值直接跳过=保持原样。
     清空需在 RouterOS 上用 !field，REST 传空串无效。 */
  const LEASE_OMIT_EMPTY = new Set(['lease-time', 'insert-queue-before', 'dhcp-option-set', 'dhcp-option', 'server', 'mac-address', 'address', 'client-id', 'address-lists']);
  function submitValues(sec, values) {
    const out = {};
    editableFields(sec).forEach((f) => {
      if (!(f.key in values)) return;
      const v = values[f.key];
      if (sec === 'dhcpLeases' && LEASE_OMIT_EMPTY.has(f.key) && (v == null || String(v).trim() === '')) return;
      /* bool 在表单里是「界面语义值」：bool-invert 的 checked 表示「启用」，
         写入 RouterOS 要取反；统一输出 'true'/'false' 字符串而非布尔。 */
      if (f.type === 'bool') out[f.key] = v ? 'true' : 'false';
      else if (f.type === 'bool-invert') out[f.key] = v ? 'false' : 'true';
      else if (typeof v === 'string') out[f.key] = v.trim();
      else out[f.key] = v;
    });
    return out;
  }
  /* DNS 编辑表单：把真实字段 servers 拆成 IPv4 / IPv6 两个文本框 */
  function dnsFormFields(row) {
    const sp = splitDnsServers(row ? row.servers : '');
    const v4 = {
      key: '__dnsV4', label: L('IPv4 上游服务器', 'IPv4 upstream servers'), type: 'text',
      value: sp.v4, placeholder: '223.5.5.5,119.29.29.29',
    };
    const v6 = {
      key: '__dnsV6', label: L('IPv6 上游服务器', 'IPv6 upstream servers'), type: 'text',
      value: sp.v6, placeholder: '2400:3200::1',
    };
    const out = [];
    const cache = dnsCache();
    const cacheField = {
      key: '__dnsCache', label: L('缓存使用率', 'Cache usage'), type: 'static',
      value: cache.pct == null ? '—' : cache.pct.toFixed(1) + '%  ·  ' + cache.usedLabel + ' / ' + cache.totalLabel,
      hint: L('RouterOS 未提供命中计数，此处为 cache-used / cache-size 的真实占用', 'RouterOS exposes no hit counters; this is real cache-used / cache-size'),
    };
    formFields('dns', row, false).forEach((f) => {
      if (f.key === 'servers') out.push(v4, v6);
      else if (f.key === 'cache-max-ttl') out.push(cacheField);
      else out.push(f);
    });
    return out;
  }
  function dnsSubmitValues(values) {
    const out = submitValues('dns', values);
    out.servers = [String(values.__dnsV4 || '').trim(), String(values.__dnsV6 || '').trim()].filter(Boolean).join(',');
    return out;
  }

  /* ---------- 弹窗操作 ---------- */
  function detailRows(sec, r) {
    return fieldsOf(sec).map((f) => [L(f.label && f.label.zh || f.key, f.label && f.label.en || f.key), displayValue(f, r ? r[f.key] : '')]);
  }
  function rowLabel(sec, r) {
    if (!r) return secTitle(sec);
    if (sectionDef(sec) && sectionDef(sec).singleton) return secTitle(sec);
    return String(r.comment || r['host-name'] || r.name || r.address || r.interface || r['.id'] || secTitle(sec));
  }
  function openView(sec, id, row) {
    const singleton = !!(sectionDef(sec) && sectionDef(sec).singleton);
    const r = row || findRow(sec, id) || (singleton ? rows(sec)[0] : null);
    const u = window.UI; if (!u || !u.openModal) return;
    const actions = [];
    if (canWrite(sec)) {
      actions.push({ label: L('编辑', 'Edit'), cls: 'primary', onClick: () => openEdit(sec, id) });
      if (!singleton && canToggle(sec) && r) actions.push({ label: isOn(r) ? L('禁用', 'Disable') : L('启用', 'Enable'), onClick: () => toggleRow(sec, id, !isOn(r)) });
      if (!singleton) actions.push({ label: L('删除', 'Delete'), cls: 'danger', onClick: () => openDelete(sec, id) });
    }
    actions.push({ label: L('关闭', 'Close') });
    u.openModal({
      title: rowLabel(sec, r), sub: secTitle(sec) + ' · ' + L('真实配置', 'live configuration'),
      body: `<div class="ui-detail">${detailRows(sec, r).map(([k, v]) => `<div class="ui-detail-row"><small>${esc(k)}</small><b>${esc(v)}</b></div>`).join('')}</div>`,
      actions,
    });
  }
  function openEdit(sec, id) {
    if (!canWrite(sec)) return say(L('此分类为只读', 'Read-only section'), 'warn');
    const r = findRow(sec, id) || (sectionDef(sec) && sectionDef(sec).singleton ? rows(sec)[0] : null);
    const u = window.UI; if (!u || !u.openForm) return;
    const isDns = sec === 'dns';
    u.openForm({
      title: L('编辑', 'Edit') + ' · ' + rowLabel(sec, r), sub: secTitle(sec) + ' · ' + secPath(sec),
      fields: isDns ? dnsFormFields(r) : formFields(sec, r, false),
      onSubmit: async (v) => {
        const values = isDns ? dnsSubmitValues(v) : submitValues(sec, v);
        try { await write(sec, 'set', id ? [id] : [], values); say(L('已保存', 'Saved'), 'ok'); loadAll(true); }
        catch (e) { say((e && e.message) || L('保存失败', 'Save failed'), 'err'); return false; }
      },
    });
  }
  function openAdd(sec) {
    if (!canWrite(sec)) return say(L('此分类为只读', 'Read-only section'), 'warn');
    if (sectionDef(sec) && sectionDef(sec).singleton) return say(L('此配置为单例，请直接编辑', 'Singleton - edit directly'), 'info');
    const u = window.UI; if (!u || !u.openForm) return;
    u.openForm({
      title: L('新增', 'Add') + ' · ' + secTitle(sec), sub: secPath(sec),
      fields: formFields(sec, null, true),
      onSubmit: async (v) => {
        try { await write(sec, 'add', [], submitValues(sec, v)); say(L('已添加', 'Added'), 'ok'); loadAll(true); }
        catch (e) { say((e && e.message) || L('添加失败', 'Add failed'), 'err'); return false; }
      },
    });
  }
  function openDelete(sec, id) {
    if (!canWrite(sec)) return;
    const r = findRow(sec, id);
    if (!r) return;
    const u = window.UI;
    if (!u || !u.openConfirm) {
      if (!window.confirm(L('确认删除此记录？', 'Delete this record?'))) return;
      return write(sec, 'remove', [id]).then(() => { say(L('已删除', 'Deleted'), 'ok'); loadAll(true); }).catch((e) => say(e.message, 'err'));
    }
    u.openConfirm({
      title: L('删除记录', 'Delete record'), warningTitle: L('确认删除？', 'Delete this record?'),
      message: `<b>${esc(rowLabel(sec, r))}</b> ${L('将从 RouterOS 删除，此操作不可恢复。', 'will be removed from RouterOS. This cannot be undone.')}`,
      danger: true, confirmLabel: L('删除', 'Delete'),
      onConfirm: async () => {
        try { await write(sec, 'remove', [id]); say(L('已删除', 'Deleted'), 'ok'); loadAll(true); }
        catch (e) { say((e && e.message) || L('删除失败', 'Delete failed'), 'err'); }
      },
    });
  }
  function toggleRow(sec, id, enable) {
    if (!canToggle(sec)) return say(L('此分类不支持启用/禁用', 'Toggle not supported'), 'warn');
    write(sec, enable ? 'enable' : 'disable', [id]).then(() => {
      say(enable ? L('已启用', 'Enabled') : L('已禁用', 'Disabled'), 'ok');
      loadAll(true);
    }).catch((e) => say((e && e.message) || L('操作失败', 'Action failed'), 'err'));
  }
  function rowMenu(sec, id, anchor) {
    const singleton = !!(sectionDef(sec) && sectionDef(sec).singleton);
    const r = findRow(sec, id) || (singleton ? rows(sec)[0] : null);
    if (!r) return;
    const items = [{ label: L('查看', 'View'), action: () => openView(sec, id, r) }];
    if (canWrite(sec)) {
      items.push({ label: L('编辑', 'Edit'), action: () => openEdit(sec, id) });
      if (!singleton) {
        if (canToggle(sec)) items.push({ label: isOn(r) ? L('禁用', 'Disable') : L('启用', 'Enable'), action: () => toggleRow(sec, id, !isOn(r)) });
        items.push({ sep: true }, { label: L('删除', 'Delete'), danger: true, action: () => openDelete(sec, id) });
      }
    }
    const u = window.UI;
    if (!u || !u.openMenu) return;
    const headLabel = rowLabel(sec, r);
    const headSub = headLabel === secTitle(sec) ? '' : `<small>${esc(secTitle(sec))}</small>`;
    u.openMenu(anchor, items, { head: `<div class="ui-menu-head"><b>${esc(headLabel)}</b>${headSub}</div>` });
  }

  /* ---------- 表格列与单元格 ---------- */
  /* [key, 渲染方式, 中文表头回退, 英文表头回退] */
  const COLUMNS = {
    dhcpLeases: [
      ['host-name', 'host', '主机名', 'Host name'], ['address', 'addr', 'IP 地址', 'IP address'],
      ['mac-address', 'mac', 'MAC 地址', 'MAC address'], ['status', 'lease-status', '状态', 'Status'],
      ['expires-after', 'plain', '到期', 'Expires'],
    ],
    dhcpNetworks: [
      ['address', 'addr', '网段', 'Network'], ['gateway', 'addr', '网关', 'Gateway'],
      ['dns-server', 'plain', 'DNS', 'DNS server'], ['domain', 'plain', '域名', 'Domain'],
      ['comment', 'plain', '备注', 'Comment'], ['disabled', 'enabled', '启用', 'Enabled'],
    ],
    dhcpServers: [
      ['name', 'host', '名称', 'Name'], ['interface', 'plain', '接口', 'Interface'],
      ['address-pool', 'plain', '地址池', 'Address pool'], ['lease-time', 'plain', '租期', 'Lease time'],
      ['dhcp-option-set', 'plain', '选项集', 'Option set'], ['comment', 'plain', '备注', 'Comment'],
      ['disabled', 'enabled', '启用', 'Enabled'],
    ],
    dhcpClients: [
      ['interface', 'host', '接口', 'Interface'], ['dhcp-options', 'plain', '选项', 'Options'],
      ['status', 'plain', '状态', 'Status'], ['use-peer-dns', 'bool', '对端 DNS', 'Peer DNS'],
      ['add-default-route', 'bool', '默认路由', 'Default route'], ['comment', 'plain', '备注', 'Comment'],
      ['disabled', 'enabled', '启用', 'Enabled'],
    ],
    dhcpClients6: [
      ['interface', 'host', '接口', 'Interface'], ['request', 'plain', '请求类型', 'Request'],
      ['status', 'plain', '状态', 'Status'], ['use-peer-dns', 'bool', '对端 DNS', 'Peer DNS'],
      ['use-peer-ntp', 'bool', '对端 NTP', 'Peer NTP'],
      ['add-default-route', 'bool', '默认路由', 'Default route'], ['comment', 'plain', '备注', 'Comment'],
      ['disabled', 'enabled', '启用', 'Enabled'],
    ],
    dhcpOptions: [
      ['name', 'host', '名称', 'Name'], ['code', 'num', '选项号', 'Code'],
      ['value', 'plain', '值', 'Value'], ['raw-value', 'mono', '原始值', 'Raw value'],
      ['force', 'bool', '强制', 'Force'], ['comment', 'plain', '备注', 'Comment'],
    ],
    dhcpOptionSets: [
      ['name', 'host', '名称', 'Name'], ['options', 'plain', '包含选项', 'Options'],
      ['comment', 'plain', '备注', 'Comment'],
    ],
    dnsStatic: [
      ['name', 'host', '域名', 'Name'], ['address', 'addr', '指向 IP', 'Address'],
      ['ttl', 'plain', 'TTL', 'TTL'], ['comment', 'plain', '备注', 'Comment'],
      ['disabled', 'enabled', '启用', 'Enabled'],
    ],
    dns: [
      ['servers', 'plain', '上游 DNS', 'Upstream servers'], ['dynamic-servers', 'plain', '动态下发', 'Dynamic servers'],
      ['allow-remote-requests', 'bool', '远程查询', 'Remote queries'], ['cache-size', 'num', '缓存大小', 'Cache size'],
      ['cache-max-ttl', 'plain', '最大 TTL', 'Max TTL'],
    ],
  };
  /* 列宽（对齐设计稿 colgroup，最后一列为行操作按钮） */
  const COL_WIDTHS = {
    dhcpLeases: ['22%', '15%', '20%', '12%', '18%'],
    dhcpNetworks: ['20%', '14%', '18%', '14%', '22%', '12%'],
    dhcpServers: ['16%', '14%', '16%', '14%', '16%', '14%', '10%'],
    dhcpClients: ['14%', '14%', '14%', '13%', '14%', '17%', '14%'],
    dhcpClients6: ['14%', '12%', '12%', '12%', '12%', '13%', '13%', '12%'],
    dhcpOptions: ['18%', '10%', '22%', '18%', '10%', '22%'],
    dhcpOptionSets: ['24%', '46%', '30%'],
    dnsStatic: ['24%', '20%', '12%', '32%', '12%'],
    dns: ['26%', '20%', '14%', '12%', '28%'],
  };
  function colLabel(sec, key, zh, en) {
    const f = fieldsOf(sec).find((x) => x.key === key);
    return f && f.label ? L(f.label.zh, f.label.en) : L(zh, en);
  }
  function columnsFor(sec) {
    return (COLUMNS[sec] || []).map(([k, render, zh, en]) => ({ k, render, l: colLabel(sec, k, zh, en) }));
  }
  function leaseStatusHtml(v) {
    const s = String(v || '').toLowerCase();
    if (s === 'bound') return `<span class="status"><span class="dot is-green"></span>${esc(L('已绑定', 'Bound'))}</span>`;
    if (s === 'waiting') return `<span class="status"><span class="dot is-amber"></span>${esc(L('待分配', 'Waiting'))}</span>`;
    if (s === 'expired') return `<span class="status"><span class="dot is-muted"></span>${esc(L('已过期', 'Expired'))}</span>`;
    if (s === 'disabled') return `<span class="status"><span class="dot is-muted"></span>${esc(L('已禁用', 'Disabled'))}</span>`;
    return `<span class="status"><span class="dot is-amber"></span>${ex(v || L('未知', 'Unknown'))}</span>`;
  }
  /* 租约主机名复用拓扑图标：以 DHCP 租约为主、MAC 为唯一锚点。
     IP 会随租约变化，不作为匹配条件，避免换地址后图标丢失。 */
  function leaseTopoNode(r) {
    const n = topoNodeForMac(r, r['mac-address']);
    if (!n || !n.icon) return null;
    const rmac = macKeyOf(r['mac-address']), nmac = macKeyOf(n.mac);
    if (rmac && nmac && rmac !== nmac) return null;
    return n;
  }
  /* RouterOS 时长翻中文：1d->1 天、2h->2 小时、30m->30 分、never->永久 */
  function leaseDurLabel(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return '—';
    if (/^never$/i.test(s)) return L('永久', 'Forever');
    const m = s.match(/^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
    if (m && (m[1] || m[2] || m[3] || m[4])) {
      const parts = [];
      if (m[1]) parts.push(m[1] + L(' 天', 'd'));
      if (m[2]) parts.push(m[2] + L(' 小时', 'h'));
      if (m[3]) parts.push(m[3] + L(' 分', 'm'));
      if (m[4]) parts.push(m[4] + L(' 秒', 's'));
      return parts.join(' ');
    }
    return s;
  }
  /* DNS 缓存最大 TTL：支持 w（周）单位的中文时长（RouterOS 如 1w / 2d / 12h）。
     与 leaseDurLabel 同源但多解析 w，专用于 cache-max-ttl，避免误显示原始 "1w"。 */
  function ttlHuman(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return '';
    if (/^never$/i.test(s)) return L('永久', 'Forever');
    const m = s.match(/^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
    if (m && (m[1] || m[2] || m[3] || m[4] || m[5])) {
      const parts = [];
      if (m[1]) parts.push(m[1] + L(' 周', 'w'));
      if (m[2]) parts.push(m[2] + L(' 天', 'd'));
      if (m[3]) parts.push(m[3] + L(' 小时', 'h'));
      if (m[4]) parts.push(m[4] + L(' 分', 'm'));
      if (m[5]) parts.push(m[5] + L(' 秒', 's'));
      return parts.join(' ');
    }
    return s;
  }
  /* 常见 DHCP 选项号 → 名称（RFC 2132 等） */
  const DHCP_OPT_NAMES = { 1: '子网掩码', 3: '网关', 6: 'DNS', 15: '域名', 42: 'NTP', 51: '租期', 53: '消息类型', 54: '服务器', 66: 'TFTP', 67: '启动文件', 121: '静态路由', 252: 'WPAD' };
  /* DHCP 选项号值：颜色按用途分档，已知号带中文名 */
  function dhcpOptCode(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return `<span class="mono">—</span>`;
    const name = DHCP_OPT_NAMES[s] || DHCP_OPT_NAMES[Number(s)];
    const cls = /^(3|1|121)$/.test(s) ? 'teal' : /^(6|42|15)$/.test(s) ? 'blue' : name ? 'violet' : 'grey';
    return `<span class="dh-optcode ${cls}" title="${esc(name || L('自定义选项', 'Custom option'))}">${ex(s)}${name ? ' · ' + esc(name) : ''}</span>`;
  }
  /* 常见 DNS 服务商识别：上游 DNS 与动态下发共用同一套胶囊 */
  const DNS_PROVIDERS = [
    [/^(223\.5\.5\.5|223\.6\.6\.6)$/, '阿里', 'ali'],
    [/^(119\.29\.29\.29|119\.28\.28\.28)$/, '腾讯', 'tencent'],
    [/^(8\.8\.8\.8|8\.8\.4\.4)$/, 'Google', 'google'],
    [/^(1\.1\.1\.1|1\.0\.0\.1)$/, 'Cloudflare', 'cf'],
    [/^(114\.114\.114\.114|114\.114\.115\.115)$/, '114', 'ali'],
  ];
  function dnsServerPills(str) {
    return String(str || '').split(/[,，\s]+/).filter(Boolean).map((ip) => {
      const hit = DNS_PROVIDERS.find((p) => p[0].test(ip));
      return hit
        ? `<span class="dh-dns-srv ${hit[2]}" title="${ex(ip)}"><i></i>${ex(ip)}<small>${esc(hit[1])}</small></span>`
        : `<span class="dh-dns-srv custom" title="${ex(ip)}">${ex(ip)}</span>`;
    }).join('');
  }
  function cellHtml(sec, c, r) {
    const v = r[c.k];
    const empty = v == null || v === '' ? '—' : v;
    if (sec === 'dhcpOptions' && c.k === 'code') return dhcpOptCode(v);
    /* DHCP 选项值：去掉 RouterOS 的包裹单引号；0x 十六进制标「十六进制」小标 */
    if (sec === 'dhcpOptions' && c.k === 'value') {
      const raw = String(v == null || v === '' ? '' : v).trim();
      if (!raw) return `<span class="dh-cell">—</span>`;
      const hex = /^0x[0-9a-f]+$/i.test(raw);
      const plain = /^'(.*)'$/.test(raw) ? raw.slice(1, -1) : raw;
      const shown = plain.length > 28 ? plain.slice(0, 28) + '…' : plain;
      return hex
        ? `<span class="dh-optval hex" title="${ex(raw)}"><i>${esc(L('十六进制', 'Hex'))}</i><b>${ex(shown)}</b></span>`
        : `<span class="dh-optval" title="${ex(raw)}">${ex(shown)}</span>`;
    }
    /* DHCP 选项 force：强制下发（覆盖客户端已有值）紫标，否则灰「—」 */
    if (sec === 'dhcpOptions' && c.k === 'force') {
      return boolOn(v)
        ? `<span class="dh-force" title="${esc(L('强制下发，覆盖客户端值', 'Force, overrides client value'))}">${esc(L('强制下发', 'Force'))}</span>`
        : `<span class="dh-force none">—</span>`;
    }
    if (sec === 'dhcpOptions' && c.k === 'raw-value') {
      const s = String(v == null ? '' : v).trim();
      if (!s) return `<span class="mono">—</span>`;
      /* 复用全局文本展开：单行省略 + 溢出时显示展开，十六进制等宽 */
      return `<span class="rf-expand dh-raw" title="${ex(s)}"><span class="rf-expand-text mono">${ex(s)}</span><span class="rf-expand-more" data-rf-expand data-more="${esc(L('展开', 'More'))}" data-less="${esc(L('收起', 'Less'))}">${esc(L('展开', 'More'))}</span></span>`;
    }
    if (sec === 'dhcpLeases' && c.k === 'expires-after') return leaseExpireHtml(r);
    /* 网段：DNS 服务器做成蓝色胶囊（可多个），一眼区分于网关/网段 */
    if (sec === 'dhcpNetworks' && c.k === 'dns-server') {
      /* 复用上游 DNS 服务商胶囊：识别阿里/腾讯/Google/Cloudflare，未知 IP 保持自定义款 */
      const pills = dnsServerPills(v);
      return pills ? `<span class="dh-netdns">${pills}</span>` : `<span class="mono">—</span>`;
    }
    /* DHCP 网络：域名后缀（domain）做域名胶囊 */
    if (sec === 'dhcpNetworks' && c.k === 'domain') {
      const d = String(v == null ? '' : v).trim();
      if (!d) return `<span class="mono">—</span>`;
      return `<span class="dh-domain" title="${esc(L('域名后缀', 'Domain name'))}"><i>域名</i><b>${ex(d)}</b></span>`;
    }
    /* DHCP 网络：网关做蓝色地址胶囊，与同卡 DNS 服务商胶囊、域名胶囊成一套 */
    if (sec === 'dhcpNetworks' && c.k === 'gateway') {
      const g = String(v == null ? '' : v).trim();
      if (!g) return `<span class="mono">—</span>`;
      return `<span class="dh-gw" title="${esc(L('网关地址', 'Gateway address'))}"><i>⇢</i><span class="mono">${ex(g)}</span></span>`;
    }
    /* 服务端：接口做成灰蓝接口胶囊，与接口页 .chain 风格一致 */
    if (sec === 'dhcpServers' && c.k === 'interface') {
      const i = String(v == null ? '' : v).trim();
      if (!i) return `<span class="mono">—</span>`;
      return `<span class="dh-srv-if" title="${esc(L('监听接口', 'Listening interface'))}"><i>◈</i>${ex(i)}</span>`;
    }
    /* 服务端：地址池做引用胶囊，校验 /ip/pool 存在——已引用绿 / 悬空红 */
    if (sec === 'dhcpServers' && c.k === 'address-pool') {
      const p = String(v == null ? '' : v).trim();
      if (!p) return `<span class="dh-cell">—</span>`;
      const names = (R.pools || []).map((x) => String(x.name || ''));
      const exists = names.indexOf(p) >= 0;
      const tone = exists ? 'ok' : 'missing';
      const tip = exists ? L('引用 /ip/pool', 'References /ip/pool') : L('未找到该地址池', 'Referenced pool not found');
      return `<span class="dh-pool-ref ${tone}" title="${esc(tip)}"><i>↗</i>${ex(p)}</span>`;
    }
    /* 服务端：选项集做引用胶囊，校验 /dhcp/option-set 存在——已引用绿 / 悬空红 */
    if (sec === 'dhcpServers' && c.k === 'dhcp-option-set') {
      const p = String(v == null ? '' : v).trim();
      if (!p) return `<span class="dh-cell">—</span>`;
      const names = rows('dhcpOptionSets').map((x) => String(x.name || ''));
      const exists = names.indexOf(p) >= 0;
      const tone = exists ? 'ok' : 'missing';
      const tip = exists ? L('引用 /dhcp/option-set', 'References /dhcp/option-set') : L('未找到该选项集', 'Referenced option set not found');
      return `<span class="dh-pool-ref ${tone}" title="${esc(tip)}"><i>↗</i>${ex(p)}</span>`;
    }
    if (sec === 'dhcpServers' && c.k === 'lease-time') return `<span class="dh-dur">${esc(leaseDurLabel(v))}</span>`;
    /* DHCP 客户端：DNS / 默认路由能力做成小徽章，取到才亮色 */
    if ((sec === 'dhcpClients' || sec === 'dhcpClients6') &&
        (c.k === 'use-peer-dns' || c.k === 'add-default-route' || c.k === 'use-peer-ntp')) {
      const on = boolOn(v);
      const tone = c.k === 'use-peer-dns' ? 'dns' : c.k === 'use-peer-ntp' ? 'ntp' : 'route';
      const label = c.k === 'use-peer-dns' ? L('DNS', 'DNS')
        : c.k === 'use-peer-ntp' ? L('NTP', 'NTP')
        : L('默认路由', 'Def route');
      return `<span class="dh-cap ${tone} ${on ? 'on' : 'off'}" title="${esc(c.l)}">${esc(label)}</span>`;
    }
    /* IPv6 客户端请求类型（address / prefix / prefix-and-address）做成灰胶囊 */
    if (sec === 'dhcpClients6' && c.k === 'request' && v) {
      return `<span class="dh-req">${ex(v)}</span>`;
    }
    /* IPv6 客户端状态灯：bound 绿 / soliciting-requesting 琥珀 / 其它灰，
       DHCPv6 状态机与 DHCPv4 不同（多了 SOLICIT/REQUEST/ADVERTISE），单列一套避免误标 */
    if (sec === 'dhcpClients6' && c.k === 'status') {
      const s = String(v == null ? '' : v).trim().toLowerCase();
      if (!s) return `<span class="mono">—</span>`;
      let tone = 'idle', label = ex(v);
      if (/bound|confirmed/.test(s)) { tone = 'ok'; label = esc(L('已绑定', 'Bound')); }
      else if (/solicit|request|advertise|renew|rebind|init/.test(s)) { tone = 'busy'; label = esc(L('获取中', 'Negotiating')); }
      else if (/timeout|failed|error|expired|stopped|decline/.test(s)) { tone = 'bad'; label = esc(L('失败', 'Failed')); }
      return `<span class="dh-status ${tone}" title="${ex(v)}"><span class="dot"></span>${label}</span>`;
    }
    /* DHCP 客户端状态：bound/已绑定绿灯，其它状态分级；与对端 DNS/NTP 徽章成一套 */
    if (sec === 'dhcpClients' && c.k === 'status') {
      const s = String(v == null ? '' : v).trim().toLowerCase();
      if (!s) return `<span class="mono">—</span>`;
      let tone = 'info', label = ex(v);
      if (/bound/.test(s)) { tone = 'ok'; label = esc(L('已绑定', 'Bound')); }
      else if (/renew|rebinding|requesting|selecting|init-reboot/.test(s)) { tone = 'busy'; label = esc(L('获取中', 'Negotiating')); }
      else if (/timeout|failed|error|expired|stopped/.test(s)) { tone = 'bad'; label = esc(L('失败', 'Failed')); }
      else if (/waiting|disabled|init/.test(s)) { tone = 'idle'; label = esc(L('等待中', 'Waiting')); }
      return `<span class="dh-status ${tone}" title="${ex(v)}"><span class="dot"></span>${label}</span>`;
    }
    /* DHCP 选项集：逗号分隔的选项名拆成独立胶囊 */
    if (sec === 'dhcpOptionSets' && c.k === 'options') {
      const parts = String(v == null ? '' : v).split(',').map((x) => x.trim()).filter(Boolean);
      if (!parts.length) return `<span class="mono">—</span>`;
      return `<span class="dh-optlist">${parts.map((p) => `<span class="dh-optchip">${ex(p)}</span>`).join('')}</span>`;
    }
    /* 静态 DNS：按地址形态标 A/AAAA，TTL 翻中文 */
    if (sec === 'dnsStatic' && c.render === 'addr') {
      const ip = String(v == null ? '' : v).trim();
      const type = ip.indexOf(':') >= 0 ? 'AAAA' : (/^(\d+\.){3}\d+$/.test(ip) ? 'A' : '');
      return `<span class="addr dh-val">${ex(empty)}${type ? ` <span class="dh-rr ${type === 'AAAA' ? 'v6' : ''}">${type}</span>` : ''}</span>`;
    }
    if (sec === 'dnsStatic' && c.k === 'ttl') return `<span class="dh-dur">${esc(leaseDurLabel(v))}</span>`;
    if (c.render === 'host') {
      const sub = r.comment || r.server || r['mac-address'] || secTitle(sec);
      /* 租约按 MAC+IP 双匹配；静态解析按 IP / 域名关联拓扑设备图 */
      const n = sec === 'dhcpLeases' ? leaseTopoNode(r) : (sec === 'dnsStatic' ? topoNodeFor(r) : null);
      const icon = n ? `<img class="dh-host-ico" src="${esc(n.icon)}" alt="" title="${esc(n.name)}">` : '';
      /* 静态 DNS 通配记录 *.domain 加紫标，一眼区分泛域名与普通记录 */
      const wild = sec === 'dnsStatic' && /^\*\./.test(String(v == null ? '' : v).trim());
      const wildTag = wild ? ` <span class="dh-wild" title="${esc(L('泛域名解析', 'Wildcard DNS record'))}">${esc(L('通配', 'Wildcard'))}</span>` : '';
      /* 静态 DNS：域名做成青色 FQDN 胶囊，备注行直接给出 → 指向 IP（A/AAAA），
         与右侧地址列的 A/AAAA 标呼应，域名→地址关系一眼可见 */
      const name = empty === '—' ? (r['.id'] || '—') : empty;
      let main, smallTxt;
      if (sec === 'dnsStatic') {
        main = `<span class="dh-fqdn" title="${esc(L('静态解析域名', 'Static DNS name'))}"><i>⇢</i>${ex(name)}</span>${wildTag}`;
        smallTxt = r.address ? `<span class="dh-fqdn-rr">→ ${ex(r.address)}</span>${r.comment ? ' · ' + ex(r.comment) : ''}` : ex(sub);
      } else {
        /* DHCP 租约：dynamic=true 动态获取（蓝），false 静态保留 / 地址绑定（琥珀），一眼区分来源 */
        let leaseTag = '';
        if (sec === 'dhcpLeases') {
          const isDyn = String(r.dynamic == null ? '' : r.dynamic).toLowerCase() === 'true';
          leaseTag = ` <span class="dh-lease-tag ${isDyn ? 'dyn' : 'static'}" title="${esc(isDyn ? L('动态获取的租约', 'Dynamically assigned lease') : L('静态保留 / 地址绑定', 'Static reservation / address binding'))}">${esc(isDyn ? L('动态', 'Dynamic') : L('静态保留', 'Reserved'))}</span>`;
        }
        main = `${ex(name)}${wildTag}${leaseTag}`;
        smallTxt = ex(sub);
      }
      return `<div class="cell dh-host">${icon}<span class="dh-host-txt"><b>${main}</b><small>${smallTxt}</small></span></div>`;
    }
    /* DNS 服务：缓存最大 TTL 翻中文时长（1w → 1 周），原值放 title */
    if (sec === 'dns' && c.k === 'cache-max-ttl') {
      const h = ttlHuman(v);
      return `<span class="dh-ttl" title="${ex(v == null ? '' : v)}">${esc(h || '—')}</span>`;
    }
    /* 纯文本接口列做成灰色胶囊，与 IPv4 地址页的 .chain 一致；host 富单元格保留原样 */
    if (c.render === 'plain' && (c.k === 'interface' || c.k === 'interface-name')) return `<span class="chain">${ex(empty)}</span>`;
    if (sec === 'dhcpLeases' && c.render === 'addr') {
      const ip = String(v == null ? '' : v).trim();
      if (!ip) return `<span class="dh-cell">—</span>`;
      const isDyn = String(r.dynamic == null ? '' : r.dynamic).toLowerCase() === 'true';
      return `<span class="dh-lease-ip ${isDyn ? 'dyn' : 'static'}" title="${esc(isDyn ? L('动态租约', 'Dynamic lease') : L('静态保留', 'Static reservation'))}">${ex(ip)}</span>`;
    }
    if (sec === 'dhcpLeases' && c.render === 'mac') {
      const mac = String(v == null ? '' : v).trim();
      return mac ? `<span class="dh-mac-pill" title="${esc(L('客户端 MAC 地址', 'Client MAC address'))}">${ex(mac)}</span>` : `<span class="dh-cell">—</span>`;
    }
    if (c.render === 'addr') return `<span class="addr dh-val">${ex(empty)}</span>`;
    if (c.render === 'mac') return `<span class="dh-mac">${ex(empty)}</span>`;
    if (sec === 'dns' && c.k === 'cache-size') {
      const h = kibHuman(v);
      return h ? `<span class="dh-cache" title="${ex(v)}">${esc(h)}</span>` : `<span class="num">—</span>`;
    }
    /* DNS 服务 · 动态下发：拆成 DNS 小标 + 地址胶囊，与上游 DNS 服务商胶囊统一 */
    if (sec === 'dns' && c.k === 'dynamic-servers') {
      const ips = dnsServerPills(v);
      return ips ? `<span class="dh-dyn-srv"><span class="dh-dyn-tag">${esc(L('下发', 'Push'))}</span>${ips}</span>` : `<span class="dh-cell">—</span>`;
    }
    if (c.render === 'num') return `<span class="num">${ex(empty)}</span>`;
    if (c.render === 'mono') return `<span class="mono dh-mono">${ex(empty)}</span>`;
    if (c.render === 'bool') return `<span class="badge ${boolOn(v) ? 'teal' : 'neutral'}">${esc(boolOn(v) ? L('是', 'Yes') : L('否', 'No'))}</span>`;
    if (c.render === 'enabled') return `<span class="status"><span class="dot ${isOn(r) ? 'is-green' : 'is-muted'}"></span>${esc(isOn(r) ? L('启用', 'Enabled') : L('禁用', 'Disabled'))}</span>`;
    if (c.render === 'lease-status') return leaseStatusHtml(v);
    return `<span class="dh-cell">${ex(empty)}</span>`;
  }

  /* ---------- 筛选 / chips / 分页 ---------- */
  /* 把 RouterOS 的 expires-after（如 1d2h3m 或绝对时间）解析为剩余秒数；null 表示无法解析 */
  /* RouterOS 时长：1d2h3m4s / HH:MM:SS / 纯秒；never -> Infinity */
  function parseDurSecs(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return null;
    if (/^never$/i.test(s)) return Infinity;
    const m = s.match(/^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
    if (m && (m[1] || m[2] || m[3] || m[4])) {
      return Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
    }
    const hms = s.match(/^(\d{1,3}):([0-5]?\d):([0-5]?\d)$/);
    if (hms) return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
    return null;
  }
  function leaseRemainSecs(r) {
    const raw = String((r && r['expires-after']) || '').trim();
    if (!raw) return null;
    const d = parseDurSecs(raw);
    if (d != null) return d;
    const t = Date.parse(raw);
    if (Number.isFinite(t)) return Math.round((t - Date.now()) / 1000);
    return null;
  }
  /* 进度条分母：本行 lease-time -> 同名 DHCP 服务端 lease-time -> 24h */
  function leaseTotalSecs(r) {
    const own = parseDurSecs(r && r['lease-time']);
    if (own != null && Number.isFinite(own) && own > 0) return own;
    const srv = String((r && r.server) || '');
    const list = (typeof rows === 'function' ? rows('dhcpServers') : []) || [];
    const hit = (srv && list.find((s) => String(s.name || '') === srv)) || list[0];
    const cfg = hit ? parseDurSecs(hit['lease-time']) : null;
    if (cfg != null && Number.isFinite(cfg) && cfg > 0) return cfg;
    return 86400;
  }
  function humanRemain(secs) {
    if (secs >= 86400) {
      const d = Math.floor(secs / 86400), h = Math.floor((secs % 86400) / 3600);
      return d + L(' 天', ' d') + (h ? ' ' + h + L(' 小时', ' h') : '');
    }
    if (secs >= 3600) return Math.floor(secs / 3600) + L(' 小时', ' h') + ' ' + Math.floor((secs % 3600) / 60) + L(' 分', ' m');
    if (secs >= 60) return Math.floor(secs / 60) + L(' 分', ' min') + (secs % 60 ? ' ' + (secs % 60) + L(' 秒', ' s') : '');
    return secs + L(' 秒', ' s');
  }
  /* 到期单元格：所有租约统一进度条（剩余/租期），颜色按剩余比例分档 */
  function dhExpBar(pct, label, level, raw) {
    return `<span class="dh-expire ${level}" title="${ex(raw)}">`
      + `<span class="dh-exp-label">${esc(label)}</span>`
      + `<span class="dh-exp-bar"><i style="width:${pct}%"></i></span></span>`;
  }
  function leaseExpireHtml(r) {
    const raw = String((r && r['expires-after']) || '').trim();
    const status = String((r && r.status) || '').toLowerCase();
    if (status === 'expired') return dhExpBar(0, L('已过期', 'Expired'), 'expired', raw);
    if (!raw) return `<span class="dh-cell">—</span>`;
    if (/^never$/i.test(raw)) return dhExpBar(100, L('永久', 'Permanent'), 'permanent', raw);
    const secs = leaseRemainSecs(r);
    if (secs == null) return `<span class="dh-cell">${ex(raw)}</span>`;
    if (secs <= 0) return dhExpBar(0, L('已过期', 'Expired'), 'expired', raw);
    const pct = Math.max(4, Math.min(100, Math.round(secs / Math.max(leaseTotalSecs(r), 1) * 100)));
    const level = pct <= 12 ? 'danger' : (pct <= 40 ? 'soon' : 'good');
    return dhExpBar(pct, L('还剩 ', 'in ') + humanRemain(secs), level, raw);
  }
  function expiresSoon(r) {
    const secs = leaseRemainSecs(r);
    return secs != null && secs > 0 && secs <= 3600;
  }
  function chipsFor(sec) {
    const rs = rows(sec), out = [['all', L('全部', 'All'), rs.length]];
    if (sec === 'dhcpLeases') {
      out.push(['bound', L('已绑定', 'Bound'), rs.filter((r) => String(r.status || '').toLowerCase() === 'bound').length]);
      out.push(['soon', L('即将到期', 'Expiring soon'), rs.filter(expiresSoon).length]);
    } else if (fieldsOf(sec).some((f) => f.key === 'disabled')) {
      out.push(['on', L('已启用', 'Enabled'), rs.filter(isOn).length]);
      out.push(['off', L('已禁用', 'Disabled'), rs.filter((r) => !isOn(r)).length]);
    }
    return out;
  }
  function filteredRows(sec) {
    let rs = rows(sec).slice();
    if (R.chip === 'bound') rs = rs.filter((r) => String(r.status || '').toLowerCase() === 'bound');
    else if (R.chip === 'soon') rs = rs.filter(expiresSoon);
    else if (R.chip === 'on') rs = rs.filter(isOn);
    else if (R.chip === 'off') rs = rs.filter((r) => !isOn(r));
    const q = R.q.trim().toLowerCase();
    if (q) rs = rs.filter((r) => Object.keys(r).some((k) => String(r[k] == null ? '' : r[k]).toLowerCase().indexOf(q) >= 0));
    return rs;
  }
  function noteFor(sec) {
    if (sec === 'dhcpLeases') {
      const srv = rows('dhcpServers')[0];
      return L('租期', 'Lease') + ' ' + (srv && srv['lease-time'] ? srv['lease-time'] : '—');
    }
    /* 静态 DNS 不显示上游 DNS 提示语，沿用其他分页的「共 N 条」纯文字口径 */
    if (sec === 'dns') return L('单例配置 · 真实数据', 'Singleton · live');
    return L('共', 'Total') + ' ' + rows(sec).length + ' ' + L('条', 'entries');
  }

  /* ---------- 面板渲染 ---------- */
  function addButtonHtml(sec) {
    if (!canWrite(sec) || (sectionDef(sec) && sectionDef(sec).singleton)) return '';
    return `<button class="btn" type="button" data-act="dh-add">${ic('plus')}${esc(L('新增', 'Add'))}</button>`;
  }
  function toolbarHtml(sec) {
    const chips = chipsFor(sec).map(([v, label, count]) => `<button class="chip ${v === R.chip ? 'on' : ''}" type="button" data-act="dh-chip" data-chip="${ex(v)}">${esc(label)} <b>${count}</b></button>`).join('');
    /* 静态 DNS 的新增按钮与租约一致，放在工具条右侧；左侧沿用其他分页的纯文字计数 */
    const add = addButtonHtml(sec);
    const noteText = noteFor(sec);
    const note = noteText ? `<span class="toolbar-note">${esc(noteText)}</span>` : '';
    return `<div class="toolbar">
      <label class="field">${ic('search')}<input id="dhSearch" placeholder="${esc(L('搜索主机名、IP 或地址…', 'Search host, IP or address…'))}" aria-label="${esc(L('搜索', 'Search'))}"></label>
      <div class="chips">${chips}</div>
      <span class="spacer"></span>
      ${note}${add}
    </div>`;
  }
  /* 滚动浏览分区（替代翻页）：DHCP 租约。DNS 静态 147 行等大数据量仍沿用翻页。 */
  const SCROLL_SECS = ['dhcpLeases', 'dhcpClients'];
  function tableHtml(sec) {
    const all = filteredRows(sec);
    const scrollMode = SCROLL_SECS.indexOf(sec) >= 0;
    const size = scrollMode ? Math.max(all.length, 1) : PAGE_SIZE;
    const pages = Math.max(1, Math.ceil(all.length / size));
    R.page = scrollMode ? 1 : Math.max(1, Math.min(R.page, pages));
    const start = scrollMode ? 0 : (R.page - 1) * PAGE_SIZE;
    const rs = scrollMode ? all : all.slice(start, start + PAGE_SIZE);
    const cols = columnsFor(sec);
    const head = cols.map((c) => `<th${c.render === 'num' ? ' class="r"' : ''}>${esc(c.l)}</th>`).join('') + '<th></th>';
    const body = rs.map((r) => `<tr${sec === 'dnsStatic' && !isOn(r) ? ' class="dh-disabled"' : ''}>${cols.map((c) => `<td class="${c.render === 'num' ? 'r num' : (c.render === 'mac' || c.render === 'mono' ? 'mono' : '')}" data-label="${esc(c.l)}">${cellHtml(sec, c, r)}</td>`).join('')}
      <td><button class="row-more" type="button" data-act="dh-more" data-sec="${sec}" data-id="${ex(r['.id'] || '')}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td></tr>`).join('');
    const skRow = () => `<tr class="iv-skel">${cols.map((_, j) => `<td><span class="sk sk-line w${[55, 40, 70][j % 3]}"></span></td>`).join('')}<td></td></tr>`;
    const emptyRow = R.loading && !all.length
      ? Array.from({ length: 5 }, skRow).join('')
      : `<tr><td colspan="${cols.length + 1}" style="text-align:center;color:var(--v2-faint);padding:28px">${esc(L('暂无数据', 'No data'))}</td></tr>`;
    const pager = !scrollMode && pages > 1
      ? `<span class="dh-pager"><button class="btn icon-only dh-prev" type="button" data-act="dh-page" data-page="${R.page - 1}" ${R.page <= 1 ? 'disabled' : ''} title="${esc(L('上一页', 'Previous'))}">${ic('chevron')}</button><span class="mono">${R.page} / ${pages}</span><button class="btn icon-only" type="button" data-act="dh-page" data-page="${R.page + 1}" ${R.page >= pages ? 'disabled' : ''} title="${esc(L('下一页', 'Next'))}">${ic('chevron')}</button></span>`
      : '';
    const foot = `<div class="table-foot"><span>${esc(L('显示', 'Showing'))} ${all.length ? start + 1 : 0}–${scrollMode ? all.length : Math.min(start + PAGE_SIZE, all.length)} / ${esc(L('共', 'Total'))} ${all.length} ${esc(L('条', 'entries'))}</span>${pager}${scrollMode ? `<span class="ui-scroll-hint">${esc(L('向下滚动浏览全部', 'Scroll to browse all'))}</span>` : ''}</div>`;
    const group = `<colgroup>${(COL_WIDTHS[sec] || []).map((w) => `<col style="width:${w}">`).join('')}<col style="width:34px"></colgroup>`;
    return `<div class="table-scroll${scrollMode ? ' ui-scroll-table' : ''}"><table class="dt">${group}<thead><tr>${head}</tr></thead><tbody>${body || emptyRow}</tbody></table></div>${foot}`;
  }
  function panelBody(sec) {
    const notice = R.err[sec]
      ? `<div class="notice dh-notice">${ex(R.err[sec])} <button class="btn" type="button" data-act="dh-refresh">${esc(L('重试', 'Retry'))}</button></div>` : '';
    if (R.err[sec] && !rows(sec).length) return notice;
    return notice + toolbarHtml(sec) + tableHtml(sec);
  }

  /* ---------- KPI ---------- */
  function kpiCard(iconName, color, title, value, statusHtml, footLeft, footRight) {
    /* footLeft / footRight 由调用处负责转义动态值（地址池迷你条需要保留 HTML） */
    return `<article class="card kpi"><div class="kpi-top"><span class="kpi-ico ${color}">${ic(iconName)}</span>${esc(title)}</div>
      <div class="kpi-main"><div class="kpi-num">${value}</div>${statusHtml ? `<span class="status">${statusHtml}</span>` : ''}</div>
      <div class="kpi-foot"><span>${footLeft}</span><span>${footRight}</span></div></article>`;
  }
  function kpisHtml() {
    const leases = rows('dhcpLeases');
    const hasDynamic = leases.some((r) => 'dynamic' in r);
    const dynamic = hasDynamic ? leases.filter((r) => boolOn(r.dynamic)).length : 0;
    const staticCount = hasDynamic ? (leases.length - dynamic) : leases.length;
    const bound = leases.filter((r) => String(r.status || '').toLowerCase() === 'bound').length;
    const pool = poolStats();
    const servers = rows('dhcpServers');
    const onServers = servers.filter(isOn).length;
    const srv = servers[0] || {};
    const d = dnsRow();
    const cache = dnsCache();
    return [
      kpiCard('dhcp', 'blue', L('DHCP 租约', 'DHCP leases'), String(leases.length),
        statusDot(leases.length > 0, L('正常', 'OK')),
        L('动态', 'Dynamic') + ' ' + dynamic + ' · ' + L('静态', 'Static') + ' ' + staticCount,
        bound + ' ' + L('在线', 'online')),
      kpiCard('layers', 'teal', L('地址池使用', 'Pool usage'),
        (pool.hasPool ? pool.pct.toFixed(1) : '—') + (pool.hasPool ? '<span class="u pct">%</span>' : ''),
        '', pool.used + ' / ' + (pool.hasPool ? pool.total : '—') + ' ' + L('个地址', 'addresses'),
        `<span class="mini-bar"><i style="background:var(--v2-teal);width:${pool.hasPool ? Math.min(100, pool.pct) : 0}%"></i></span>`),
      kpiCard('pulse', 'violet', L('DNS 缓存使用率', 'DNS cache usage'),
        (cache.pct == null ? '—' : cache.pct.toFixed(1)) + (cache.pct == null ? '' : '<span class="u pct">%</span>'),
        statusDot(boolOn(d['allow-remote-requests']), L('已启用', 'Enabled')),
        L('静态记录', 'Static records') + ' ' + rows('dnsStatic').length,
        L('已用', 'Used') + ' ' + ex(cache.usedLabel) + ' / ' + ex(cache.totalLabel)),
      kpiCard('globe', 'green', L('DHCP 服务器', 'DHCP servers'), String(servers.length),
        statusDot(onServers > 0, L('运行中', 'Running')),
        ex(String(srv.name || '—')) + ' · ' + ex(String(srv.interface || '—')),
        L('租期', 'Lease') + ' ' + ex(String(srv['lease-time'] || '—'))),
    ].join('');
  }

  /* ---------- rail 卡片 ---------- */
  function railHtml() {
    const pool = poolStats();
    const fp = (n) => pool.hasPool ? n.toFixed(1) + '%' : '—';
    const usedBar = pool.hasPool ? Math.min(100, pool.pct) : 0;
    const reservedBar = pool.hasPool ? Math.min(100 - usedBar, pool.reservedPct) : 0;
    /* 与带宽控制摘要条同构：大数值(当前占用) + 徽章(占比) + 进度条 + 横排图例 + 尾注。
       大数值用绝对地址数（对应带宽控制的当前流量），徽章用占比（对应上限百分比）。 */
    const occ = pool.used + pool.reserved;
    const usage = `<div class="bw-summary">` +
      poolRangesHtml() +
      `<div class="usage-summary"><b>${pool.hasPool ? occ : '—'}</b><span> / ${pool.hasPool ? pool.total : '—'} ${esc(L('个地址占用', 'addresses occupied'))}</span>` +
      `<span class="badge info" style="margin-left:auto">${pool.hasPool ? Math.round(pool.pct) : 0}%</span></div>` +
      `<div class="usage-bar" style="height:7px;margin:10px 0 8px"><i style="width:${usedBar}%;background:var(--v2-accent)"></i><i style="width:${reservedBar}%;background:var(--v2-amber)"></i></div>` +
      `<div class="bw-legend">` +
      `<span><i style="background:var(--v2-accent)"></i>${esc(L('已分配', 'Allocated'))} <b>${pool.used}</b> <small>${fp(pool.pct)}</small></span>` +
      `<span><i style="background:var(--v2-amber)"></i>${esc(L('保留', 'Reserved'))} <b>${pool.reserved}</b> <small>${fp(pool.reservedPct)}</small></span>` +
      `<span><i style="background:var(--v2-line)"></i>${esc(L('空闲', 'Free'))} <b>${pool.free}</b> <small>${fp(pool.freePct)}</small></span>` +
      `</div>` +
      `<div class="sub-note" style="margin-top:10px">${esc(L('动态分配 + 静态保留', 'dynamic + reserved') + ' · ' + (pool.hasPool ? pool.free : '—') + ' ' + L('个地址可用', 'addresses free'))}</div>` +
      `</div>`;

    const d = dnsRow();
    const cache = dnsCache();
    const dnsOn = boolOn(d['allow-remote-requests']);
    const sp = splitDnsServers(d.servers);
    /* 上游 DNS 按已知公共服务商着色，便于一眼识别来源 */
    const upstreamHtml = [sp.v4, sp.v6].filter(Boolean).map(dnsServerPills).join('<br>') || '—';
    const hasDoh = Object.prototype.hasOwnProperty.call(d, 'use-doh-server');
    const dohVal = hasDoh ? String(d['use-doh-server'] || '').trim() : '';
    /* RouterOS 中 use-doh-server 为 DoH URL：非空即启用；空/否值视为未启用 */
    const dohOn = !!dohVal && !/^(false|no|off|0|none|-)$/i.test(dohVal);
    const dohHtml = !hasDoh
      ? '—'
      : (dohOn
        ? `<b class="dh-doh on">${esc(L('已启用', 'Enabled'))}</b>`
        : `<b class="dh-doh">${esc(L('未启用', 'Inactive'))}</b>`);
    /* 缓存占用摘要条：主角已用/容量，进度条占用，尾注静态记录数。RouterOS 无命中计数，
       此处为 cache-used / cache-size 的真实占用。 */
    const cacheFmt = (kibVal) => kibVal == null ? '—' : (kibVal >= 1024 ? (kibVal / 1024).toFixed(kibVal >= 10240 ? 0 : 1) + ' MB' : Math.round(kibVal) + ' KiB');
    const usedMB = cacheFmt(cache.used), totalMB = cacheFmt(cache.total);
    const cachePct = cache.pct == null ? 0 : cache.pct;
    const cacheBar = `<div class="bw-summary" title="${esc(L('RouterOS 未提供命中计数，此处为 cache-used / cache-size 的真实占用', 'RouterOS exposes no hit counters; this is real cache-used / cache-size'))}"><div class="usage-summary"><b>${usedMB}</b><span> / ${totalMB} ${esc(L('缓存', 'cache'))}</span>` +
      `<span class="badge info" style="margin-left:auto">${cache.pct == null ? '—' : Math.round(cachePct) + '%'}</span></div>` +
      `<div class="usage-bar" style="height:7px;margin:10px 0 8px"><i style="width:${Math.min(100, cachePct)}%;background:var(--v2-amber)"></i></div>` +
      `<div class="bw-legend"><span><i style="background:var(--v2-amber)"></i>${esc(L('已用', 'Used'))} <b>${usedMB}</b></span>` +
      `<span style="margin-left:auto">${rows('dnsStatic').length} ${esc(L('条静态记录', 'static records'))}</span></div></div>`;
    const dnsBody = cacheBar +
      `<div class="kv"><span>${esc(L('上游服务器', 'Upstream servers'))}</span><b class="mono dh-upstream">${upstreamHtml}</b></div>
      <div class="kv"><span>DoH</span>${dohHtml}</div>
      <a class="link" href="javascript:void(0)" data-act="dh-edit-dns">${esc(L('编辑 DNS 配置', 'Edit DNS config'))}${ic('chevron')}</a>`;

    const statics = rows('dnsStatic').slice(0, 4);
    const staticBody = statics.length
      ? statics.map((r) => `<div class="kv"><span class="mono">${ex(r.name || '—')}</span><b class="mono">${ex(r.address || '—')}</b></div>`).join('') +
        `<a class="link" href="javascript:void(0)" data-act="dh-goto" data-sec="dnsStatic">${esc(L('全部静态记录', 'All static records'))}${ic('chevron')}</a>`
      : `<div class="pg-empty">${ic('globe')}<div>${esc(L('暂无静态记录', 'No static records'))}</div></div>`;

    return [
      miniCard(L('地址池使用率', 'Pool usage'), poolLabel(), usage),
      `<section class="card"><div class="card-head"><div><h2 class="card-title">${esc(L('DNS 服务', 'DNS service'))}</h2><div class="card-sub">${esc(L('缓存 DNS · 本地解析', 'Caching DNS · local resolve'))}</div></div><span class="badge ${dnsOn ? 'teal' : 'neutral'}">${esc(dnsOn ? L('已启用', 'Enabled') : L('未启用', 'Inactive'))}</span></div><div class="rail-body">${dnsBody}</div></section>`,
      miniCard(L('静态 DNS', 'Static DNS'), L('本地域名映射', 'Local name mapping'), staticBody),
    ].join('');
  }

  /* ---------- 页面骨架 ---------- */
  function tabsHtml() {
    return `<div class="panel-tabs" data-tabs>${SECTIONS.map((s) => {
      const count = s === 'dns' ? (rows('dns').length ? 1 : 0) : rows(s).length;
      return `<button class="panel-tab ${s === R.section ? 'on' : ''}" type="button" data-act="dh-tab" data-tab="${s}">${esc(tabLabel(s))}<span class="pt-count">${count}</span></button>`;
    }).join('')}</div>`;
  }
  function pageHead() {
    const meta = [
      L('主路由', 'Main router'), 'RouterOS',
      rows('dhcpLeases').length + ' ' + L('条租约', 'leases'),
      poolStats().hasPool ? L('地址池', 'Pool') + ' ' + poolStats().pct.toFixed(1) + '%' : L('未配置地址池', 'No pool'),
      boolOn(dnsRow()['allow-remote-requests']) ? L('DNS 缓存已启用', 'DNS cache enabled') : L('DNS 缓存未启用', 'DNS cache off'),
    ];
    return `<div class="page-head"><div><h1>${esc(L('DHCP 与 DNS', 'DHCP & DNS'))}</h1>
      <div class="meta">${meta.map((m, i) => (i ? '<span class="sep"></span>' : '') + `<span${i >= 2 ? ' class="hide-sm"' : ''}>${esc(m)}</span>`).join('')}</div></div>
      <div class="actions"><span class="live"><span class="dot"></span>${relTimeT(R.loadedAt)}</span></div></div>`;
  }
  function html() {
    const leases = rows('dhcpLeases');
    const hasDynamic = leases.some((r) => 'dynamic' in r);
    const staticCount = hasDynamic ? leases.filter((r) => !boolOn(r.dynamic)).length : leases.length;
    const bound = leases.filter((r) => String(r.status || '').toLowerCase() === 'bound').length;
    /* 摘要条：主角在线租约，分段按状态（已绑定 / 待分配 / 其他），徽章租约总数，尾注静态 + 地址池。 */
    const waiting = leases.filter((r) => String(r.status || '').toLowerCase() === 'waiting').length;
    const other = Math.max(0, leases.length - bound - waiting);
    const lsum = leases.length || 1;
    const pBound = (bound / lsum * 100).toFixed(1), pWait = (waiting / lsum * 100).toFixed(1);
    const leaseBar = `<div class="bw-summary"><div class="usage-summary"><b>${bound}</b><span> / ${leases.length} ${esc(L('条租约在线', 'leases online'))}</span>` +
      `<span class="badge info" style="margin-left:auto">${leases.length ? Math.round(bound / lsum * 100) : 0}%</span></div>` +
      `<div class="usage-bar" style="height:7px;margin:10px 0 8px">` +
      `<i style="width:${pBound}%;background:var(--v2-accent)"></i>` +
      `<i style="width:${pWait}%;background:var(--v2-amber)"></i>` +
      `<i style="width:${(other / lsum * 100).toFixed(1)}%;background:var(--v2-line)"></i></div>` +
      `<div class="bw-legend">` +
      `<span><i style="background:var(--v2-accent)"></i>${esc(L('已绑定', 'Bound'))} <b>${bound}</b> <small>${pBound}%</small></span>` +
      `<span><i style="background:var(--v2-amber)"></i>${esc(L('待分配', 'Waiting'))} <b>${waiting}</b> <small>${pWait}%</small></span>` +
      `<span><i style="background:var(--v2-line)"></i>${esc(L('其他', 'Other'))} <b>${other}</b></span>` +
      `<span style="margin-left:auto">${staticCount} ${esc(L('静态', 'static'))} · ${R.pools.length} ${esc(L('地址池', 'pools'))}</span></div></div>`;
    return `${pageHead()}
      <div class="grid align-start">
        <div class="kpis">${kpisHtml()}</div>
        <section class="card span8"><div class="card-head"><div><h2 class="card-title">${esc(L('租约与解析', 'Leases & resolution'))}</h2>
          <div class="card-sub">${esc(secTitle(R.section) + ' · ' + (secPath(R.section) || '—'))}</div></div>
          <button class="btn icon-only" type="button" data-act="dh-menu" title="${esc(L('更多', 'More'))}" aria-label="${esc(L('更多', 'More'))}">${ic('more')}</button></div>
          ${leaseBar}
          ${tabsHtml()}
          <div class="tab-panel on" data-panel="${R.section}">${panelBody(R.section)}</div>
        </section>
        <div class="span4 rail">${railHtml()}</div>
      </div>`;
  }

  /* ---------- 重绘与事件 ---------- */
  function bindSearch() {
    const s = $('dhSearch');
    if (!s) return;
    s.value = R.q;
    s.oninput = () => {
      R.q = s.value;
      R.page = 1;
      repaintPanel();
      const n = $('dhSearch');
      if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); }
    };
  }
  function repaintPanel() {
    const host = document.querySelector('.ui-v2 .content.pg-dhcp .tab-panel');
    if (!host) return;
    window.PageRuntime.patch(host, panelBody(R.section), { source: 'dhcp:panel' });
    bindSearch();
  }
  function paint() {
    const c = $('content');
    if (!c || SECTIONS.indexOf(state.section) < 0) return;
    c.className = 'content dash pg-dhcp';
    window.PageRuntime.patch(c, html(), { source: 'dhcp:paint' });
    bindSearch();
    R.softSig = dataSig();
  }
  function goSection(sec) {
    if (SECTIONS.indexOf(sec) < 0) return;
    if (typeof window.navigate === 'function') {
      window.navigate(sec);
    } else {
      state.section = sec; R.section = sec; R.q = ''; R.chip = 'all'; R.page = 1; R.scrolledTab = null;
      paint(); loadAll(false);
    }
  }
  /* 整行点击编辑：可写分类直接打开编辑框，只读分类回退到查看菜单（读取行内 more 数据，覆盖全部分类） */
  function openRowFromTr(tr) {
    const more = tr && tr.querySelector('.row-more[data-act="dh-more"]');
    if (!more) return false;
    const sec = more.dataset.sec || R.section, id = more.dataset.id || '';
    if (canWrite(sec)) openEdit(sec, id); else rowMenu(sec, id, more);
    return true;
  }
  function onClick(e) {
    const el = e.target.closest('[data-act]');
    if (!el && SECTIONS.indexOf(state.section) >= 0) {
      const tr = e.target.closest('tr');
      if (tr && openRowFromTr(tr)) return;
    }
    if (!el || SECTIONS.indexOf(state.section) < 0) return;
    const a = el.dataset.act;
    if (a === 'dh-tab') { if (el.dataset.tab !== R.section) goSection(el.dataset.tab); return; }
    if (a === 'dh-goto') { goSection(el.dataset.sec); return; }
    if (a === 'dh-chip') { R.chip = el.dataset.chip || 'all'; R.page = 1; repaintPanel(); return; }
    if (a === 'dh-page') { R.page = num(el.dataset.page, 1); repaintPanel(); return; }
    if (a === 'dh-refresh') { loadAll(true); return; }
    if (a === 'dh-add') { openAdd(R.section); return; }
    if (a === 'dh-edit-dns') { openEdit('dns', dnsRow()['.id'] || ''); return; }
    if (a === 'dh-more') { rowMenu(el.dataset.sec || R.section, el.dataset.id, el); return; }
    if (a === 'dh-menu') { openCardMenu(el); return; }
  }
  function exportCsv() {
    const sec = R.section;
    const fs = fieldsOf(sec).filter((f) => f.key !== '.id');
    const lines = [];
    lines.push('# ' + secTitle(sec) + ' (' + secPath(sec) + ')');
    lines.push(fs.map((f) => L(f.label && f.label.zh || f.key, f.label && f.label.en || f.key)).join(','));
    filteredRows(sec).forEach((r) => lines.push(fs.map((f) => '"' + String(r[f.key] == null ? '' : r[f.key]).replace(/"/g, '""') + '"').join(',')));
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'ros-' + sec + '-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    say(L('已导出当前分类数据', 'Exported current section'), 'ok');
  }
  function openCardMenu(anchor) {
    const u = window.UI;
    if (!u || !u.openMenu) return;
    u.openMenu(anchor, [
      { label: L('导出当前表格', 'Export current table'), sub: L('CSV · 当前筛选结果', 'CSV · current filter'), icon: 'i-download', action: () => exportCsv() },
      { sep: true },
      { label: L('回到顶部', 'Back to top'), icon: 'i-up', action: () => { try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); } } },
    ], { head: `<div class="ui-menu-head"><b>${esc(L('表格选项', 'Table options'))}</b><small>${esc(tabLabel(R.section))}</small></div>` });
  }

  function install() {
    if (window.__dhcpDnsV3Installed) return;
    window.__dhcpDnsV3Installed = true;
    const content = $('content');
    if (content) content.addEventListener('click', onClick);
    if (typeof window.renderPage === 'function') {
      const orig = window.renderPage;
      window.renderPage = function () {
        const r = orig.apply(this, arguments);
        if (SECTIONS.indexOf(state.section) >= 0) {
          if (R.section !== state.section) { R.section = state.section; R.q = ''; R.chip = 'all'; R.page = 1; R.scrolledTab = null; }
          paint();
          loadAll(false);
        }
        return r;
      };
    }
    if (SECTIONS.indexOf(state.section) >= 0 && $('content')) { R.section = state.section; paint(); loadAll(false); }
    window.PageRuntime.register({
      id: 'dhcpDns',
      sections: SECTIONS,
      defer: true,
      poll: { interval: 8000, run: (ctx) => loadAll(true, true, ctx) }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install); else install();
})();
