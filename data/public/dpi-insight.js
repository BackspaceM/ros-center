'use strict';
/* ============================================================
   流量洞察 v3 · ros-center 内置 DPI（5 页 · 左侧菜单独立入口）
   - section：dpiApps / dpiPeople / dpiDestinations / dpiProxy / dpiRules
   - 数据来自 /api/dpi/*（ros-center 内置 internal/dpi，原生 Go）
   - 写操作（规则、识别库、成员、mihomo 设置）要求 config:write
   - 识别库 = 订阅链接（GitHub 仓库 / 列表文件）自动下载并应用（识别规则页内管理）
   - 结构：page-head + grid（kpis + 卡片流），自动刷新
   ============================================================ */
(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ex = esc;
  const ic = (id) => `<svg class="i" aria-hidden="true"><use href="#i-${id}"/></svg>`;
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d == null ? 0 : d); };

  const SECTIONS = ['dpiApps', 'dpiPeople', 'dpiDestinations', 'dpiProxy', 'dpiRules'];
  const RANGES = [
    ['today', '今天', 'Today'], ['yesterday', '昨天', 'Yesterday'],
    ['last7', '近 7 天', 'Last 7d'], ['week', '本周', 'This week'],
    ['month', '本月', 'This month'], ['last30', '近 30 天', 'Last 30d'],
  ];
  const PALETTE = ['var(--v2-accent)', 'var(--v2-teal)', 'var(--v2-violet)', 'var(--v2-amber)', 'var(--v2-red)', 'var(--v2-green)', '#7c8db5', '#5aa9e6'];
  const KIND_LABEL = { domain: ['域名', 'Domain'], cidr: ['IP 段', 'CIDR'], port: ['端口', 'Port'] };
  /* 行为标签阈值单位（对应后端 tagRules 的 basis）：天数类按天、时长类按分钟输入，提交时换算成秒。 */
  const TH_ORDER = ['late_night', 'screen_over', 'game_over', 'short_video_over', 'adult', 'study_leisure',
    'job', 'stock_work', 'game_work', 'video_work', 'shop_work'];
  const TH_UNIT = {
    late_night: 'days', screen_over: 'days', game_over: 'days', short_video_over: 'days',
    adult: 'days', job: 'days', study_leisure: 'minutes',
    stock_work: 'minutes', game_work: 'minutes', video_work: 'minutes', shop_work: 'minutes',
  };

  const R = {
    section: 'dpiApps', range: 'today',
    loading: {}, err: {}, loadedAt: {}, inflight: {}, settingsErr: '',
    busy: false, suspendRepaint: false, pendingRepaint: false,
    apps: null, aq: '', acat: 'all', apage: 1,
    people: null, ppage: 1, ptab: 'member',
    dest: null, dkind: 'all', dmerge: false, dq: '', dqTimer: null, focus: '', dpage: 1,
    dcc: '', world: undefined, worldErr: false, worldInflight: false, worldRings: null, mapStruct: '', mapCache: '',
    proxy: null, proxyTest: null, rypage: 1,
    rules: null, ruleStats: null, rq: '', rq2: '', rpage: 1, rkind: 'all', rqTimer: null, unknown: null, unknownSel: new Set(), upage: 1, testRes: null,
    lib: null, libBusy: {}, libBusyAll: false, libBusyAsn: false, asnProgress: null, libCheckResult: null,
    settings: null, meta: null, hosts: null, hostsAt: 0, setTab: 'time', setDraft: null,
    appIcons: null, appIconsAt: 0, appIconLib: null,
    installed: false,
  };
  let asnPollTimer = null;

  /* ---------- 分页（12 行/页，与 DHCP/DNS、流量监控等页面同款翻页控件） ---------- */
  const PAGE = 12;
  function pagerHtml(page, pages, act) {
    if (pages <= 1) return '';
    return `<span class="dh-pager">
      <button class="btn icon-only dh-prev" type="button" data-act="${act}" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''} title="${esc(L('上一页', 'Previous'))}">${ic('chevron')}</button>
      <span class="mono">${page} / ${pages}</span>
      <button class="btn icon-only" type="button" data-act="${act}" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''} title="${esc(L('下一页', 'Next'))}">${ic('chevron')}</button>
    </span>`;
  }
  function footRange(start, count, total, unit) {
    return `${esc(L('显示', 'Showing'))} ${total ? start + 1 : 0}–${Math.min(start + count, total)} / ${esc(L('共', 'Total'))} ${esc(fmtN(total))} ${esc(unit)}`;
  }
  function pageSlice(list, page) {
    const pages = Math.max(1, Math.ceil(list.length / PAGE));
    const cur = Math.min(Math.max(1, page || 1), pages);
    const start = (cur - 1) * PAGE;
    return { pages, cur, start, items: list.slice(start, start + PAGE) };
  }

  /* ---------- 基础工具 ---------- */
  function canWrite() { return typeof can === 'function' ? can('config:write') : true; }
  function say(msg, kind) {
    const u = window.UI;
    try {
      if (u && typeof u.toast === 'function') u.toast(msg, kind || 'ok');
      else if (typeof toast === 'function') toast(msg, kind || 'ok');
    } catch (e) { /* ignore */ }
  }
  function relTime(ts) {
    if (!ts) return '—';
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 5) return L('刚刚', 'just now');
    if (s < 60) return s + L(' 秒前', 's ago');
    if (s < 3600) return Math.round(s / 60) + L(' 分钟前', 'min ago');
    if (s < 86400) return Math.round(s / 3600) + L(' 小时前', 'h ago');
    return Math.round(s / 86400) + L(' 天前', 'd ago');
  }
  function fmtDate(ts) {
    if (!ts) return '—';
    const d = new Date(Number(ts) * 1000);
    if (isNaN(d.getTime())) return String(ts);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function fmtB(v) {
    v = Number(v) || 0;
    const neg = v < 0; v = Math.abs(v);
    const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    let s;
    if (i === 0) s = String(Math.round(v));
    else if (v >= 100) s = String(Math.round(v));
    else s = v.toFixed(1).replace(/\.0$/, '');
    return (neg ? '-' : '') + s + ' ' + u[i];
  }
  function fmtN(v) { return (Number(v) || 0).toLocaleString(); }
  function pct(a, b) { return b > 0 ? Math.round((a / b) * 100) : 0; }
  /* 应用图标：上传过自定义图标（data/dpi-icons/）的应用优先显示图片，否则按 id 生成彩色首字母徽标 */
  const APP_COLORS = ['#2563eb', '#0d9488', '#7c3aed', '#d97706', '#059669', '#dc2626', '#0891b2', '#c026d3'];
  function appAvatar(id, name, small) {
    const s = String(id || name || '?');
    const url = R.appIcons && R.appIcons[s];
    if (url) {
      return `<span class="dpi-app-ava img${small ? ' sm' : ''}" aria-hidden="true"><img src="${esc(url)}" alt="" loading="lazy"></span>`;
    }
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
    const bg = APP_COLORS[h % APP_COLORS.length];
    let ch = (Array.from(String(name || id || '?'))[0] || '?');
    ch = /[a-z]/.test(ch) ? ch.toUpperCase() : ch;
    return `<span class="dpi-app-ava${small ? ' sm' : ''}" style="background:${bg}" aria-hidden="true">${esc(ch)}</span>`;
  }
  /* 应用排行里的图标 = 可点击的上传入口（逻辑参照拓扑图图标库：缩图 → base64 → 后端按哈希去重） */
  function appAvatarEdit(a) {
    if (!canWrite()) return appAvatar(a.id, a.name);
    const has = !!(R.appIcons && R.appIcons[a.id]);
    return `<span class="dpi-ava-wrap" data-act="dpi-app-icon" data-app="${esc(a.id)}" role="button" tabindex="0" title="${esc(L('点击上传 / 更换图标', 'Click to upload / change icon'))}">
      ${appAvatar(a.id, a.name)}<span class="dpi-ava-edit" aria-hidden="true">${ic('plus')}</span>
      ${has ? `<button type="button" class="dpi-ava-clear" data-act="dpi-app-icon-clear" data-app="${esc(a.id)}" title="${esc(L('移除自定义图标', 'Remove custom icon'))}">×</button>` : ''}</span>`;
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
  async function ensureAppIcons(force) {
    if (R.appIcons && !force && Date.now() - R.appIconsAt < 60000) return R.appIcons;
    try {
      const d = await dpiGet('/admin/icons');
      R.appIcons = d.apps || {};
      R.appIconLib = d.icons || [];
      R.appIconsAt = Date.now();
    } catch (e) { R.appIcons = R.appIcons || {}; }
    return R.appIcons;
  }
  function pickAppIcon(id) {
    if (!canWrite()) return;
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml';
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.onchange = async () => {
      const f = inp.files && inp.files[0];
      inp.remove();
      if (!f) return;
      try {
        const prepared = await shrinkIcon(f);
        if (prepared.size > 900 * 1024) { say(L('图片需小于 900KB', 'Image must be under 900KB'), 'warn'); return; }
        const dataUrl = await fileToDataUrl(prepared);
        const d = await dpiSend('/admin/icons', 'POST', { data: dataUrl, fileName: f.name, app_id: id });
        R.appIcons = d.apps || R.appIcons;
        R.appIconsAt = Date.now();
        repaint();
        say(d.reused ? L('内容相同，已复用图标库中的现有图标', 'Identical image — reused the existing icon') : L('图标已更新', 'Icon updated'));
      } catch (e) { say(errText(e), 'warn'); }
    };
    inp.click();
  }
  async function clearAppIcon(id) {
    try {
      const d = await dpiSend('/admin/icons/delete', 'POST', { app_id: id });
      R.appIcons = d.apps || {};
      R.appIconsAt = Date.now();
      repaint();
      say(L('已恢复默认图标', 'Reverted to default icon'));
    } catch (e) { say(errText(e), 'warn'); }
  }
  function rangeLabel(r) {
    const hit = RANGES.find((x) => x[0] === (r || R.range));
    return hit ? L(hit[1], hit[2]) : '';
  }
  function rangeChips() {
    return `<div class="seg dpi-range-seg" role="tablist" aria-label="${esc(L('时间范围', 'Time range'))}">${RANGES.map(([v, zh, en]) => `<button type="button" role="tab" class="${R.range === v ? 'on' : ''}" aria-selected="${R.range === v}" data-act="dpi-range" data-range="${v}">${esc(L(zh, en))}</button>`).join('')}</div>`;
  }
  function dpiHost() {
    /* 仅用于代理指南里的地址示例；嗅探自动接入已改用 window.autoRouterSetup()，不再依赖此值 */
    return location.hostname || '127.0.0.1';
  }
  function flag(cc) {
    const s = String(cc || '').toUpperCase();
    if (!/^[A-Z]{2}$/.test(s)) return '';
    return String.fromCodePoint(0x1F1E6 + s.charCodeAt(0) - 65, 0x1F1E6 + s.charCodeAt(1) - 65);
  }
  function ccLabel(cc) {
    const s = String(cc || '').trim().toUpperCase();
    if (!s || s === '-' || s === 'UNKNOWN') return '—';
    const f = flag(s);
    return (f ? f + ' ' : '') + s;
  }
  const REGION_NAMES = {};
  function countryName(cc) {
    const s = String(cc || '').toUpperCase();
    if (!/^[A-Z]{2}$/.test(s)) return cc || '—';
    const loc = (typeof lang === 'string' && lang === 'en') ? 'en' : 'zh-CN';
    try {
      REGION_NAMES[loc] = REGION_NAMES[loc] || new Intl.DisplayNames([loc], { type: 'region' });
      let n = REGION_NAMES[loc].of(s) || s;
      // 中文界面按国内惯例：中国台湾 / 中国香港 / 中国澳门
      if (loc === 'zh-CN' && ['TW', 'HK', 'MO'].includes(s) && !n.startsWith('中国')) n = '中国' + n.replace(/特别行政区$/, '');
      return n;
    } catch (e) { return s; }
  }
  function copyText(t) {
    const done = () => say(L('已复制到剪贴板', 'Copied to clipboard'));
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); }
      catch (e) { say(L('复制失败，请手动选择复制', 'Copy failed, select manually'), 'warn'); }
      ta.remove();
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(t).then(done).catch(fallback);
    } else fallback();
  }

  /* ---------- API ----------
     读接口统一走全局共享源（TTL + 并发去重），与其余页面同源；
     写操作走原生 api 并在成功后清空 DPI 缓存，避免读到过期数据。 */
  function dpiGet(path, force) {
    if (typeof window.loadDpiData === 'function') return window.loadDpiData(path, force);
    return api('/api/dpi' + path, { cache: 'no-store' });
  }
  function clearDpi() { if (typeof window.clearDpiData === 'function') window.clearDpiData(); }
  function dpiSend(path, method, body) {
    return api('/api/dpi' + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body == null ? undefined : JSON.stringify(body),
    }).then((res) => { clearDpi(); return res; });
  }
  async function ensureMeta(force) {
    if (R.meta && !force) return R.meta;
    R.meta = await dpiGet('/admin/meta');
    return R.meta;
  }
  async function ensureHosts(force) {
    if (R.hosts && !force && Date.now() - R.hostsAt < 60000) return R.hosts;
    R.hosts = await dpiGet('/stats/hosts');
    R.hostsAt = Date.now();
    return R.hosts;
  }
  /* 上网行为设置独立预取：与 /people 等重查询并行，避免设置卡被统计接口拖住而一直显示「加载中」；
     失败时记录错误让卡片显示重试入口，而不是无声地停在加载状态。 */
  function ensureSettings() {
    if (R.settings) return Promise.resolve(R.settings);
    return dpiGet('/admin/settings').then((st) => {
      R.settings = st;
      R.settingsErr = '';
      return st;
    }).catch((e) => {
      R.settingsErr = errText(e);
      return null;
    });
  }
  function errText(e) { return String((e && e.message) || e || L('未知错误', 'Unknown error')); }
  function isNotConfigured(msg) { return /未启动|未配置|not configured|DPI_PASSWORD|dpi\.db/i.test(String(msg || '')); }
  function onPage() { return SECTIONS.indexOf(state.section) >= 0; }
  // 新式弹窗（UI v2）打开时 body 带 ui-modal-open，据此判断是否有弹窗处于打开状态。
  function modalOpen() { return document.body.classList.contains('ui-modal-open'); }
  // 弹窗打开时暂停页面重绘：滚轮滚动 / 后台轮询都不应重建 #content，
  // 否则编辑家庭成员等设备选择弹窗会随滚动“闪一下”。
  function mayRepaint() {
    if (!onPage() || R.suspendRepaint) return false;
    if (modalOpen()) return false;
    return true;
  }

  /* ---------- 通用骨架 ---------- */
  function pageHead(zh, en, metas, actions) {
    const m = (metas || []).filter((x) => x != null && x !== '').map((x, i) => {
      const html = (x && typeof x === 'object' && x.html) ? x.html : null;
      return (i ? '<span class="sep"></span>' : '') + (html || `<span${i >= 2 ? ' class="hide-sm"' : ''}>${esc(x)}</span>`);
    }).join('');
    return `<div class="page-head"><div><h1>${esc(L(zh, en))}</h1><div class="meta">${m}</div></div>
      <div class="actions">${actions || ''}</div></div>`;
  }
  function liveAction(sec) {
    const dataBySec = { dpiApps: R.apps, dpiPeople: R.people, dpiDestinations: R.dest, dpiProxy: R.proxy, dpiRules: R.rules };
    const hasData = !!dataBySec[sec];
    const err = R.err[sec];
    // 有上次成功数据时只给轻量角标 + 重试按钮，不整页报错、不回到「正在加载…」
    if (hasData && err) {
      return `<span class="live stale"><span class="dot is-amber"></span>${esc(L('更新失败 · 显示上次数据', 'Update failed · showing last data'))} <button type="button" class="link-btn" data-act="dpi-refresh">${esc(L('重试', 'Retry'))}</button></span>`;
    }
    if (hasData && R.loading[sec]) {
      return `<span class="live"><span class="dot"></span>${esc(L('更新中', 'Updating'))}</span>`;
    }
    return `<span class="live"><span class="dot"></span>${esc(R.loadedAt[sec] ? relTime(R.loadedAt[sec]) : L('加载中', 'loading'))}</span>`;
  }
  /* 在线成员头像堆叠：重叠 mini-av + 剩余计数，颜色循环取项目强调色 */
  const AV_TONES = ['var(--v2-accent)', 'var(--v2-violet)', 'var(--v2-teal)', 'var(--v2-green)', 'var(--v2-amber)'];
  function onlineAvatarStack(online) {
    const shown = online.slice(0, 4);
    const rest = online.length - shown.length;
    const avs = shown.map((p, i) => {
      const ch = esc(String(p.name || '?').trim().charAt(0).toUpperCase() || '?');
      return `<i class="mini-av" style="background:${AV_TONES[i % AV_TONES.length]};color:#fff">${ch}</i>`;
    }).join('');
    const more = rest > 0 ? `<i class="mini-av" style="background:var(--v2-surface-3);color:var(--v2-muted)">+${rest}</i>` : '';
    return `<span class="clients" style="display:flex;align-items:center">${avs}${more}</span>`;
  }
  function kpi(icon, color, title, value, footL, footR, status, extra) {
    return `<article class="card kpi"><div class="kpi-top"><span class="kpi-ico ${color}">${ic(icon)}</span>${esc(title)}</div>
      <div class="kpi-main"><div class="kpi-num">${value}</div>${extra || (status ? `<span class="status">${status}</span>` : '')}</div>
      <div class="kpi-foot"><span>${footL || ''}</span><span>${footR || ''}</span></div></article>`;
  }
  function loadingCard(txt) {
    return `<div class="dpi-loading">${esc(txt || L('正在加载…', 'Loading…'))}</div>`;
  }
  function errCard(msg, retryAct) {
    return `<section class="card dpi-notice"><div class="dpi-notice-ico">${ic('alert')}</div>
      <div class="dpi-notice-txt"><b>${esc(L('流量识别服务暂不可用', 'DPI service unavailable'))}</b>
      <p>${esc(msg)}</p>
      <p class="lg">${esc(isNotConfigured(msg)
        ? L('流量识别已内置在 ros-center 中。请确认容器已发布 2055/udp 与 37008/udp 端口，并在 RouterOS 侧把 IPFIX/TZSP 目标指向本机。', 'DPI runs inside ros-center. Make sure ports 2055/udp and 37008/udp are published, and point RouterOS IPFIX/TZSP at this host.')
        : L('请稍后重试；若持续失败，请查看 ros-center 容器日志。', 'Retry later; if it keeps failing, check the ros-center container logs.'))}</p></div>
      <button class="btn" type="button" data-act="${retryAct || 'dpi-refresh'}">${ic('refresh')}${esc(L('重试', 'Retry'))}</button></section>`;
  }
  function spark(points, cls) {
    const W = 260, H = 52;
    if (!points || !points.length) return `<svg class="dpi-spark ${cls || ''}" viewBox="0 0 ${W} ${H}"><line x1="0" y1="${H - 1}" x2="${W}" y2="${H - 1}" class="axis"/></svg>`;
    const vals = points.map((p) => num(p.up) + num(p.down));
    const max = Math.max(1, ...vals);
    const step = points.length > 1 ? W / (points.length - 1) : W;
    const line = points.map((p, i) => `${i ? 'L' : 'M'}${(i * step).toFixed(1)},${(H - 3 - (vals[i] / max) * (H - 8)).toFixed(1)}`).join('');
    return `<svg class="dpi-spark ${cls || ''}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path d="${line}" class="line"/></svg>`;
  }
  function donut(cats, total) {
    let acc = 0;
    const stops = [];
    cats.forEach((c, i) => {
      const p = total > 0 ? (c.total / total) * 100 : 0;
      if (p > 0) stops.push(`${PALETTE[i % PALETTE.length]} ${acc.toFixed(2)}% ${(acc + p).toFixed(2)}%`);
      acc += p;
    });
    if (acc < 99.99) stops.push(`var(--v2-surface-3) ${acc.toFixed(2)}% 100%`);
    return `<div class="dpi-donut" style="background:conic-gradient(${stops.join(',')})"><div class="dpi-donut-hole"><b>${esc(fmtB(total))}</b><span>${esc(L('总流量', 'total'))}</span></div></div>`;
  }

  /* ============================================================
     页面 1 · 流量识别（应用排行 + 分类分布）
     ============================================================ */
  async function loadApps() {
    if (R.inflight.dpiApps) return;
    R.inflight.dpiApps = true;
    R.loading.dpiApps = true;
    if (mayRepaint() && !R.apps) repaint();
    try {
      const jobs = [dpiGet('/stats/apps?range=' + encodeURIComponent(R.range))];
      jobs.push(ensureSettings());
      const [apps, st] = await Promise.all(jobs);
      R.apps = apps;
      if (st) R.settings = st;
      R.err.dpiApps = '';
      R.loadedAt.dpiApps = Date.now();
    } catch (e) {
      R.err.dpiApps = errText(e);
    }
    R.inflight.dpiApps = false;
    R.loading.dpiApps = false;
    maybeRepaint();
  }

  function appsKpis(A) {
    const t = (A && A.range_total) || { up: 0, down: 0, total: 0, flows: 0 };
    const nApps = A ? A.apps.length : 0;
    const nCats = A ? A.categories.length : 0;
    return [
      kpi('chart', 'blue', L('总流量', 'Total traffic'), `<span class="${A ? '' : 'dim'}">${esc(fmtB(t.total))}</span>`,
        esc(L('上行', 'Up') + ' ' + fmtB(t.up)), esc(L('下行', 'Down') + ' ' + fmtB(t.down))),
      kpi('down', 'teal', L('下行流量', 'Download'), esc(fmtB(t.down)),
        esc(L('占总量', 'Share') + ' ' + pct(t.down, t.total) + '%'), esc(rangeLabel())),
      kpi('pulse', 'amber', L('会话数', 'Flows'), esc(fmtN(t.flows)), esc(rangeLabel()), ''),
      kpi('layers', 'green', L('识别应用', 'Identified apps'), esc(fmtN(nApps)), esc(nCats + L(' 个分类', ' categories')), ''),
    ].join('');
  }

  function appsCatsCard(A) {
    if (!A) return '';
    const total = A.categories.reduce((s, c) => s + num(c.total), 0) || 1;
    const top = A.categories.slice(0, 6);
    const rest = A.categories.slice(6);
    const cats = rest.length
      ? top.concat([{ id: '__other', name: L('其他', 'Other'), total: rest.reduce((s, c) => s + num(c.total), 0) }])
      : top;
    const legend = cats.map((c, i) => `<div class="dpi-legend-row"><span class="sw" style="background:${PALETTE[i % PALETTE.length]}"></span>
      <span class="nm">${esc(L(c.name || c.id, c.name_en || c.name || c.id))}</span>
      <b>${esc(fmtB(c.total))}</b><span class="pc">${pct(c.total, total)}%</span></div>`).join('');
    return `<section class="card"><div class="card-head"><div><h2 class="card-title">${esc(L('分类分布', 'Category share'))}</h2>
      <div class="card-sub">${esc(rangeLabel() + ' · ' + L('按流量占比', 'by traffic'))}</div></div></div>
      <div class="rail-body dpi-donut-wrap">${donut(cats, total)}<div class="dpi-legend">${legend || `<div class="muted">${esc(L('暂无数据', 'No data'))}</div>`}</div></div></section>`;
  }

  function appsTableHtml() {
    const A = R.apps;
    if (!A) return loadingCard();
    const q = R.aq.trim().toLowerCase();
    const rows = A.apps.filter((a) => {
      if (R.acat !== 'all' && a.category !== R.acat) return false;
      if (!q) return true;
      return [a.name, a.name_en, a.id, a.category_name, a.category_name_en, a.group_name].join(' ').toLowerCase().indexOf(q) >= 0;
    });
    const { pages, cur, start, items: shown } = pageSlice(rows, R.apage);
    const top = Math.max(1, ...rows.map((a) => num(a.total)));
    const body = shown.map((a, i) => `<tr class="dpi-click" data-act="dpi-app" data-id="${esc(a.id)}">
      <td class="num dpi-rank" data-label="${esc(L('序号', 'No.'))}">${start + i + 1}</td>
      <td data-label="${esc(L('应用', 'App'))}"><div class="dpi-cell dpi-app-cell">${appAvatarEdit(a)}<div class="dpi-app-txt"><b>${esc(a.name || a.id)}</b><small>${esc(a.name_en || a.id)}</small></div></div></td>
      <td data-label="${esc(L('分类', 'Category'))}"><span class="chip"${a.source ? ` title="${esc(L('来源：', 'Source: ') + a.source)}"` : ''}>${esc(L(a.category_name || a.category, a.category_name_en || a.category))}</span></td>
      <td class="num" data-label="${esc(L('终端', 'Hosts'))}">${esc(fmtN(a.hosts))}</td>
      <td class="num strong" data-label="${esc(L('流量', 'Traffic'))}">${esc(fmtB(a.total))}</td>
      <td class="dpi-barcell" data-label="${esc(L('占比', 'Share'))}"><span class="dpi-bar"><i style="width:${Math.max(1, Math.round((num(a.total) / top) * 100))}%"></i></span></td>
      <td class="num muted" data-label="${esc(L('上行', 'Up'))}">↑ ${esc(fmtB(a.up))}</td>
      <td class="num muted" data-label="${esc(L('下行', 'Down'))}">↓ ${esc(fmtB(a.down))}</td>
    </tr>`).join('');
    const empty = `<tr><td colspan="8" class="dpi-empty-td">${esc(L('暂无数据 — 等待 RouterOS 流量上报（通常 1~2 分钟）', 'No data yet — waiting for RouterOS flows (usually 1-2 min)'))}</td></tr>`;
    const colgroup = '<colgroup><col style="width:38px"><col><col style="width:110px"><col style="width:70px"><col style="width:88px"><col style="width:120px"><col style="width:86px"><col style="width:86px"></colgroup>';
    return `<div class="table-scroll"><table class="dt">${colgroup}<thead><tr>
        <th class="num">#</th><th>${esc(L('应用', 'App'))}</th><th>${esc(L('分类', 'Category'))}</th>
        <th class="num">${esc(L('终端', 'Hosts'))}</th><th class="num">${esc(L('流量', 'Traffic'))}</th>
        <th>${esc(L('占比', 'Share'))}</th><th class="num">${esc(L('上行', 'Up'))}</th><th class="num">${esc(L('下行', 'Down'))}</th>
      </tr></thead><tbody>${body || empty}</tbody></table></div>
      <div class="table-foot"><span>${footRange(start, shown.length, rows.length, L('个应用', 'apps'))}</span>
      ${pagerHtml(cur, pages, 'dpi-apps-page')}</div>`;
  }

  function appsToolbar(A) {
    const cats = A ? A.categories : [];
    const chips = `<button class="chip ${R.acat === 'all' ? 'on' : ''}" type="button" data-act="dpi-acat" data-cat="all">${esc(L('全部', 'All'))} <b>${A ? A.apps.length : 0}</b></button>` +
      cats.map((c) => `<button class="chip ${R.acat === c.id ? 'on' : ''}" type="button" data-act="dpi-acat" data-cat="${esc(c.id)}">${esc(L(c.name || c.id, c.name_en || c.id))} <b>${c.apps}</b></button>`).join('');
    return `<div class="toolbar">
      <label class="field">${ic('search')}<input id="dpiAppSearch" placeholder="${esc(L('搜索应用名称…', 'Search apps…'))}" aria-label="${esc(L('搜索', 'Search'))}"></label>
      <div class="chips">${chips}</div></div>`;
  }

  function appsCard() {
    const A = R.apps;
    return `<section class="card span8">
      <div class="card-head"><div><h2 class="card-title">${esc(L('应用排行', 'App ranking'))}</h2>
        <div class="card-sub">${esc(L('按流量排序 · 点击查看详情 · 点击图标可上传图片', 'Sorted by traffic · click for details · click icon to upload'))}</div></div></div>
      ${appsToolbar(A)}
      <div id="dpiAppsTable">${A ? appsTableHtml() : loadingCard()}</div>
    </section>`;
  }

  function appsHtml() {
    const A = R.apps;
    const err = R.err.dpiApps;
    return `${pageHead('流量识别', 'Traffic identification',
      [L('全网 · 全部设备', 'Network-wide'), rangeLabel(), A ? A.apps.length + L(' 个应用', ' apps') : ''],
      `${rangeChips()}${liveAction('dpiApps')}`)}
      ${err && !A ? errCard(err, 'dpi-refresh') : ''}
      <div class="grid align-start">
        <section class="kpis">${appsKpis(A)}</section>
        ${appsCard()}
        ${A ? `<div class="span4 rail">${appsCatsCard(A)}</div>` : ''}
      </div>`;
  }

  async function openAppDetail(id) {
    const title = L('应用详情', 'App detail');
    UI.openModal({ title: title, body: `<div class="dpi-modal-load">${esc(L('正在加载…', 'Loading…'))}</div>`, foot: `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>` });
    try {
      const d = await dpiGet('/stats/apps/' + encodeURIComponent(id) + '/detail?range=' + encodeURIComponent(R.range));
      const t3 = d.totals || {};
      const kv3 = ['today', 'week', 'month'].map((r) => {
        const v = t3[r] || { up: 0, down: 0, total: 0 };
        return `<div class="kv"><span>${esc(r === 'today' ? L('今天', 'Today') : r === 'week' ? L('本周', 'This week') : L('本月', 'This month'))}</span><b class="mono">${esc(fmtB(v.total))}</b></div>`;
      }).join('');
      const rt = d.range_total || { up: 0, down: 0, total: 0, flows: 0 };
      const hosts = (d.hosts || []).slice(0, 12).map((h) => `<div class="dpi-app-mini" title="${esc(h.name || h.ip || h.key)}">
          <span class="dpi-app-mini-name">${esc(h.name || h.ip || h.key)}${h.ip && h.ip !== h.name ? ` <em>${esc(h.ip)}</em>` : ''}</span>
          <b class="dpi-app-mini-bytes">${esc(fmtB(h.total))}</b></div>`).join('');
      const body = `<div class="dpi-detail-head">
          <div class="dpi-cell dpi-app-cell">${appAvatar(d.id, d.name)}<div class="dpi-app-txt"><b>${esc(d.name || d.id)}</b><small>${esc((d.name_en || '') + (d.id ? ' · ' + d.id : ''))}</small></div></div>
          <span class="chip">${esc(L(d.category_name || '', d.category_name_en || ''))}</span>
          <span class="chip">${esc(L(d.group_name || '', d.group_name_en || ''))}</span>
        </div>
        <div class="dpi-kv-cols">
          <div><div class="dpi-kv-title">${esc(L('区间合计', 'Range total'))}</div>
            <div class="kv"><span>${esc(rangeLabel())}</span><b class="mono">${esc(fmtB(rt.total))}</b></div>
            <div class="kv"><span>${esc(L('上行 / 下行', 'Up / Down'))}</span><b class="mono">↑ ${esc(fmtB(rt.up))} ↓ ${esc(fmtB(rt.down))}</b></div>
            <div class="kv"><span>${esc(L('会话数', 'Flows'))}</span><b class="mono">${esc(fmtN(rt.flows))}</b></div></div>
          <div><div class="dpi-kv-title">${esc(L('历史合计', 'Totals'))}</div>${kv3}</div>
        </div>
        <div class="dpi-trend">${spark(d.trend || [], 'big')}</div>
        <div class="dpi-kv-title">${esc(L('主要终端', 'Top hosts'))}${d.hosts && d.hosts.length ? ` <em class="dpi-dev-count">${d.hosts.length}</em>` : ''}</div><div class="dpi-app-mini-grid">
        ${hosts || `<div class="muted" style="padding:6px 0">${esc(L('暂无终端数据', 'No host data'))}</div>`}</div>`;
      const foot = (canWrite() ? `<button class="btn" type="button" id="dpiAppRename">${ic('gear')}${esc(L('改名', 'Rename'))}</button>` : '')
        + `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>`;
      UI.openModal({ title: title, body: body, foot: foot, onMount: (m) => {
        const btn = m.querySelector('#dpiAppRename');
        if (!btn) return;
        btn.onclick = () => {
          const name = String(d.name || d.id || '');
          const rb = `<div class="dpi-form">
            <p class="muted dpi-hint">${esc(L('修改后所有页面都会显示新名称（支持中文），不影响识别规则。', 'The new name shows everywhere (Chinese supported) without changing match rules.'))}</p>
            <label class="field"><span>${esc(L('应用名称', 'App name'))}</span><input id="dpiAppNewName" class="dpi-input" value="${esc(name)}"></label>
          </div>`;
          UI.openModal({ title: L('修改应用名称', 'Rename app'), body: rb,
            foot: `<button class="btn" data-close>${esc(L('取消', 'Cancel'))}</button>
             <button class="btn primary" id="dpiAppRenameSave">${esc(L('保存', 'Save'))}</button>`, onMount: (m2) => {
              m2.querySelector('#dpiAppRenameSave').onclick = async () => {
                const nn = m2.querySelector('#dpiAppNewName').value.trim();
                if (!nn) { say(L('名称不能为空', 'Name required'), 'warn'); return; }
                try {
                  await dpiSend('/admin/app/rename', 'PUT', { id: d.id, name: nn });
                  UI.closeModal(); say(L('应用名称已更新', 'App name updated'), 'ok');
                  R.meta = null; R.apps = null;
                  await Promise.all([loadApps(), loadLibrary()]);
                } catch (e) { say(errText(e), 'warn'); }
              };
            } });
        };
      } });
    } catch (e) {
      UI.openModal({ title: title, body: `<div class="dpi-modal-load err">${esc(errText(e))}</div>`, foot: `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>` });
    }
  }

  /* ============================================================
     页面 2 · 家庭成员 / 员工管理
     ============================================================ */
  async function loadPeople() {
    if (R.inflight.dpiPeople) return;
    R.inflight.dpiPeople = true;
    R.loading.dpiPeople = true;
    if (mayRepaint() && !R.people) repaint();
    try {
      const jobs = [dpiGet('/people?range=' + encodeURIComponent(R.range))];
      jobs.push(ensureSettings());
      const res = await Promise.all(jobs);
      R.people = res[0];
      if (res.length > 1 && res[1]) R.settings = res[1];
      R.err.dpiPeople = '';
      R.loadedAt.dpiPeople = Date.now();
    } catch (e) { R.err.dpiPeople = errText(e); }
    R.inflight.dpiPeople = false;
    R.loading.dpiPeople = false;
    maybeRepaint();
  }
  function peopleKpis(P) {
    const nDept = P ? P.departments.length : 0;
    const nPeople = P ? P.people.length : 0;
    const nOnline = P ? P.people.filter((p) => p.online).length : 0;
    const nUn = P ? P.unassigned.length : 0;
    return [
      kpi('users', 'green', deptWord() + L('数量', ' count'), esc(fmtN(nDept)), esc(L('按场景统计', 'By scenario')), ''),
      kpi('layers', 'blue', memberWord() + L('总数', ' total'), esc(fmtN(nPeople)), esc(rangeLabel()), ''),
      kpi('pulse', 'teal', L('在线', 'Online'), esc(fmtN(nOnline)),
        `<span class="dot ${nOnline ? 'is-green' : 'is-muted'}"></span>${esc(nOnline + ' / ' + nPeople)}`, '', '',
        nOnline ? onlineAvatarStack(P.people.filter((p) => p.online)) : `<span class="status"><span class="dot is-muted"></span>${esc(L('离线', 'Offline'))}</span>`),
      kpi('device', 'amber', L('未分配设备', 'Unassigned'), esc(fmtN(nUn)), esc(L('在下方卡片中绑定', 'Bind from the card below')), ''),
    ].join('');
  }
  function isHome() { return !(R.people && R.people.scenario === 'enterprise'); }
  function memberWord() { return isHome() ? L('成员', 'member') : L('员工', 'employee'); }
  function deptWord() { return isHome() ? L('分组', 'group') : L('部门', 'department'); }
  /* 分页用词：家庭场景「成员 / 成员组」，企业场景「员工 / 部门」 */
  function groupWord() { return isHome() ? L('成员组', 'Member group') : deptWord(); }

  // 行为标签 ID → 中文名 + 说明（对应 insight.go 的 tagRules）。
  function tagMeta() { return {
    job:            [L('求职', 'Job search'), L('工作时段访问招聘网站的天数', 'Days visiting job sites during work hours')],
    stock_work:     [L('上班炒股', 'Trading at work'), L('工作时段炒股时长', 'Time on stock sites during work hours')],
    game_work:      [L('上班游戏', 'Games at work'), L('工作时段玩游戏时长', 'Time on games during work hours')],
    video_work:     [L('上班刷视频', 'Videos at work'), L('工作时段看视频时长', 'Time on videos during work hours')],
    shop_work:      [L('上班购物', 'Shopping at work'), L('工作时段购物时长', 'Time shopping during work hours')],
    late_night:     [L('深夜上网', 'Late-night use'), L('深夜时段上网超过 15 分钟的天数', 'Days online over 15 min late at night')],
    adult:          [L('成人内容', 'Adult content'), L('访问成人内容的天数', 'Days visiting adult content')],
    screen_over:    [L('屏幕超时', 'Screen overuse'), L('屏幕使用时间超过每日上限的天数', 'Days screen time exceeded the daily limit')],
    game_over:      [L('游戏超时', 'Game overuse'), L('游戏时长超过每日上限的天数', 'Days game time exceeded the daily limit')],
    short_video_over: [L('短视频超时', 'Short-video overuse'), L('短视频时长超过每日上限的天数', 'Days short-video time exceeded the daily limit')],
    study_leisure:  [L('学习时娱乐', 'Leisure during study'), L('学习时段内娱乐应用的时长（仅用途设为「学习」的成员组）', 'Time on leisure apps during study windows (groups marked as study only)')],
  }; }
  function tagLabel(t) {
    const meta = tagMeta()[t.id] || [t.id, ''];
    const val = esc(String(t.value)) + esc(t.unit === 'days' ? L(' 天', ' d') : t.unit === 'seconds' ? L(' 秒', ' s') : '');
    const tip = meta[1] ? (meta[1] + L(' · 当前 ', ' · now ') + val) : val;
    return `<span class="dpi-tag ${t.level === 'high' ? 'high' : ''}" title="${esc(tip)}">${esc(meta[0])} <b>${val}</b></span>`;
  }
  function tagsHtml(tags, limit) {
    const arr = (tags || []);
    const shown = limit ? arr.slice(0, limit) : arr;
    let h = shown.map(tagLabel).join('');
    if (limit && arr.length > limit) h += `<span class="dpi-tag more">+${arr.length - limit}</span>`;
    return h || `<span class="muted">—</span>`;
  }

  /* 成员 / 员工头像：文件名=成员名，按场景隔离目录；onerror 回退到首字母 */
  let familyAvatarVer = 0;
  function avatarScene() { return isHome() ? 'home' : 'enterprise'; }
  function familyAvatarUrl(name) {
    return '/api/family/avatar?name=' + encodeURIComponent(String(name || '')) + '&scene=' + avatarScene() + '&t=' + familyAvatarVer;
  }
  function personAvatar(p, editable) {
    const nm = String(p.name || '');
    const initial = esc(nm.trim().charAt(0).toUpperCase() || '?');
    const img = `<span class="dpi-avatar fam-ava" data-ava-name="${esc(nm)}"><img src="${esc(familyAvatarUrl(nm))}" alt="" onerror="this.style.display='none';var n=this.nextElementSibling;if(n)n.style.display=''"><b style="display:none">${initial}</b></span>`;
    if (!editable || !canWrite()) return img;
    return `<span class="dpi-ava-wrap" data-act="dpi-person-avatar" data-id="${esc(p.id)}" role="button" tabindex="0" title="${esc(L('点击上传 / 更换头像', 'Click to upload / change avatar'))}">${img}<span class="dpi-ava-edit" aria-hidden="true">${ic('plus')}</span></span>`;
  }
  function pickPersonAvatar(id, name) {
    if (!canWrite()) return;
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/png,image/jpeg,image/webp,image/gif';
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.onchange = async () => {
      const f = inp.files && inp.files[0];
      inp.remove();
      if (!f) return;
      try {
        const prepared = await shrinkIcon(f);
        if (prepared.size > 2 * 1024 * 1024) { say(L('图片需小于 2MB', 'Image must be under 2MB'), 'warn'); return; }
        const dataUrl = await fileToDataUrl(prepared);
        const d = await api('/api/family/avatar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, data: dataUrl, scene: avatarScene() }) });
        if (d && d.error) throw new Error(d.error);
        familyAvatarVer++;
        repaint();
        say(L('头像已更新', 'Avatar updated'));
        return d;
      } catch (e) { say(errText(e), 'warn'); }
    };
    inp.click();
  }
  async function clearPersonAvatar(name) {
    if (!canWrite()) return;
    try {
      await api('/api/family/avatar?name=' + encodeURIComponent(String(name || '')) + '&scene=' + avatarScene(), { method: 'DELETE' });
      familyAvatarVer++;
      repaint();
      say(L('已删除头像', 'Avatar removed'));
    } catch (e) { say(errText(e), 'warn'); }
  }

  function personRow(p) {
    const devN = (p.devices || []).length;
    const online = `<span class="status"><span class="dot ${p.online ? 'is-green' : 'is-muted'}"></span>${esc(p.online ? L('在线', 'Online') : L('离线', 'Offline'))}</span>`;
    const devHint = devN ? esc(devN + L(' 台设备', ' devices')) : esc(L('未绑定', 'Unbound'));
    return `<tr class="dpi-click" data-act="dpi-person" data-id="${esc(p.id)}">
      <td><div class="if-name">${personAvatar(p, true)}<div><b>${esc(p.name)}</b><small>${p.note ? esc(p.note) + ' · ' : ''}${devHint}</small></div></div></td>
      <td>${esc(p.dept || '—')}</td>
      <td>${online}</td>
      <td><div class="chips">${tagsHtml(p.tags, 2)}</div></td>
      <td class="r num">${esc(fmtB(p.total))}</td>
      <td class="r num">↑ ${esc(fmtB(p.up))}<br>↓ ${esc(fmtB(p.down))}</td>
    </tr>`;
  }

  function peoplePanel(P) {
    if (!P) return `<section class="card">${loadingCard()}</section>`;
    const depts = P.departments || [];
    const list = P.people || [];
    const { pages, cur, start, items: shown } = pageSlice(list, R.ppage);
    const head = `<colgroup><col style="width:26%"><col style="width:14%"><col style="width:11%"><col style="width:25%"><col style="width:11%"><col style="width:13%"></colgroup>
      <thead><tr><th>${esc(memberWord())}</th><th>${esc(groupWord())}</th><th>${esc(L('状态', 'Status'))}</th><th>${esc(L('行为标签', 'Tags'))}</th><th class="r">${esc(L('总流量', 'Total'))}</th><th class="r">${esc(L('上行 / 下行', 'Up / Down'))}</th></tr></thead>`;
    const grid = list.length
      ? `<div class="table-scroll"><table class="dt dpi-people-table">${head}<tbody>${shown.map(personRow).join('')}</tbody></table></div>
        <div class="table-foot"><span>${footRange(start, shown.length, list.length, L('位成员', 'members'))}</span>${pagerHtml(cur, pages, 'dpi-people-page')}</div>`
      : `<div class="dpi-empty">${ic('users')}<b>${esc(L('还没有成员', 'No members yet'))}</b><p>${esc(L('点击上方“新增成员”并为其绑定设备', 'Add a member above and bind devices'))}</p></div>`;
    const tab = R.ptab === 'group' ? 'group' : 'member';
    const personActs = canWrite()
      ? `<button class="btn primary" type="button" data-act="dpi-person-add">${ic('plus')}${esc(L('新增', 'Add') + memberWord())}</button>`
      : '';
    const memberPane = `<div class="tab-panel${tab === 'member' ? ' on' : ''}" data-ppanel="member">
      <div class="toolbar"><span class="spacer"></span>${personActs}</div>
      ${grid}
    </div>`;
    const groupPane = `<div class="tab-panel${tab === 'group' ? ' on' : ''}" data-ppanel="group">${deptManageInline(P)}</div>`;
    const sceneTabs = `<div class="dpi-scene-tabs" role="tablist">
      <button class="dpi-scene-tab${isHome() ? ' on' : ''}" type="button" role="tab" aria-selected="${isHome()}" data-act="dpi-scenario" data-scenario="home" ${canWrite() ? '' : 'disabled'}>${esc(L('家庭场景', 'Home'))}</button>
      <button class="dpi-scene-tab${isHome() ? '' : ' on'}" type="button" role="tab" aria-selected="${!isHome()}" data-act="dpi-scenario" data-scenario="enterprise" ${canWrite() ? '' : 'disabled'}>${esc(L('企业场景', 'Enterprise'))}</button>
    </div>`;
    return `<section class="card">
      <div class="card-head"><div><h2 class="card-title">${esc(memberWord() + L('', 's'))}</h2>
        <div class="card-sub">${esc(L('按设备归属汇总流量与用网标签', 'Traffic and behavior tags per member'))}</div></div>${sceneTabs}</div>
      <div class="panel-tabs" role="tablist">
        <button class="panel-tab${tab === 'member' ? ' on' : ''}" type="button" role="tab" aria-selected="${tab === 'member'}" data-act="dpi-ptab" data-tab="member">${esc(memberWord())}<span class="pt-count">${P.people.length}</span></button>
        <button class="panel-tab${tab === 'group' ? ' on' : ''}" type="button" role="tab" aria-selected="${tab === 'group'}" data-act="dpi-ptab" data-tab="group">${esc(groupWord())}<span class="pt-count">${depts.length}</span></button>
      </div>
      ${memberPane}
      ${groupPane}
    </section>`;
  }

  /* 分组管理：实体卡片网格，与 SSID 卡片同一套视觉规格；新增与改名走弹窗，风格与「新增成员」一致 */
  function deptManageInline(P) {
    const depts = P.departments || [];
    const people = P.people || [];
    const cards = depts.map((d) => {
      const mem = people.filter((p) => String(p.dept_id) === String(d.id));
      const online = mem.filter((p) => p.online).length;
      const devN = mem.reduce((s, p) => s + (p.devices || []).length, 0);
      const avatars = mem.slice(0, 4).map((p) => '<i class="mini-av">' + esc(String(p.name || '?').trim().charAt(0).toUpperCase()) + '</i>').join('');
      return `<div class="ssid-card dpi-click${canWrite() ? '' : ' is-ro'}" data-act="dpi-dept-edit" data-id="${d.id}" title="${esc(L('点击编辑', 'Click to edit'))}">
        <div class="ssid-head"><span class="ssid-ico">${ic('users')}</span>
          <div class="ssid-name"><b title="${esc(d.name)}">${esc(d.name)}</b><small>${esc(groupWord())}${d.kind === 'study' ? ' · ' + esc(L('学习用途', 'Study')) : ''}</small></div>
          <span class="badge ${online ? 'allow' : 'neutral'}">${online} ${esc(L('在线', 'online'))}</span></div>
        <div class="ssid-stats">
          <div><small>${esc(memberWord())}</small><b>${mem.length}</b></div>
          <div><small>${esc(L('在线', 'Online'))}</small><b>${online}</b></div>
          <div><small>${esc(L('设备', 'Devices'))}</small><b>${devN}</b></div>
        </div>
        <div class="ssid-foot"><span class="clients">${avatars || esc(L('暂无成员', 'No members'))}</span>
          <span>${esc(online + ' / ' + mem.length + ' ' + L('在线', 'online'))}</span></div></div>`;
    }).join('');
    const addBtn = canWrite() ? `<button class="btn primary" type="button" data-act="dpi-dept-add">${ic('plus')}${esc(L('新增', 'Add') + groupWord())}</button>` : '';
    const empty = `<div class="pg-empty" style="padding:24px">${ic('users')}<div>${esc(L('暂无', 'No ') + groupWord())}</div></div>`;
    const foot = isHome()
      ? L('点击分组可编辑名称、设置「学习」用途或删除；删除前需先把其中的成员移到别的分组', 'Click a group to rename, mark as "Study" or delete; move members out before deleting')
      : L('点击部门可编辑名称或删除；删除前需先把其中的员工移到别的部门', 'Click a department to rename or delete; move employees out before deleting');
    return `<div class="toolbar"><span class="spacer"></span>${addBtn}</div>
      <div class="ssid-grid">${cards || empty}</div>
      <div class="table-foot"><span>${esc(foot)}</span></div>`;
  }

  /* 新增 / 重命名分组：与「新增成员」同款弹窗输入 */
  function openDeptEdit(id) {
    const P = R.people;
    const d = id ? (P && P.departments || []).find((x) => String(x.id) === String(id)) : null;
    const isNew = !d;
    const title = (isNew ? L('新增', 'Add ') : L('编辑', 'Edit ')) + groupWord();
    const kindSel = isHome() ? `<label class="dpi-fld"><span>${esc(L('分组用途', 'Group purpose'))}</span>
      <select id="dpDeptKind" ${canWrite() ? '' : 'disabled'}>
        <option value="general"${d && d.kind === 'study' ? '' : ' selected'}>${esc(L('普通成员组', 'General group'))}</option>
        <option value="study"${d && d.kind === 'study' ? ' selected' : ''}>${esc(L('学习 · 按独立学习时段判定「学习时娱乐」', 'Study · separate study windows for "Leisure during study"'))}</option>
      </select></label>` : '';
    const body = `<div class="dpi-form">
      <label class="dpi-fld"><span>${esc(groupWord() + L('名称', ' name'))}</span>
        <input id="dpDeptName" value="${esc(d ? d.name : '')}" maxlength="64" placeholder="${esc(L('请输入名称', 'Enter a name'))}"></label>
      ${kindSel}
    </div>`;
    const delBtn = !isNew && canWrite()
      ? `<button class="btn danger" type="button" id="dpDeptDel">${ic('trash')}${esc(L('删除', 'Delete'))}</button>` : '';
    UI.openModal({ title: title, body: body, foot: `${delBtn}<button class="btn primary" id="dpDeptSave">${esc(L('保存', 'Save'))}</button>`, onMount: (m) => {
        const input = m.querySelector('#dpDeptName');
        if (input) { input.focus(); input.select(); }
        m.querySelector('#dpDeptSave').onclick = async () => {
          const name = input ? input.value.trim() : '';
          if (!name) { say(L('请输入名称', 'Enter a name'), 'warn'); return; }
          const kindEl = m.querySelector('#dpDeptKind');
          const kind = kindEl ? kindEl.value : 'general';
          try {
            if (isNew) await dpiSend('/departments', 'POST', { name, kind });
            else await dpiSend('/departments/' + id, 'PUT', { name, kind });
            UI.closeModal(); await loadPeople(); repaint();
            say(isNew ? L('已添加', 'Added') : L('已更新', 'Updated'));
          } catch (err) { say(errText(err), 'warn'); }
        };
        const del = m.querySelector('#dpDeptDel');
        if (del) del.onclick = async () => {
          try {
            await dpiSend('/departments/' + id, 'DELETE');
            UI.closeModal(); await loadPeople(); repaint();
            say(L('已删除', 'Deleted'));
          } catch (err) { say(errText(err), 'warn'); }
        };
      } });
  }

  function unassignedCard(P) {
    if (!P) return '';
    const SRC = {
      dpi:  { label: L('流量', 'Traffic'),  tip: L('仅 DPI 见过的流量主机，可能已离开网络', 'Seen only by DPI traffic; may have left the network') },
      dhcp: { label: L('租约', 'Lease'),    tip: L('仅来自 RouterOS DHCP/邻居同步，暂无 DPI 流量', 'Only from RouterOS DHCP/neighbor sync; no DPI traffic yet') },
      both: { label: L('流量+租约', 'Both'), tip: L('既有 DPI 流量，也有 DHCP 租约', 'Has both DPI traffic and a DHCP lease') },
    };
    const rows = P.unassigned.slice(0, 12).map((h) => {
      const src = SRC[h.src] ? h.src : 'dpi';
      const ts = Number(h.last_seen) || 0;
      const rt = relTime(ts * 1000); // 后端时间戳为秒，relTime 收毫秒
      const when = rt === '—' ? '—' : (src === 'dhcp' ? L('同步于 ', 'synced ') : L('活跃 ', 'active ')) + rt;
      const whenTip = (src === 'dhcp' ? L('租约最后同步：', 'Lease last synced: ') : L('最后活跃：', 'Last active: ')) + fmtDate(ts);
      return `<div class="dpi-un-row">
        <div class="dpi-cell"><b>${esc(h.name || h.ip || h.key)}</b><small>${esc(h.ip || '')}${h.ipv6 ? `<br><span class="dpi-un-v6">${esc(String(h.ipv6).split(/\s+/)[0])}</span>` : ''}${h.mac ? ' · ' + esc(String(h.mac).slice(0, 17)) : ''}</small>
          <small class="dpi-un-meta"><span class="dpi-un-src${src === 'dpi' ? ' only-traffic' : ''}" title="${esc(SRC[src].tip)}">${esc(SRC[src].label)}</span><span class="dpi-un-last" title="${esc(whenTip)}">${esc(when)}</span></small></div>
        ${canWrite() ? `<button class="btn tiny" type="button" data-act="dpi-bind" data-host="${esc(h.key)}" data-name="${esc(h.name || h.ip || h.key)}">${esc(L('绑定', 'Bind'))}</button>` : ''}
      </div>`;
    }).join('');
    return `<section class="card"><div class="card-head"><div><h2 class="card-title">${esc(L('未分配设备', 'Unassigned devices'))}</h2>
      <div class="card-sub">${esc(P.unassigned.length + L(' 台设备尚未绑定成员', ' devices not bound yet'))}</div></div></div>
      <div class="rail-body">${rows || `<div class="muted" style="padding:8px 0">${esc(L('全部设备已绑定', 'All devices bound'))}</div>`}
      ${P.unassigned.length > 12 ? `<div class="muted dpi-more">… ${esc(L('还有', 'and'))} ${P.unassigned.length - 12} ${esc(L('台', 'more'))}</div>` : ''}</div></section>`;
  }

  /* 上网行为设置草稿：从后端配置深拷贝，弹窗编辑只改草稿，点确定后即时写回后端。
     这样点击时段行 / 深夜行 / 上限 / 阈值行即可编辑，又不与「保存」语义冲突。 */
  function setDraftOf(cfg) {
    if (!R.setDraft || R.setDraft._scn !== cfg.scenario) {
      const byDay = cfg.work_by_day || {};
      const work = {};
      Object.keys(byDay).forEach((k) => { work[k] = (byDay[k] || []).map((r) => [r[0], r[1]]); });
      const studyByDay = cfg.study_by_day || {};
      const study = {};
      Object.keys(studyByDay).forEach((k) => { study[k] = (studyByDay[k] || []).map((r) => [r[0], r[1]]); });
      const thresholds = {};
      Object.keys(cfg.thresholds || {}).forEach((k) => {
        const p = cfg.thresholds[k] || [0, 0];
        thresholds[k] = [num(p[0]), num(p[1])];
      });
      R.setDraft = {
        _scn: cfg.scenario,
        night: [cfg.night && cfg.night[0] || '', cfg.night && cfg.night[1] || ''],
        work: work,
        study: study,
        limits: Object.assign({}, cfg.limits || {}),
        thresholds: thresholds,
      };
    }
    return R.setDraft;
  }
  function limitMeta() { return {
    screen: [L('屏幕时间', 'Screen time'), L('娱乐类应用当天累计时长', 'Daily total of leisure apps')],
    game: [L('游戏', 'Gaming'), L('游戏类应用当天累计时长', 'Daily total of game apps')],
    short_video: [L('短视频', 'Short videos'), L('短视频应用当天累计时长', 'Daily total of short-video apps')],
  }; }
  const WD_LABELS = [['1', '周一', 'Mon'], ['2', '周二', 'Tue'], ['3', '周三', 'Wed'], ['4', '周四', 'Thu'], ['5', '周五', 'Fri'], ['6', '周六', 'Sat'], ['7', '周日', 'Sun']];
  function winChips(segs) {
    if (!segs || !segs.length) return `<span class="muted">${esc(L('未设置', 'Not set'))}</span>`;
    return `<span class="chips">${segs.map((r) => `<span class="chip">${esc(r[0])}–${esc(r[1])}</span>`).join('')}</span>`;
  }
  /* 上网行为设置：与「通知」卡片完全同构 —— panel-tabs 切页 + tab-panel + toolbar + table.dt + table-foot */
  function insightSettingsCard() {
    const S = R.settings;
    const cfg = (S && S.insight) || null;
    const ro = canWrite() ? '' : 'disabled';
    const tab = ['time', 'limit', 'tag'].indexOf(R.setTab) >= 0 ? R.setTab : 'time';
    const head = `<section class="card pg-set-card"><div class="card-head"><div><h2 class="card-title">${esc(L('上网行为设置', 'Internet activity settings'))}</h2>
      <div class="card-sub">${esc(L('调整时段、每日上限与行为标签的触发阈值', 'Adjust time windows, daily limits and behavior-tag thresholds'))}</div></div></div>`;
    if (!cfg) {
      if (R.settingsErr) return head + `<div class="dpi-notice" style="margin:12px;color:var(--v2-red)">${esc(R.settingsErr)}
        <button type="button" class="btn tiny" data-act="dpi-refresh">${esc(L('重试', 'Retry'))}</button></div></section>`;
      return head + `<div class="dpi-loading">${esc(L('加载中…', 'Loading…'))}</div></section>`;
    }
    const draft = setDraftOf(cfg);
    const thresholds = cfg.thresholds || {};
    /* 面板 1 · 时段：家庭场景并排「工作时段 / 学习时段」，企业场景只有「工作时段」；
       学习时段仅用途设为「学习」的成员组生效；深夜时段为表内最后一行 */
    const home = isHome();
    const workDays = WD_LABELS.filter(([v]) => (draft.work[v] || []).length).length;
    const studyDays = WD_LABELS.filter(([v]) => (draft.study[v] || []).length).length;
    const cellCls = 'dpi-click dpi-win-cell' + (canWrite() ? '' : ' is-ro');
    const dayRows = WD_LABELS.map(([v, zh, en]) => `<tr class="dpi-win-row">
      <td data-label="${esc(L('星期', 'Day'))}"><b>${esc(L(zh, en))}</b></td>
      <td class="${cellCls}" data-act="dpi-win-edit" data-day="${v}" data-label="${esc(L('工作时段', 'Work windows'))}" title="${esc(L('点击设置该天工作时段', 'Click to set work windows'))}">${winChips(draft.work[v] || [])}</td>
      ${home ? `<td class="${cellCls}" data-act="dpi-study-win-edit" data-day="${v}" data-label="${esc(L('学习时段', 'Study windows'))}" title="${esc(L('点击设置该天学习时段（仅学习组）', 'Click to set study windows (study groups only)'))}">${winChips(draft.study[v] || [])}</td>` : ''}</tr>`).join('');
    const n0 = draft.night[0] || '', n1 = draft.night[1] || '';
    const nightRow = `<tr class="dpi-click dpi-win-row dpi-night-row${canWrite() ? '' : ' is-ro'}" data-act="dpi-night-edit" title="${esc(L('点击设置深夜时段', 'Click to set late-night window'))}">
      <td data-label="${esc(L('星期', 'Day'))}"><b>${esc(L('深夜时段', 'Late night'))}</b><small>${esc(L('跨午夜自动处理，用于深夜上网判定', '(crosses midnight, for late-night detection)'))}</small></td>
      <td${home ? ' colspan="2"' : ''} data-label="${esc(L('时段', 'Windows'))}"><button class="chip dpi-night-chip${n0 && n1 ? ' on' : ''}" type="button" ${ro}>${esc(n0 && n1 ? n0 + '–' + n1 : L('未设置', 'Not set'))}</button></td></tr>`;
    const timeTable = `<div class="table-scroll"><table class="dt dpi-set-table"><colgroup><col style="width:110px"><col>${home ? '<col>' : ''}</colgroup>
      <thead><tr><th>${esc(L('星期', 'Day'))}</th><th>${esc(L('工作时段', 'Work windows'))} <small class="muted">${esc(L('已设 ' + workDays + ' 天', workDays + ' days set'))}</small></th>${home ? `<th>${esc(L('学习时段', 'Study windows'))} <small class="muted">${esc(L('仅学习组 · 已设 ' + studyDays + ' 天', 'Study groups only · ' + studyDays + ' days set'))}</small></th>` : ''}</tr></thead>
      <tbody>${dayRows}${nightRow}</tbody></table></div>`;
    /* 面板 2 · 每日上限：整行可点，弹窗编辑该项；值存秒，界面显示分钟 */
    const limRow = (key) => {
      const meta = limitMeta()[key] || [key, ''];
      return `<tr class="dpi-click dpi-set-row${canWrite() ? '' : ' is-ro'}" data-act="dpi-limit-edit" data-key="${key}" title="${esc(L('点击编辑每日上限', 'Click to edit daily limit'))}">
        <td data-label="${esc(L('项目', 'Item'))}"><div class="if-name"><span class="cell"><b>${esc(meta[0])}</b><small>${esc(meta[1])}</small></span></div></td>
        <td data-label="${esc(L('每日上限', 'Daily limit'))}"><span class="dpi-unit"><b class="dpi-set-val">${Math.round(num(draft.limits[key]) / 60)}</b><em>${esc(L('分钟', 'min'))}</em></span></td></tr>`;
    };
    const limitTable = `<div class="table-scroll"><table class="dt dpi-set-table"><colgroup><col><col style="width:170px"></colgroup>
      <thead><tr><th>${esc(L('项目', 'Item'))}</th><th>${esc(L('每日上限', 'Daily limit'))}</th></tr></thead>
      <tbody>${limRow('screen')}${limRow('game')}${limRow('short_video')}</tbody></table></div>`;
    /* 面板 3 · 行为标签阈值：整行可点，弹窗编辑该标签的中危 / 高危 */
    const thIds = TH_ORDER.filter((id) => Object.prototype.hasOwnProperty.call(thresholds, id) && (home || id !== 'study_leisure'));
    const thRows = thIds.map((id) => {
      const meta = tagMeta()[id] || [id, ''];
      const mins = (TH_UNIT[id] || 'days') === 'minutes';
      const div = mins ? 60 : 1;
      const pair = draft.thresholds[id] || [0, 0];
      return `<tr class="dpi-click dpi-set-row${canWrite() ? '' : ' is-ro'}" data-act="dpi-th-edit" data-id="${id}" title="${esc(L('点击编辑阈值', 'Click to edit thresholds'))}">
        <td data-label="${esc(L('行为标签', 'Behavior tag'))}" title="${esc(meta[1] || '')}"><b>${esc(meta[0])}</b></td>
        <td data-label="${esc(L('中危', 'Mid'))}"><b class="dpi-set-val">${Math.round(num(pair[0]) / div)}</b></td>
        <td data-label="${esc(L('高危', 'High'))}"><b class="dpi-set-val">${Math.round(num(pair[1]) / div)}</b></td>
        <td data-label="${esc(L('单位', 'Unit'))}" class="muted">${esc(mins ? L('分钟', 'min') : L('天', 'days'))}</td></tr>`;
    }).join('');
    const thTable = `<div class="table-scroll"><table class="dt dpi-set-table"><colgroup><col><col style="width:110px"><col style="width:110px"><col style="width:80px"></colgroup>
      <thead><tr><th>${esc(L('行为标签', 'Behavior tag'))}</th><th>${esc(L('中危', 'Mid'))}</th><th>${esc(L('高危', 'High'))}</th><th>${esc(L('单位', 'Unit'))}</th></tr></thead>
      <tbody>${thRows || `<tr><td colspan="4" class="dpi-empty-td">${esc(L('当前场景暂无标签规则', 'No tag rules for this scenario'))}</td></tr>`}</tbody></table></div>`;
    return `${head}
      <div class="panel-tabs" role="tablist">
        <button class="panel-tab${tab === 'time' ? ' on' : ''}" type="button" role="tab" aria-selected="${tab === 'time'}" data-act="dpi-set-tab" data-tab="time">${esc(L('时段', 'Time windows'))}<span class="pt-count">8</span></button>
        <button class="panel-tab${tab === 'limit' ? ' on' : ''}" type="button" role="tab" aria-selected="${tab === 'limit'}" data-act="dpi-set-tab" data-tab="limit">${esc(L('每日上限', 'Daily limits'))}<span class="pt-count">3</span></button>
        <button class="panel-tab${tab === 'tag' ? ' on' : ''}" type="button" role="tab" aria-selected="${tab === 'tag'}" data-act="dpi-set-tab" data-tab="tag">${esc(L('行为标签阈值', 'Thresholds'))}<span class="pt-count">${thIds.length}</span></button>
      </div>
      <div class="tab-panel${tab === 'time' ? ' on' : ''}" data-panel="time">
        ${timeTable}
      </div>
      <div class="tab-panel${tab === 'limit' ? ' on' : ''}" data-panel="limit">
        ${limitTable}
      </div>
      <div class="tab-panel${tab === 'tag' ? ' on' : ''}" data-panel="tag">
        ${thTable}
      </div>
      <div class="table-foot"><span>${esc(L('修改后即时保存，下一次洞察刷新即生效', 'Saved instantly; takes effect on next refresh'))}</span></div>
    </section>`;
  }

  /* 通用「多段时间」编辑弹窗：rows 为 [[start,end],...]，保存时回传规范化后的段列表。 */
  function openWindowsModal(title, sub, rows, onSave) {
    let segs = (rows || []).map((r) => [r[0] || '', r[1] || '']);
    const renderRows = () => segs.map((r, i) => `<div class="dpi-win-edit-row" data-i="${i}">
      <button type="button" class="dpi-time-btn" aria-label="${esc(L('开始', 'Start'))}">${esc(r[0] || '--:--')}</button>
      <em>—</em>
      <button type="button" class="dpi-time-btn" aria-label="${esc(L('结束', 'End'))}">${esc(r[1] || '--:--')}</button>
      <button class="btn icon-only tiny danger" type="button" data-rm="${i}" title="${esc(L('删除该段', 'Remove window'))}">${ic('trash')}</button>
    </div>`).join('');
    const body = `<div class="dpi-win-edit"><p class="muted dpi-win-sub">${esc(sub)}</p>
      <div class="dpi-win-edit-list">${renderRows()}</div>
      <button class="btn tiny" type="button" data-add>${ic('plus')}${esc(L('添加时段', 'Add window'))}</button></div>`;
    UI.openModal({ title: title, body: body, foot: `<button class="btn primary" data-ok>${ic('check')}${esc(L('确定', 'OK'))}</button>`, onMount: (m) => {
      const list = m.querySelector('.dpi-win-edit-list');
      const clearPicker = () => { closeTimeInline(); };
      const syncModel = () => {
        Array.prototype.slice.call(list.querySelectorAll('.dpi-win-edit-row')).forEach((row) => {
          const bs = row.querySelectorAll('.dpi-time-btn');
          segs[Number(row.dataset.i)] = [bs[0] ? bs[0].textContent.trim() : '', bs[1] ? bs[1].textContent.trim() : ''];
        });
      };
      list.addEventListener('click', (e) => {
        const tb = e.target.closest('.dpi-time-btn');
        if (tb) {
          openTimeInline(tb, tb.closest('.dpi-win-edit-row'), (v) => { tb.textContent = v; syncModel(); });
          return;
        }
        const rm = e.target.closest('[data-rm]');
        if (!rm) return;
        clearPicker();
        syncModel();
        segs.splice(Number(rm.dataset.rm), 1);
        PageRuntime.patch(list, renderRows());
      });
      m.querySelector('[data-add]').onclick = () => {
        clearPicker();
        syncModel();
        segs.push(['09:00', '12:00']);
        PageRuntime.patch(list, renderRows());
      };
      m.querySelector('[data-ok]').onclick = () => {
        clearPicker();
        syncModel();
        const clean = segs.filter((r) => r[0] && r[1]).map((r) => [r[0], r[1]]);
        onSave(clean);
        UI.closeModal();
        repaint();  /* 关窗后再重绘，弹窗打开期间 repaint 会被跳过 */
      };
    } });
  }
  /* 时段行内时间选择器：点击时 / 分即时回填上方按钮，点面板外围收起 */
  let dpiTimeOutsideHandler = null;
  function closeTimeInline() {
    const p = document.querySelector('.dpi-tp-inline');
    if (p) p.remove();
    if (dpiTimeOutsideHandler) {
      document.removeEventListener('click', dpiTimeOutsideHandler);
      dpiTimeOutsideHandler = null;
    }
  }
  function openTimeInline(btn, row, onPick) {
    closeTimeInline();
    const cur = (btn.textContent || '').trim().split(':');
    let selH = cur[0] || '00', selM = cur[1] || '00';
    const pad = (n) => String(n).padStart(2, '0');
    const hours = Array.from({ length: 24 }, (_, i) => pad(i));
    const mins = Array.from({ length: 60 }, (_, i) => pad(i));
    const pop = document.createElement('div');
    pop.className = 'dpi-tp-inline';
    const build = () => {
      const cell = (v, g) => `<button type="button" class="dpi-tp-cell${v === (g === 'h' ? selH : selM) ? ' on' : ''}" data-v="${v}" data-g="${g}">${v}</button>`;
      PageRuntime.patch(pop, `<div class="dpi-tp-cols">
          <div><div class="dpi-tp-label">${esc(L('时', 'Hour'))}</div><div class="dpi-tp-grid">${hours.map((v) => cell(v, 'h')).join('')}</div></div>
          <div><div class="dpi-tp-label">${esc(L('分', 'Minute'))}</div><div class="dpi-tp-grid">${mins.map((v) => cell(v, 'm')).join('')}</div></div>
        </div>`);
    };
    pop.addEventListener('click', (e) => {
      const c = e.target.closest('.dpi-tp-cell');
      if (!c) return;
      if (c.dataset.g === 'h') selH = c.dataset.v; else selM = c.dataset.v;
      onPick(selH + ':' + selM);
      build();
    });
    build();
    row.after(pop);
    setTimeout(() => {
      dpiTimeOutsideHandler = (e) => {
        if (e.target.closest && (e.target.closest('.dpi-tp-inline') || e.target.closest('.dpi-time-btn'))) return;
        closeTimeInline();
      };
      document.addEventListener('click', dpiTimeOutsideHandler);
    }, 0);
  }
  /* 通用「数值」编辑弹窗：fields = [{key,label,value,unit,min,max,step}] */
  function openNumberModal(title, sub, fields, onSave) {
    const body = `<div class="dpi-num-edit"><p class="muted dpi-num-sub">${esc(sub)}</p>
      ${fields.map((f) => `<label class="dpi-num-row"><span>${esc(f.label)}</span><span class="dpi-unit">
        <input type="number" data-key="${esc(f.key)}" min="${f.min}" max="${f.max}" step="${f.step}" value="${esc(String(f.value))}">
        <em>${esc(f.unit)}</em></span></label>`).join('')}</div>`;
    UI.openModal({ title: title, body: body, foot: `<button class="btn primary" data-ok>${esc(L('确定', 'OK'))}</button>`, onMount: (m) => {
      m.querySelector('[data-ok]').onclick = () => {
        const out = {};
        m.querySelectorAll('[data-key]').forEach((el) => {
          out[el.dataset.key] = Math.min(num(el.max), Math.max(num(el.min), num(el.value)));
        });
        if (onSave(out) === false) return;  /* 校验未通过：保持弹窗，供用户修正 */
        UI.closeModal();
        repaint();
      };
    } });
  }
  /* 点击每日上限行：编辑该项目上限（草稿存秒，界面显示分钟） */
  function openLimitEdit(key) {
    const cfg = (R.settings && R.settings.insight) || null;
    if (!cfg || !canWrite()) return;
    const draft = setDraftOf(cfg);
    const meta = limitMeta()[key] || [key, ''];
    openNumberModal(L('编辑每日上限', 'Edit daily limit'), meta[1] || '', [
      { key: 'v', label: meta[0], value: Math.round(num(draft.limits[key]) / 60), unit: L('分钟', 'min'), min: 0, max: 1440, step: 5 },
    ], (out) => { draft.limits[key] = out.v * 60; saveInsightSettings(); });
  }
  /* 点击阈值行：编辑该行为标签的中危 / 高危（分钟类草稿存秒） */
  function openThresholdEdit(id) {
    const cfg = (R.settings && R.settings.insight) || null;
    if (!cfg || !canWrite()) return;
    const draft = setDraftOf(cfg);
    const meta = tagMeta()[id] || [id, ''];
    const mins = (TH_UNIT[id] || 'days') === 'minutes';
    const div = mins ? 60 : 1;
    const unit = mins ? L('分钟', 'min') : L('天', 'days');
    const pair = draft.thresholds[id] || [0, 0];
    openNumberModal(L('编辑行为阈值', 'Edit behavior threshold'), meta[1] || '', [
      { key: 'mid', label: L('中危', 'Mid'), value: Math.round(num(pair[0]) / div), unit: unit, min: 0, max: mins ? 10080 : 1000000, step: 1 },
      { key: 'high', label: L('高危', 'High'), value: Math.round(num(pair[1]) / div), unit: unit, min: 0, max: mins ? 10080 : 1000000, step: 1 },
    ], (out) => {
      /* 与后端 CheckInsightConfig 一致：中危不得大于高危，否则拒绝，避免显示与保存不一致 */
      if (out.mid > out.high) {
        say(L('中危不能高于高危', 'Mid threshold cannot exceed high'), 'warn');
        return false;
      }
      draft.thresholds[id] = [out.mid * div, out.high * div];
      saveInsightSettings();
    });
  }
  /* 点击星期行：编辑该天的多段时间 */
  function openDayWindowEdit(day) {
    const cfg = (R.settings && R.settings.insight) || null;
    if (!cfg || !canWrite()) return;
    const draft = setDraftOf(cfg);
    const wd = WD_LABELS.find((x) => x[0] === day) || [day, day, day];
    const label = L(wd[1], wd[2]);
    openWindowsModal(label + L(' · 时段设置', ' · Windows'), L('设置当天可上网时段，可添加多段；留空或删除全部表示该天不启用', 'Set allowed windows for this day; empty means disabled'), draft.work[day] || [], (clean) => {
      draft.work[day] = clean;
      saveInsightSettings();
    });
  }
  /* 点击学习时段星期行：编辑该天学习时段（仅用途设为「学习」的成员组生效） */
  function openStudyDayEdit(day) {
    const cfg = (R.settings && R.settings.insight) || null;
    if (!cfg || !canWrite()) return;
    const draft = setDraftOf(cfg);
    const wd = WD_LABELS.find((x) => x[0] === day) || [day, day, day];
    const label = L(wd[1], wd[2]);
    openWindowsModal(label + L(' · 学习时段', ' · Study windows'), L('设置当天学习时段，可添加多段；留空表示该天无学习时段', 'Set study windows for this day; empty means disabled'), draft.study[day] || [], (clean) => {
      draft.study[day] = clean;
      saveInsightSettings();
    });
  }
  /* 点击深夜时段行：编辑起止两个时间 */
  function openNightEdit() {
    const cfg = (R.settings && R.settings.insight) || null;
    if (!cfg || !canWrite()) return;
    const draft = setDraftOf(cfg);
    openWindowsModal(L('深夜时段', 'Late night'), L('跨午夜自动处理，用于深夜上网行为判定', 'Crosses midnight; used for late-night detection'), [draft.night], (clean) => {
      draft.night = clean.length ? clean[0] : ['', ''];
      saveInsightSettings();
    });
  }

  /* 即时保存：时段、深夜、上限、阈值统一从草稿收集写入后端；弹窗确定后调用，不整页重绘。 */
  async function saveInsightSettings() {
    const cfg = (R.settings && R.settings.insight) || null;
    if (!cfg) { say(L('设置尚未加载完成', 'Settings not loaded yet'), 'warn'); return; }
    const draft = setDraftOf(cfg);
    const night = [draft.night[0] || '', draft.night[1] || ''];
    const work_by_day = {};
    Object.keys(draft.work).forEach((k) => { work_by_day[k] = (draft.work[k] || []).map((r) => [r[0], r[1]]); });
    const study_by_day = {};
    Object.keys(draft.study).forEach((k) => { study_by_day[k] = (draft.study[k] || []).map((r) => [r[0], r[1]]); });
    const limits = Object.assign({}, draft.limits || {});
    const thresholds = {};
    Object.keys(draft.thresholds || {}).forEach((id) => {
      const p = draft.thresholds[id] || [0, 0];
      thresholds[id] = [Math.max(0, num(p[0])), Math.max(0, num(p[1]))];
    });
    const payload = Object.assign({}, cfg, {
      scenario: cfg.scenario, night: night, work_by_day: work_by_day, study_by_day: study_by_day,
      limits: limits, thresholds: thresholds,
    });
    try {
      await dpiSend('/admin/settings', 'PUT', { insight: payload });
      /* 同步本地配置，保持草稿与页面 chip 一致，不清空、不重绘 */
      Object.assign(cfg, payload);
      if (typeof say === 'function') say(L('已保存', 'Saved'));
      return true;
    } catch (e) {
      /* 保存失败回滚：cfg 仅在保存成功后才同步 payload，失败时仍是后端真实值。
         若草稿未被其它操作（如场景切换）重建，则用 cfg 重建草稿并立即重绘，
         让页面回到与后端一致的状态，避免显示未生效的值。 */
      if (R.setDraft === draft && R.settings && R.settings.insight === cfg) {
        R.setDraft = null;
        setDraftOf(cfg);
        repaint();
      }
      say(errText(e), 'warn');
      return false;
    }
  }

  function peopleHtml() {
    const P = R.people;
    const err = R.err.dpiPeople;
    return `${pageHead('上网行为', 'Internet activity',
      [rangeLabel(), P ? P.people.length + L(' 位成员', ' members') : ''],
      `${rangeChips()}${liveAction('dpiPeople')}`)}
      ${err && !P ? errCard(err, 'dpi-refresh') : ''}
      <div class="grid align-start">
        <section class="kpis">${peopleKpis(P)}</section>
        <div class="span8 rail">
          ${peoplePanel(P)}
          ${insightSettingsCard()}
        </div>
        <div class="span4 rail">${unassignedCard(P)}</div>
      </div>`;
  }

  async function openPersonDetail(id) {
    const title = L('成员详情', 'Member detail');
    UI.openModal({ title: title, body: `<div class="dpi-modal-load">${esc(L('正在加载…', 'Loading…'))}</div>`, foot: `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>` });
    try {
      const d = await dpiGet('/people/' + id + '/detail?range=' + encodeURIComponent(R.range));
      const t3 = d.totals || {};
      const rt = d.range_total || { up: 0, down: 0, total: 0 };
      const devRows = (d.devices || []).map((x) => `<span class="dpi-dev-chip${x.online ? ' on' : ''}" title="${esc([x.name, x.ip || x.key, x.mac].filter(Boolean).join(' · '))}">
          <span class="dot ${x.online ? 'is-green' : 'is-muted'}"></span>${esc(x.name || x.ip || x.key)}</span>`).join('');
      const appRows = (d.apps || []).slice(0, 8).map((a) => `<div class="dpi-app-mini" title="${esc(a.name || a.id)}">
          <span class="dpi-app-mini-name">${esc(a.name || a.id)}</span>
          <b class="dpi-app-mini-bytes">${esc(fmtB(a.total))}</b></div>`).join('');
      const tags = tagsHtml(d.usage && d.usage.tags);
      const avatarBlock = canWrite()
        ? `<span class="dpi-ava-wrap dpi-detail-ava" data-act="dpi-person-avatar" data-id="${esc(d.id)}" data-name="${esc(d.name)}" role="button" tabindex="0" title="${esc(L('点击上传 / 更换头像', 'Click to upload / change avatar'))}">
             ${personAvatar({ id: d.id, name: d.name }, false)}<span class="dpi-ava-edit" aria-hidden="true">${ic('plus')}</span></span>`
        : personAvatar({ id: d.id, name: d.name }, false);
      const body = `<div class="dpi-detail-head">${avatarBlock}<div class="dpi-cell"><b>${esc(d.name)}</b><small>${esc(d.dept || '—')}${d.note ? ' · ' + esc(d.note) : ''}</small></div>
          <span class="dot ${d.devices && d.devices.some((x) => x.online) ? 'is-green' : 'is-muted'}"></span></div>
        <div class="dpi-kv-cols">
          <div><div class="dpi-kv-title">${esc(rangeLabel())}</div>
            <div class="kv"><span>${esc(L('总流量', 'Total'))}</span><b class="mono">${esc(fmtB(rt.total))}</b></div>
            <div class="kv"><span>${esc(L('上行 / 下行', 'Up / Down'))}</span><b class="mono">↑ ${esc(fmtB(rt.up))} ↓ ${esc(fmtB(rt.down))}</b></div>
            <div class="kv"><span>${esc(L('在线时长', 'Online'))}</span><b class="mono">${esc(Math.round(num(d.usage && d.usage.online) / 60))} ${esc(L('分钟', 'min'))}</b></div></div>
          <div><div class="dpi-kv-title">${esc(L('历史合计', 'Totals'))}</div>
            ${['today', 'week', 'month'].map((r) => `<div class="kv"><span>${esc(r === 'today' ? L('今天', 'Today') : r === 'week' ? L('本周', 'This week') : L('本月', 'This month'))}</span><b class="mono">${esc(fmtB((t3[r] || {}).total || 0))}</b></div>`).join('')}</div>
        </div>
        ${(d.usage && d.usage.tags || []).length ? `<div class="dpi-kv-title">${esc(L('行为标签', 'Tags'))}</div><div class="chips">${tags}</div>` : ''}
        <div class="dpi-kv-title">${esc(L('设备', 'Devices'))}${d.devices && d.devices.length ? ` <em class="dpi-dev-count">${d.devices.length}</em>` : ''}</div>
        <div class="dpi-dev-chips">${devRows || `<div class="muted">${esc(L('未绑定设备', 'No devices'))}</div>`}</div>
        <div class="dpi-trend">${spark(d.trend || [], 'big')}</div>
        <div class="dpi-kv-title">${esc(L('应用', 'Apps'))}${d.apps && d.apps.length ? ` <em class="dpi-dev-count">${d.apps.length}</em>` : ''}</div><div class="dpi-app-mini-grid">${appRows || `<div class="muted">${esc(L('暂无数据', 'No data'))}</div>`}</div>`;
      const foot = (canWrite() ? `<button class="btn" id="dpiPersonEdit">${ic('sliders')}${esc(L('编辑', 'Edit'))}</button><button class="btn" id="dpiPersonAvaDel">${ic('trash')}${esc(L('删除头像', 'Remove avatar'))}</button>` : '') + `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>`;
      UI.openModal({ title: title, body: body, foot: foot, onMount: (m) => {
        const b = m.querySelector('#dpiPersonEdit');
        if (b) b.onclick = () => openPersonEdit(d);
        const del = m.querySelector('#dpiPersonAvaDel');
        if (del) del.onclick = async () => { await clearPersonAvatar(d.name); UI.closeModal(); };
      } });
    } catch (e) {
      UI.openModal({ title: title, body: `<div class="dpi-modal-load err">${esc(errText(e))}</div>`, foot: `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>` });
    }
  }

  async function openPersonEdit(person) {
    const P = R.people;
    const depts = (P && P.departments) || [];
    if (!depts.length) { say(L('请先创建分组 / 部门', 'Create a group first'), 'warn'); return; }
    let hosts = [];
    try { hosts = await ensureHosts(); } catch (e) { /* hosts 列表失败不阻塞 */ }
    const bound = new Set(person ? (person.devices || []).map((d) => d.key) : []);
    const hName = (h) => h.name || h.ip || h.key;
    /* 候选设备不能只看 DPI 流量主机：没有产生 DPI 流量的 DHCP/ARP 终端同样能绑定。
       成员列表接口已经给出全量未分配设备，这里与当前成员已绑定设备合并；
       同时排除其他成员已绑定的设备，避免同一台设备出现在多个成员的可选列表。 */
    const fpOf = (h) => {
      const norm = (v) => String(v || '').trim().toLowerCase().replace(/^(mac|ip):/, '');
      const out = [];
      const key = norm(h && h.key);
      const ip = norm(h && h.ip);
      const mac = norm(h && h.mac);
      if (key) out.push(key);
      if (ip) out.push('ip:' + ip);
      if (mac) out.push('mac:' + mac);
      return out;
    };
    const addFps = (h, set) => fpOf(h).forEach((f) => set.add(f));
    const ownDevices = (person && person.devices) || [];
    const ownFps = new Set();
    ownDevices.forEach((d) => addFps(d, ownFps));
    const takenFps = new Set();
    ((P && P.people) || []).forEach((p) => {
      if (person && p.id === person.id) return;
      (p.devices || []).forEach((d) => {
        if (fpOf(d).some((f) => ownFps.has(f))) return;
        addFps(d, takenFps);
      });
    });
    const dpiByKey = new Map();
    hosts.forEach((h) => { if (h && h.key) dpiByKey.set(h.key, h); });
    const candidates = [];
    const seenFps = new Set();
    const addCandidate = (raw) => {
      if (!raw || !raw.key) return;
      const h = dpiByKey.get(raw.key) || raw; // DPI 元数据更全时优先
      const fps = fpOf(h);
      if (!fps.length || fps.some((f) => takenFps.has(f))) return;
      if (fps.some((f) => seenFps.has(f))) return;
      fps.forEach((f) => seenFps.add(f));
      candidates.push(h);
    };
    ownDevices.forEach(addCandidate);
    ((P && P.unassigned) || []).forEach(addCandidate);
    hosts.forEach(addCandidate);
    hosts = candidates;
    const hostRows = hosts.map((h) => `<label class="dpi-pick">
        <input type="checkbox" data-host="${esc(h.key)}" ${bound.has(h.key) ? 'checked' : ''}>
        <span class="dpi-pick-ava">${esc(String(hName(h)).trim().charAt(0).toUpperCase())}</span>
        <span class="dpi-pick-id"><b>${esc(hName(h))}</b><small class="mono">${esc([h.ip, h.mac].filter(Boolean).join(' · ') || '—')}</small></span>
        <i class="dpi-pick-tick">${ic('check')}</i>
      </label>`).join('');
    const body = `<div class="dpi-person-form">
      <div class="ui-fields">
        <label class="ui-field"><span>${esc(L('名称', 'Name'))}<em>*</em></span>
          <input id="dpName" maxlength="64" value="${esc(person ? person.name : '')}" placeholder="${esc(memberWord())}" autocomplete="off"></label>
        <label class="ui-field"><span>${esc(deptWord())}</span>
          <select id="dpDept">${depts.map((d) => `<option value="${d.id}" ${person && person.dept_id === d.id ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select></label>
        <label class="ui-field full"><span>${esc(L('备注', 'Note'))}</span>
          <input id="dpNote" maxlength="255" value="${esc(person && person.note || '')}" placeholder="${esc(L('选填，例如：客厅设备 / 家长控制', 'Optional, e.g. living-room devices'))}" autocomplete="off"></label>
      </div>
      <div class="dpi-pick-sec">
        <div class="dpi-pick-head">
          <span class="dpi-pick-title">${esc(L('绑定设备', 'Devices'))}<em class="dpi-pick-count">${bound.size}</em><small>${esc(L('/ ' + hosts.length + ' 台可用', 'of ' + hosts.length + ' available'))}</small></span>
          <label class="dpi-pick-search">${ic('search')}<input id="dpHostSearch" placeholder="${esc(L('搜索主机名 / IP / MAC…', 'Search host / IP / MAC…'))}" autocomplete="off"></label>
        </div>
        <div class="dpi-pick-list" id="dpHostList">${hostRows || `<div class="dpi-pick-empty">${esc(L('暂无已识别的设备', 'No hosts discovered yet'))}</div>`}</div>
      </div>
    </div>`;
    const foot = `<button class="btn" data-close>${esc(L('取消', 'Cancel'))}</button>
      <button class="btn primary" id="dpSave">${esc(L('保存', 'Save'))}</button>`;
    UI.openModal({ title: person ? L('编辑', 'Edit') + memberWord() : L('新增', 'Add') + memberWord(), body: body, foot: foot, onMount: (m) => {
      const list = m.querySelector('#dpHostList');
      const count = m.querySelector('.dpi-pick-count');
      const search = m.querySelector('#dpHostSearch');
      const nameInput = m.querySelector('#dpName');
      const refreshCount = () => {
        if (count) count.textContent = String(list ? list.querySelectorAll('input[data-host]:checked').length : 0);
      };
      if (list) list.addEventListener('change', refreshCount);
      if (search && list) search.addEventListener('input', () => {
        const q = search.value.trim().toLowerCase();
        list.querySelectorAll('.dpi-pick').forEach((row) => {
          row.style.display = !q || row.textContent.toLowerCase().includes(q) ? '' : 'none';
        });
      });
      nameInput.addEventListener('input', () => { const w = nameInput.closest('.ui-field'); if (w) w.classList.remove('is-invalid'); });
      m.querySelector('#dpSave').onclick = async () => {
        const name = nameInput.value.trim();
        const dept = Number(m.querySelector('#dpDept').value);
        const note = m.querySelector('#dpNote').value.trim();
        const picked = Array.from(m.querySelectorAll('#dpHostList input[data-host]:checked')).map((x) => x.dataset.host);
        if (!name) {
          nameInput.closest('.ui-field').classList.add('is-invalid');
          nameInput.focus();
          say(L('请填写名称', 'Name required'), 'warn');
          return;
        }
        const payload = { name, dept_id: dept, note: note || null, hosts: picked };
        try {
          if (person) await dpiSend('/people/' + person.id, 'PUT', payload);
          else await dpiSend('/people', 'POST', payload);
          UI.closeModal(); say(L('已保存', 'Saved'));
          loadPeople();
        } catch (e) { say(errText(e), 'warn'); }
      };
    } });
  }

  function openBind(hostKey, hostName) {
    const P = R.people;
    if (!P || !P.people.length) { say(L('请先新增成员', 'Add a member first'), 'warn'); return; }
    const body = `<div class="dpi-form">
      <div class="kv"><span>${esc(L('设备', 'Device'))}</span><b class="mono">${esc(hostName || hostKey)}</b></div>
      <label class="dpi-fld"><span>${esc(L('绑定到', 'Bind to'))}</span><select id="dpBindTo">
        ${P.people.map((p) => `<option value="${p.id}">${esc(p.name + ' · ' + (p.dept || ''))}</option>`).join('')}
      </select></label></div>`;
    UI.openModal({ title: L('绑定设备', 'Bind device'), body: body, foot: `<button class="btn" data-close>${esc(L('取消', 'Cancel'))}</button><button class="btn primary" id="dpBindSave">${esc(L('绑定', 'Bind'))}</button>`, onMount: (m) => {
        m.querySelector('#dpBindSave').onclick = async () => {
          try {
            await dpiSend('/devices/bind', 'PUT', { host: hostKey, person_id: Number(m.querySelector('#dpBindTo').value) });
            UI.closeModal(); say(L('已绑定', 'Bound')); loadPeople();
          } catch (e) { say(errText(e), 'warn'); }
        };
      } });
  }

  /* ============================================================
     页面 3 · 访问目标排行（流量地图 + 目标排行）
     ============================================================ */
  async function loadDest() {
    if (R.inflight.dpiDestinations) return;
    ensureWorld();
    R.inflight.dpiDestinations = true;
    R.loading.dpiDestinations = true;
    if (mayRepaint() && !R.dest) repaint();
    try {
      const qs = `?range=${encodeURIComponent(R.range)}&kind=${encodeURIComponent(R.dkind)}&merge=${R.dmerge ? 1 : 0}&q=${encodeURIComponent(R.dq)}`;
      R.dest = await dpiGet('/stats/destinations' + qs);
      R.err.dpiDestinations = '';
      R.loadedAt.dpiDestinations = Date.now();
    } catch (e) { R.err.dpiDestinations = errText(e); }
    R.inflight.dpiDestinations = false;
    R.loading.dpiDestinations = false;
    maybeRepaint();
  }

  function destKpis(D) {
    const total = D ? (D.range_total || {}).total || 0 : 0;
    const rows = D ? D.rows : [];
    const nDom = rows.filter((r) => !r.ip).length;
    const nCc = D ? (D.countries || []).filter((c) => c.cc && c.cc !== '-').length : 0;
    return [
      kpi('chart', 'blue', L('总流量', 'Total traffic'), esc(fmtB(total)), esc(rangeLabel()), ''),
      kpi('globe', 'teal', L('访问目标', 'Destinations'), esc(fmtN(rows.length)), esc(L('按流量排序', 'by traffic')), ''),
      kpi('dns', 'violet', L('域名目标', 'Domains'), esc(fmtN(nDom)), esc(L('其余为 IP 直连', 'rest are raw IPs')), ''),
      kpi('nodes', 'green', L('国家 / 地区', 'Countries'), esc(fmtN(nCc)), esc(D && D.home ? L('本地：', 'home: ') + ccLabel(D.home) : ''), ''),
    ].join('');
  }

  function destToolbar() {
    const kchips = [['all', L('全部', 'All')], ['domain', L('域名', 'Domain')], ['ip', L('IP', 'IP')]]
      .map(([v, l]) => `<button class="chip ${R.dkind === v ? 'on' : ''}" type="button" data-act="dpi-dkind" data-kind="${v}">${esc(l)}</button>`).join('');
    const ccChip = R.dcc ? `<button class="chip on" type="button" data-act="dpi-dcc-clear">${esc(countryName(R.dcc))} ×</button>` : '';
    return `<div class="toolbar">
      <label class="field">${ic('search')}<input id="dpiDestSearch" value="${esc(R.dq)}" placeholder="${esc(L('搜索域名或 IP…', 'Search domain or IP…'))}" aria-label="${esc(L('搜索', 'Search'))}"></label>
      <div class="chips">${kchips}${ccChip}</div>
      <label class="dpi-check"><input type="checkbox" id="dpiMerge" ${R.dmerge ? 'checked' : ''}>${esc(L('按主域名合并', 'Merge by root domain'))}</label></div>`;
  }

  function destFilteredRows(D) {
    return R.dcc ? D.rows.filter((r) => String(r.country || '').toUpperCase() === R.dcc) : D.rows;
  }

  function destTableHtml() {
    const D = R.dest;
    if (!D) return loadingCard();
    const all = destFilteredRows(D);
    const { pages, cur, start, items: rows } = pageSlice(all, R.dpage);
    const top = Math.max(1, ...all.map((r) => num(r.bytes)));
    const body = rows.map((r, i) => `<tr class="dpi-click" data-act="dpi-dest-row" data-dest="${esc(r.dest)}" data-merge="${r.ip ? 0 : (R.dmerge ? 1 : 0)}">
      <td class="num dpi-rank" data-label="${esc(L('序号', 'No.'))}">${start + i + 1}</td>
      <td data-label="${esc(L('访问目标', 'Destination'))}"><div class="dpi-cell"><b class="mono dpi-destname" title="${esc(r.dest)}">${esc(r.dest)}</b><small>${r.names > 1 ? esc(r.names + L(' 个子域名', ' subdomains')) : esc(r.ip ? (String(r.dest).indexOf(':') >= 0 ? L('IPv6 直连', 'direct IPv6') : L('IP 直连', 'direct IP')) : '')}</small></div></td>
      <td data-label="${esc(L('应用', 'App'))}">${r.app ? `<span class="chip">${esc(r.app.name || r.app.id)}</span>` : '<span class="muted">—</span>'}</td>
      <td class="num" data-label="${esc(L('终端', 'Hosts'))}">${esc(fmtN(r.hosts))}</td>
      <td class="num strong" data-label="${esc(L('流量', 'Traffic'))}">${esc(fmtB(r.bytes))}</td>
      <td class="dpi-barcell" data-label="${esc(L('占比', 'Share'))}"><span class="dpi-bar"><i style="width:${Math.max(1, Math.round((num(r.bytes) / top) * 100))}%"></i></span></td>
      <td data-label="${esc(L('国家', 'Country'))}">${esc(ccLabel(r.country))}</td>
    </tr>`).join('');
    const empty = `<tr><td colspan="7" class="dpi-empty-td">${esc(L('暂无数据', 'No data'))}</td></tr>`;
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:38px"><col><col style="width:120px"><col style="width:64px"><col style="width:88px"><col style="width:100px"><col style="width:84px"></colgroup>
      <thead><tr><th class="num">#</th><th>${esc(L('访问目标', 'Destination'))}</th><th>${esc(L('应用', 'App'))}</th>
      <th class="num">${esc(L('终端', 'Hosts'))}</th><th class="num">${esc(L('流量', 'Traffic'))}</th><th>${esc(L('占比', 'Share'))}</th><th>${esc(L('国家', 'Country'))}</th></tr></thead>
      <tbody>${body || empty}</tbody></table></div>
      <div class="table-foot"><span>${footRange(start, rows.length, all.length, L('个目标', 'targets'))}${R.dcc ? ' · ' + esc(countryName(R.dcc)) : ''}</span>
      ${pagerHtml(cur, pages, 'dpi-dest-page')}</div>`;
  }

  /* ---------- 流量地图（world.json GeoJSON + 等距圆柱投影） ---------- */
  // 形状特殊的国家手工给中心点（海外领土、跨日期变更线、狭长国家）
  const FIX = { US: [-98, 39], RU: [96, 61], CN: [104, 34.5], FR: [2.4, 46.6], NO: [9.5, 61], CA: [-102, 57], GB: [-1.8, 52.8],
    NL: [5.5, 52.2], DK: [9.4, 56], NZ: [173, -41.5], JP: [138.5, 36.5], ID: [117, -2], MY: [102, 4], CL: [-71, -33], AU: [134, -25],
    IT: [12.5, 42.8], GR: [22, 39.3], PH: [122, 12], SE: [16, 62.5], FI: [26, 63.5], IN: [79, 22], VN: [106, 16], KR: [127.8, 36.3] };

  function ensureWorld() {
    if (R.world !== undefined || R.worldInflight) return;
    R.worldInflight = true; // 独立的在途标志，不改 R.world 三态语义(undefined=加载中/null=失败/对象=成功)
    // world.json 是静态 GeoJSON 且服务端已免登录，走默认缓存避免每次 no-cache 重下 155KB；
    // 加 8s 超时，避免该文件请求挂起时地图永久停在"正在加载…"。
    const ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 8000) : null;
    fetch('/world.json', { cache: 'default', signal: ctrl ? ctrl.signal : undefined })
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((g) => { R.world = g; R.worldRings = null; R.mapStruct = ''; R.mapCache = null; R.worldErr = false; })
      .catch(() => { R.world = null; R.worldErr = true; })
      .then(() => { if (timer) clearTimeout(timer); R.worldInflight = false; maybeRepaint(); });
  }

  function ringCentroid(ring) {
    let a = 0, x = 0, y = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
      a += f;
      x += (ring[j][0] + ring[i][0]) * f;
      y += (ring[j][1] + ring[i][1]) * f;
    }
    return a ? [x / (3 * a), y / (3 * a)] : ring[0];
  }

  function worldRings() {
    if (R.worldRings) return R.worldRings;
    const out = [];
    for (const f of (R.world && R.world.features) || []) {
      const cc = f.properties && f.properties.name;
      const g = f.geometry;
      if (!cc || !g) continue;
      const polys = g.type === 'Polygon' ? [g.coordinates] : (g.coordinates || []);
      let d = '', bestRing = null, bestSize = -1;
      for (const p of polys) {
        const ring = p && p[0];
        if (!ring || ring.length < 3) continue;
        d += 'M' + ring.map((pt) => `${(+pt[0]).toFixed(2)},${(-pt[1]).toFixed(2)}`).join('L') + 'Z';
        let minx = 1e9, maxx = -1e9, miny = 1e9, maxy = -1e9;
        for (const pt of ring) {
          if (pt[0] < minx) minx = pt[0]; if (pt[0] > maxx) maxx = pt[0];
          if (pt[1] < miny) miny = pt[1]; if (pt[1] > maxy) maxy = pt[1];
        }
        const s = (maxx - minx) * (maxy - miny);
        if (s > bestSize) { bestSize = s; bestRing = ring; }
      }
      if (!d || !bestRing) continue;
      out.push({ cc, d, center: FIX[cc] || ringCentroid(bestRing) });
    }
    R.worldRings = out;
    return out;
  }

  function mapSums(D) {
    const sum = {};
    let total = 0;
    for (const c of D.countries || []) {
      const cc = String(c.cc || '').toUpperCase();
      if (!/^[A-Z]{2}$/.test(cc)) continue;
      sum[cc] = (sum[cc] || 0) + num(c.bytes);
      total += num(c.bytes);
    }
    return { sum, total };
  }

  function mapInfo(D) {
    const { sum, total } = mapSums(D);
    const home = String(D.home || 'CN').toUpperCase();
    const rings = worldRings();
    const centerOf = {};
    for (const r of rings) centerOf[r.cc] = r.center;
    const dests = Object.keys(sum).filter((cc) => cc !== home && centerOf[cc])
      .sort((a, b) => sum[b] - sum[a]).map((cc) => ({ cc, bytes: sum[cc] }));
    const key = [(typeof lang === 'string' ? lang : ''), R.dcc || '', home, dests.slice(0, 26).map((d) => d.cc).join(',')].join('|');
    return { sum, total, home, centerOf, dests, key };
  }

  function worldSvg(D, info) {
    const { sum, total, home, centerOf, dests } = info;
    const max = Math.max(1, ...Object.values(sum));
    const from = centerOf[home] || FIX[home] || [104, 34.5];
    const kOf = (b) => Math.sqrt(b / max);

    const land = worldRings().map((r) => {
      const b = sum[r.cc] || 0;
      const act = b > 0 ? ' data-act="dpi-map-cc"' : '';
      const cls = b > 0 ? 'hit' : 'land';
      const on = r.cc === R.dcc ? ' on' : '';
      const hm = r.cc === home ? ' home' : '';
      const style = b > 0 ? ` style="fill-opacity:${(0.12 + 0.45 * kOf(b)).toFixed(2)}"` : '';
      return `<path class="${cls}${on}${hm}"${act} data-cc="${r.cc}" data-b="${b}" data-p="${pct(b, total)}" d="${r.d}"${style}></path>`;
    }).join('');

    const arcs = dests.slice(0, 14).map((d, i) => {
      const x1 = +from[0], y1 = -from[1];
      const x2 = +centerOf[d.cc][0], y2 = -centerOf[d.cc][1];
      const dx = x2 - x1, dy = y2 - y1;
      const cx = (x1 + x2) / 2 - dy * 0.28;
      const cy = (y1 + y2) / 2 + dx * 0.28;
      const k = kOf(d.bytes);
      const dur = (7.5 - 3 * k).toFixed(1);
      // 负 begin = 插入时动画已在进行中；路径直接写在 path 属性上（Chromium 不认 mpath href，流动点会原地卡住）
      const begin = (-(1.2 + (i * 0.63) % 6)).toFixed(1);
      const dpath = `M${x1.toFixed(1)},${y1.toFixed(1)}Q${cx.toFixed(1)},${cy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`;
      return `<path class="arc" d="${dpath}" style="stroke-width:${(0.6 + 2.4 * k).toFixed(1)}px;opacity:${(0.22 + 0.5 * k).toFixed(2)}"/>
        <circle class="flow" r="1.05"><animateMotion path="${dpath}" dur="${dur}s" begin="${begin}s" repeatCount="indefinite" rotate="0"></animateMotion></circle>`;
    }).join('');

    const ripples = dests.slice(0, 8).map((d, i) => {
      const x = +centerOf[d.cc][0], y = -centerOf[d.cc][1];
      const r0 = (1.1 + 3.4 * kOf(d.bytes)).toFixed(2);
      const delay = (-(i * 0.55)).toFixed(2);
      return `<circle class="ripple" data-cc="${d.cc}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r0}" style="animation-delay:${delay}s"/>`;
    }).join('');

    const bubbles = dests.slice(0, 26).map((d, i) => {
      const x = +centerOf[d.cc][0], y = -centerOf[d.cc][1];
      const k = kOf(d.bytes);
      const r = (0.8 + 3.2 * k).toFixed(2);
      const lbl = i < 5
        ? `<text class="maplbl" data-cc="${d.cc}" data-b="${d.bytes}" data-p="${pct(d.bytes, total)}" x="${(+x).toFixed(1)}" y="${(+y - +r - 1.3).toFixed(1)}" text-anchor="middle">${esc(countryName(d.cc))}<tspan class="sub" dx="1.2">${esc(fmtB(d.bytes))}</tspan></text>`
        : '';
      return `<circle class="bub${R.dcc === d.cc ? ' on' : ''}" data-act="dpi-map-cc" data-cc="${d.cc}" data-b="${d.bytes}" data-p="${pct(d.bytes, total)}" cx="${(+x).toFixed(1)}" cy="${(+y).toFixed(1)}" r="${r}"/>${lbl}`;
    }).join('');

    const hx = +from[0], hy = -from[1];
    const pin = `<g class="pin"><circle class="pin-o" cx="${hx}" cy="${hy}" r="2.4"/><circle class="pin-i" cx="${hx}" cy="${hy}" r="1"/><text class="maplbl home" x="${hx}" y="${(hy + 5).toFixed(1)}" text-anchor="middle">${esc(countryName(home))}</text></g>`;

    return `<svg class="dpi-world" viewBox="-168 -78 358 134" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(L('流量地图', 'Traffic map'))}">${land}<g class="arcs">${arcs}</g><g class="ripples">${ripples}</g><g class="bubs">${bubbles}${pin}</g></svg>`;
  }

  function mapHtml(D) {
    const info = mapInfo(D);
    if (R.mapStruct !== info.key || !R.mapCache) {
      R.mapStruct = info.key;
      R.mapCache = worldSvg(D, info);
    }
    return `<div class="dpi-map-wrap" id="dpiMapLive" data-struct="${esc(info.key)}">${R.mapCache}<div class="dpi-maptip"></div></div>`;
  }

  // Chromium 对通过 innerHTML 解析 / DOM 重挂载插入的 SMIL 动画不启动
  // （begin 永不触发，流动点会定格在弧线中途）。每次 paint 后按属性重建
  // 一遍 animateMotion 才能保证在跑；14 个元素的开销可忽略。
  function hydrateMapAnims(wrap) {
    if (!wrap) return;
    const NS = 'http://www.w3.org/2000/svg';
    wrap.querySelectorAll('circle.flow > animateMotion').forEach((old) => {
      const a = document.createElementNS(NS, 'animateMotion');
      ['path', 'dur', 'begin', 'repeatCount', 'rotate'].forEach((k) => {
        const v = old.getAttribute(k);
        if (v != null) a.setAttribute(k, v);
      });
      const c = old.parentElement;
      old.remove();
      c.appendChild(a);
    });
  }

  // 结构不变时只原地更新数值，不重建 SVG（让流动点 / 涟漪动画连续播放）
  function applyMapLive(wrap, D) {
    const { sum, total } = mapSums(D);
    const max = Math.max(1, ...Object.values(sum));
    const kOf = (b) => Math.sqrt(b / max);
    wrap.querySelectorAll('path[data-cc]').forEach((el) => {
      const cc = el.dataset.cc;
      const b = sum[cc] || 0;
      el.setAttribute('data-b', b);
      el.setAttribute('data-p', pct(b, total));
      if (el.classList.contains('hit')) el.setAttribute('style', 'fill-opacity:' + (0.12 + 0.45 * kOf(b)).toFixed(2));
    });
    wrap.querySelectorAll('.bub').forEach((el) => {
      const b = sum[el.dataset.cc] || 0;
      el.setAttribute('r', (0.8 + 3.2 * kOf(b)).toFixed(2));
      el.setAttribute('data-b', b);
      el.setAttribute('data-p', pct(b, total));
    });
    wrap.querySelectorAll('.ripple').forEach((el) => {
      const b = sum[el.dataset.cc] || 0;
      el.setAttribute('r', (1.1 + 3.4 * kOf(b)).toFixed(2));
    });
    wrap.querySelectorAll('text.maplbl[data-cc]').forEach((el) => {
      const b = sum[el.dataset.cc] || 0;
      el.setAttribute('data-b', b);
      el.setAttribute('data-p', pct(b, total));
      const sub = el.querySelector('.sub');
      if (sub) sub.textContent = fmtB(b);
    });
  }

  // 悬停轮廓高亮：气泡 / 国家路径任一触发，都描亮该国家或地区的范围
  function setMapHov(wrap, cc) {
    if (wrap.__hovCC === cc) return;
    if (wrap.__hovCC) {
      const prev = wrap.querySelector(`.dpi-world path[data-cc="${wrap.__hovCC}"]`);
      if (prev) prev.classList.remove('hov');
    }
    wrap.__hovCC = cc;
    if (cc) {
      const cur = wrap.querySelector(`.dpi-world path[data-cc="${cc}"]`);
      if (cur) cur.classList.add('hov');
    }
  }

  // 悬停显示国家 / 地区名称与简称（ISO 两字母代码）
  function bindMapTip(wrap) {
    if (wrap.__tipBound) return;
    wrap.__tipBound = true;
    const tip = wrap.querySelector('.dpi-maptip');
    if (!tip) return;
    wrap.addEventListener('mousemove', (e) => {
      const el = e.target.closest('[data-cc]');
      if (!el) { tip.classList.remove('on'); setMapHov(wrap, ''); return; }
      const cc = String(el.dataset.cc || '').toUpperCase();
      const b = num(el.dataset.b);
      const p = el.dataset.p || '0';
      setMapHov(wrap, cc);
      PageRuntime.patch(tip, `<b>${flag(cc)} ${esc(countryName(cc))}<span class="code">${esc(cc)}</span></b>
        <span>${b > 0 ? esc(fmtB(b)) + ' · ' + esc(p) + '%' : esc(L('无流量', 'No traffic'))}</span>`);
      const r = wrap.getBoundingClientRect();
      let x = e.clientX - r.left + 14;
      const y = e.clientY - r.top + 8;
      if (x + 168 > r.width) x = e.clientX - r.left - 178;
      tip.style.left = x + 'px';
      tip.style.top = y + 'px';
      tip.classList.add('on');
    });
    wrap.addEventListener('mouseleave', () => { tip.classList.remove('on'); setMapHov(wrap, ''); });
  }

  function mapList(D) {
    const all = (D.countries || []).filter((c) => c.cc && c.cc !== '-');
    const total = all.reduce((s, c) => s + num(c.bytes), 0) || 1;
    const rows = all.slice(0, 14);
    const max = Math.max(1, ...rows.map((c) => num(c.bytes)));
    const home = String(D.home || 'CN').toUpperCase();
    const list = rows.map((c) => {
      const cc = String(c.cc).toUpperCase();
      return `<button class="dpi-cc${R.dcc === cc ? ' on' : ''}" type="button" data-act="dpi-map-cc" data-cc="${cc}">
        <span class="nm">${flag(cc)} ${esc(countryName(cc))}${cc === home ? ' <span class="muted">' + esc(L('本地', 'home')) + '</span>' : ''}</span>
        <span class="dpi-bar"><i style="width:${Math.max(2, Math.round(num(c.bytes) / max * 100))}%"></i></span>
        <b>${esc(fmtB(c.bytes))}</b><span class="pc">${pct(c.bytes, total)}%</span></button>`;
    }).join('');
    return `<div class="dpi-clist">${list || `<div class="muted">${esc(L('暂无数据', 'No data'))}</div>`}</div>`;
  }

  function mapCard(D) {
    const head = `<div class="card-head"><div><h2 class="card-title">${esc(L('流量地图', 'Traffic map'))}</h2>
      <div class="card-sub">${esc(L('按访问目标国家 / 地区聚合 · 点击国家筛选下方排行', 'Aggregated by destination country · click to filter the ranking'))}</div></div>
      ${D && D.home ? `<span class="chip tiny">${esc(L('本地', 'Home'))} ${esc(ccLabel(D.home))}</span>` : ''}</div>`;
    let body;
    if (!D) body = loadingCard();
    else if (R.world === undefined) body = loadingCard(L('正在加载地图…', 'Loading map…'));
    else if (!R.world) body = `<div class="dpi-map-fail">${esc(L('地图数据加载失败（world.json）', 'Failed to load map data (world.json)'))}</div>`;
    else body = `<div class="dpi-map-grid"><div class="dpi-map-wrap">${mapHtml(D)}</div>${mapList(D)}</div>`;
    return `<section class="card span12 dpi-mapcard">${head}${body}</section>`;
  }

  function destCard() {
    const D = R.dest;
    return `<section class="card span12">
      <div class="card-head"><div><h2 class="card-title">${esc(L('目标排行', 'Destination ranking'))}</h2>
        <div class="card-sub">${esc(L('终端访问的远端域名 / IP', 'Remote domains / IPs accessed by hosts'))}</div></div></div>
      ${destToolbar()}
      <div id="dpiDestTable">${D ? destTableHtml() : loadingCard()}</div>
    </section>`;
  }

  function destHtml() {
    const D = R.dest;
    const err = R.err.dpiDestinations;
    return `${pageHead('访问目标排行', 'Destination ranking',
      [rangeLabel(), R.dkind === 'all' ? L('全部目标', 'All destinations') : R.dkind === 'ip' ? 'IP' : L('域名', 'Domains'), D ? D.rows.length + L(' 个目标', ' targets') : ''],
      `${rangeChips()}${liveAction('dpiDestinations')}`)}
      ${err && !D ? errCard(err, 'dpi-refresh') : ''}
      <div class="grid align-start">
        <section class="kpis">${destKpis(D)}</section>
        ${mapCard(D)}
        ${destCard()}
      </div>`;
  }

  async function openDestHosts(dest, merge) {
    const title = L('访问终端', 'Visiting hosts') + ' · ' + dest;
    UI.openModal({ title: title, body: `<div class="dpi-modal-load">${esc(L('正在加载…', 'Loading…'))}</div>`, foot: `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>` });
    try {
      const rows = await dpiGet('/stats/destinations/hosts?dest=' + encodeURIComponent(dest) + '&range=' + encodeURIComponent(R.range) + '&merge=' + (merge ? 1 : 0));
      const ipChips = (list) => (list || []).map((ip) => `<span class="chip tiny mono dpi-ipchip" title="${esc(ip)}">${esc(ip)}</span>`).join('');
      const body = (rows || []).map((h) => {
        const lan = h.lan_addrs || (h.ip ? [h.ip] : []);
        const acc = (h.remote_ips || []).map((ip) => `<span class="chip tiny mono dpi-ipchip" title="${esc(ip)}">${esc(ip)}</span>`).join('');
        return `<div class="dpi-dhost">
          <div class="dpi-dhost-head">
            <span class="dot ${h.online ? 'is-green' : 'is-muted'}"></span>
            <b>${esc(h.name || h.ip || h.key)}</b>
            ${h.hostname && h.hostname !== h.name ? `<small class="muted">${esc(h.hostname)}</small>` : ''}
            <span class="spacer"></span><b class="mono">${esc(fmtB(h.bytes))}</b>
          </div>
          <div class="dpi-dhost-row"><span class="dpi-dhost-lbl">${esc(L('内网地址', 'LAN address'))}</span>
            <span class="chips">${ipChips(lan) || '<span class="muted">—</span>'}</span></div>
          <div class="dpi-dhost-row"><span class="dpi-dhost-lbl">${esc(L('访问 IP', 'Remote IPs'))}</span>
            <span class="chips">${acc || '<span class="muted">—</span>'}</span></div>
        </div>`;
      }).join('');
      const head = (rows && rows.length)
        ? `<div class="dpi-dhost-sum">${esc(L('共', 'Total') + ' ' + rows.length + ' ' + L('台设备访问过该目标', 'devices accessed this target'))}</div>`
        : '';
      UI.openModal({ title: title, body: head + (body || `<div class="muted">${esc(L('暂无数据', 'No data'))}</div>`), foot: `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>` });
    } catch (e) {
      UI.openModal({ title: title, body: `<div class="dpi-modal-load err">${esc(errText(e))}</div>`, foot: `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>` });
    }
  }

  /* ============================================================
     页面 4 · 代理分流（mihomo / Clash 兼容 API）
     ============================================================ */
  async function loadProxy() {
    if (R.inflight.dpiProxy) return;
    R.inflight.dpiProxy = true;
    R.loading.dpiProxy = true;
    if (mayRepaint() && !R.proxy) repaint();
    try {
      const jobs = [dpiGet('/stats/proxy/routes')];
      jobs.push(ensureSettings());
      const [rt, st] = await Promise.all(jobs);
      R.proxy = rt;
      if (st) R.settings = st;
      R.err.dpiProxy = '';
      R.loadedAt.dpiProxy = Date.now();
    } catch (e) { R.err.dpiProxy = errText(e); }
    R.inflight.dpiProxy = false;
    R.loading.dpiProxy = false;
    maybeRepaint();
  }

  function proxyKpis(P) {
    const rows = P ? P.rows : [];
    const conns = rows.reduce((s, r) => s + num(r.conns), 0);
    const groups = new Set(rows.map((r) => r.group)).size;
    return [
      kpi('down', 'teal', L('今日下行', 'Down today'), esc(fmtB(P ? P.down : 0)), esc(L('经代理出口', 'via proxy')), ''),
      kpi('up', 'violet', L('今日上行', 'Up today'), esc(fmtB(P ? P.up : 0)), esc(L('经代理出口', 'via proxy')), ''),
      kpi('conn', 'amber', L('连接数', 'Connections'), esc(fmtN(conns)), esc(rows.length + L(' 个出口', ' exits')), ''),
      kpi('route', 'blue', L('分流节点', 'Exit nodes'), esc(fmtN(rows.length)), esc(groups + L(' 个策略组', ' groups')), ''),
    ].join('');
  }

  function proxyStatus(P) {
    if (!P) return '';
    if (!P.enabled) return `<div class="dpi-banner warn">${ic('alert')}<span>${esc(L('尚未启用：在右侧填写 mihomo 控制器地址与密钥后自动开始采集。', 'Not enabled: fill in the mihomo controller URL & secret on the right.'))}</span></div>`;
    if (!P.ok) return `<div class="dpi-banner red">${ic('alert')}<span>${esc(L('连接失败：', 'Connection failed: ') + (P.last_error || ''))}</span></div>`;
    return `<div class="dpi-banner ok">${ic('check')}<span>${esc(L('已连接 mihomo，按策略组 / 出口统计今日流量。', 'Connected to mihomo; today\'s traffic by group / exit.'))}</span></div>`;
  }

  function proxyTable(P) {
    if (!P) return loadingCard();
    const all = P.rows;
    const { pages, cur, start, items: rows } = pageSlice(all, R.rypage);
    const top = Math.max(1, ...all.map((r) => num(r.total)));
    const body = rows.map((r) => {
      const apps = (r.apps || []).slice(0, 4).map((a) => `<span class="chip tiny">${esc(a.name || a.id)}</span>`).join('');
      return `<tr>
        <td data-label="${esc(L('策略组', 'Group'))}"><span class="chip">${esc(r.group)}</span></td>
        <td data-label="${esc(L('出口节点', 'Exit node'))}"><div class="dpi-cell"><b title="${esc(r.node)}">${esc(r.node)}</b><small>${esc((r.last ? relTime(r.last * 1000) : '') + ' · ' + r.apps_count + L(' 个应用', ' apps'))}</small></div></td>
        <td class="num" data-label="${esc(L('连接', 'Conns'))}">${esc(fmtN(r.conns))}</td>
        <td class="num muted" data-label="${esc(L('上行', 'Up'))}">↑ ${esc(fmtB(r.up))}</td>
        <td class="num strong" data-label="${esc(L('下行', 'Down'))}">↓ ${esc(fmtB(r.down))}</td>
        <td class="dpi-barcell" data-label="${esc(L('占比', 'Share'))}"><span class="dpi-bar"><i style="width:${Math.max(1, Math.round((num(r.total) / top) * 100))}%"></i></span></td>
        <td data-label="${esc(L('主要应用', 'Top apps'))}"><div class="chips">${apps || '<span class="muted">—</span>'}</div></td>
      </tr>`;
    }).join('');
    const empty = `<tr><td colspan="7" class="dpi-empty-td">${esc(P.enabled ? L('今天还没有经代理的流量', 'No proxied traffic today') : L('启用后这里将显示分流统计', 'Enable to see stats here'))}</td></tr>`;
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:120px"><col><col style="width:70px"><col style="width:88px"><col style="width:88px"><col style="width:110px"><col style="width:220px"></colgroup>
      <thead><tr><th>${esc(L('策略组', 'Group'))}</th><th>${esc(L('出口节点', 'Exit node'))}</th>
      <th class="num">${esc(L('连接', 'Conns'))}</th><th class="num">${esc(L('上行', 'Up'))}</th><th class="num">${esc(L('下行', 'Down'))}</th>
      <th>${esc(L('占比', 'Share'))}</th><th>${esc(L('主要应用', 'Top apps'))}</th></tr></thead>
      <tbody>${body || empty}</tbody></table></div>
      <div class="table-foot"><span>${footRange(start, rows.length, all.length, L('个出口', 'exits'))}</span>${pagerHtml(cur, pages, 'dpi-proxy-page')}</div>`;
  }

  function proxySettingsCard() {
    const S = R.settings;
    const integ = (S && S.integrations) || {};
    const ro = canWrite() ? '' : 'disabled';
    const secretHint = integ.has_secret ? L('已设置 · 留空保持不变', 'Configured · leave blank to keep') : L('未设置', 'Not set');
    const test = R.proxyTest;
    const testHtml = test ? `<div class="dpi-test ${test.ok ? 'ok' : 'red'}">
        <b>${esc(test.ok ? L('连接正常', 'Connected') : L('连接失败', 'Failed'))}</b>
        <span>${esc(test.ok ? L('最近：', 'Last: ') + relTime(test.last * 1000) + (test.version ? ' · ' + test.version : '') + (test.conns != null ? ' · ' + test.conns + L(' 条连接', ' conns') : '') : (test.error || ''))}</span>
      </div>` : '';
    return `<section class="card"><div class="card-head"><div><h2 class="card-title">${esc(L('mihomo 集成', 'mihomo integration'))}</h2>
      <div class="card-sub">${esc(L('Clash 兼容 external-controller API', 'Clash-compatible external-controller API'))}</div></div></div>
      <div class="rail-body dpi-form">
        <label class="dpi-fld"><span>${esc(L('控制器地址', 'Controller URL'))}</span>
          <input id="dpiProxyUrl" value="${esc(integ.singbox_url || '')}" placeholder="http://192.168.88.1:9090" ${ro}></label>
        <label class="dpi-fld"><span>${esc(L('密钥', 'Secret'))}</span>
          <input id="dpiProxySecret" type="password" placeholder="${esc(secretHint)}" autocomplete="new-password" ${ro}></label>
        <label class="dpi-fld"><span>${esc(L('代理主机 IP', 'Proxy host IP'))}</span>
          <input id="dpiProxyIps" value="${esc(integ.proxy_ips || '')}" placeholder="192.168.88.1" ${ro}></label>
        <p class="muted dpi-hint">${esc(L('代理主机 IP：流量在 mihomo 的 TUN / 透明代理里被识别，逗号分隔多个。', 'Proxy host IP(s): hosts whose traffic is intercepted by mihomo, comma separated.'))}
          ${integ.proxy_auto ? ' ' + esc(L('自动检测到：', 'auto-detected: ') + integ.proxy_auto) : ''}</p>
        <div class="dpi-btn-row">
          ${canWrite() ? `<button class="btn primary" type="button" data-act="dpi-proxy-save">${ic('check')}${esc(L('保存', 'Save'))}</button>
            <button class="btn" type="button" data-act="dpi-proxy-test">${ic('pulse')}${esc(L('测试连接', 'Test'))}</button>` : ''}
          <button class="btn" type="button" data-act="dpi-proxy-guide">${ic('sliders')}${esc(L('接入指引', 'Setup guide'))}</button>
        </div>
        ${testHtml}
      </div></section>`;
  }

  function proxyCard() {
    const P = R.proxy;
    return `<section class="card span8">
      <div class="card-head"><div><h2 class="card-title">${esc(L('分流明细', 'Route breakdown'))}</h2>
        <div class="card-sub">${esc(L('mihomo / Clash 兼容 · 今日按策略组 / 出口节点统计', 'mihomo / Clash compatible · today by rule group / exit node'))}</div></div></div>
      <div class="rail-body" style="padding-top:0">${proxyStatus(P)}</div>
      <div id="dpiProxyTable">${P ? proxyTable(P) : loadingCard()}</div>
    </section>`;
  }

  function proxyHtml() {
    const P = R.proxy;
    const err = R.err.dpiProxy;
    return `${pageHead('代理分流', 'Proxy split',
      [L('mihomo / Clash 兼容', 'mihomo / Clash compatible'), L('今日累计', 'Today'), P ? P.rows.length + L(' 个出口', ' exits') : ''],
      liveAction('dpiProxy'))}
      ${err && !P ? errCard(err, 'dpi-refresh') : ''}
      <div class="grid align-start">
        <section class="kpis">${proxyKpis(P)}</section>
        ${proxyCard()}
        <div class="span4 rail">${proxySettingsCard()}</div>
      </div>`;
  }

  function openProxyGuide() {
    const host = esc(dpiHost());
    const yaml = `# mihomo config.yaml（片段）\nexternal-controller: 0.0.0.0:9090\nsecret: "<自定义密钥>"\n# TUN / 透明代理开启后，本机及转发流量会带 route 信息`;
    const body = `<div class="dpi-form">
      <p>${esc(L('ros-center 通过 Clash 兼容的 external-controller API 读取 mihomo 的连接与分流链，识别每个策略组 / 出口节点的流量。', 'ros-center reads mihomo\'s live connections via the Clash-compatible external-controller API.'))}</p>
      <div class="dpi-cmd"><div class="dpi-cmd-head"><div><b>mihomo</b><small>${esc(L('暴露控制器后填入地址与密钥', 'Expose the controller, then fill URL & secret'))}</small></div>
        <button class="btn tiny" type="button" data-act="dpi-copy" data-target="dpiMihomoCfg">${ic('download')}${esc(L('复制', 'Copy'))}</button></div>
        <pre id="dpiMihomoCfg">${esc(yaml)}</pre></div>
      <div class="kv"><span>${esc(L('控制器地址填写示例', 'Example URL'))}</span><b class="mono">http://${host}:9090</b></div>
      <p class="muted dpi-hint">${esc(L('提示：若 mihomo 与 ros-center 不在同一主机，确保 9090 端口可从本机访问；密钥与 external-controller 对应。', 'Tip: ensure port 9090 is reachable from this host and the secret matches.'))}</p>
    </div>`;
    UI.openModal({ title: L('mihomo 接入指引', 'mihomo setup'), body: body, foot: `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>` });
  }

  /* 数据保留已并入 WebUI 设置里的「采集策略」，识别规则页只保留规则相关卡片。 */

  async function saveProxySettings() {
    const url = ($('dpiProxyUrl') || {}).value || '';
    const secret = ($('dpiProxySecret') || {}).value || '';
    const ips = ($('dpiProxyIps') || {}).value || '';
    const payload = { singbox_url: url.trim(), proxy_ips: ips.trim() };
    if (secret.trim()) payload.singbox_secret = secret.trim();
    try {
      await dpiSend('/admin/settings', 'PUT', payload);
      R.settings = null;
      say(L('已保存', 'Saved'));
      loadProxy();
    } catch (e) { say(errText(e), 'warn'); }
  }
  async function testProxy() {
    try {
      const res = await dpiSend('/admin/integrations/test', 'POST');
      R.proxyTest = res.singbox || res;
      say(R.proxyTest && R.proxyTest.ok ? L('mihomo 连接正常', 'mihomo connected') : L('mihomo 连接失败', 'mihomo connection failed'), R.proxyTest && R.proxyTest.ok ? 'ok' : 'warn');
      loadProxy();
    } catch (e) { say(errText(e), 'warn'); }
  }

  /* ============================================================
     页面 5 · 识别规则（识别库分组 + 自定义规则 + 规则优先级）
     识别库 = 订阅链接（GitHub 仓库 / 列表文件）自动下载并应用；
     规则优先级：自定义规则 / 各识别库全部可自由排序，默认自定义 1、其余按下载先后
     ============================================================ */
  async function loadRules() {
    if (R.inflight.dpiRules) return;
    R.inflight.dpiRules = true;
    R.loading.dpiRules = true;
    if (mayRepaint() && !R.rules) repaint();
    try {
      const [rules, unknown, meta, stats] = await Promise.all([
        dpiGet('/admin/rules'),
        dpiGet('/admin/rules/unknown-domains?range=week').catch(() => null),
        R.meta ? Promise.resolve(null) : dpiGet('/admin/meta').catch(() => null),
        dpiGet('/admin/rules/stats').catch(() => null),
      ]);
      R.rules = rules;
      if (stats) R.ruleStats = stats;
      if (unknown) R.unknown = unknown;
      if (meta) R.meta = meta;
      R.err.dpiRules = '';
      R.loadedAt.dpiRules = Date.now();
    } catch (e) { R.err.dpiRules = errText(e); }
    R.inflight.dpiRules = false;
    R.loading.dpiRules = false;
    maybeRepaint();
  }

  async function loadLibrary() {
    if (R.inflight.dpiLib) return;
    R.inflight.dpiLib = true;
    try {
      R.lib = await dpiGet('/admin/library');
      R.err.dpiLib = '';
      R.loadedAt.dpiLib = Date.now();
    } catch (e) { R.err.dpiLib = errText(e); }
    R.inflight.dpiLib = false;
    maybeRepaint();
  }

  /* ---------- 识别库分组行 ---------- */
  function libDesc(s) {
    const u = String(s.url || '').toLowerCase();
    if (u.indexOf('v2fly') >= 0) return L('社区维护 · 每天检查更新，自检通过才替换', 'Community-maintained · checked daily, replaced after validation');
    if (u.indexOf('blackmatrix7') >= 0) return L('按应用整理 · 给已有应用补域名和 IP 段 · 每周更新', 'Organized per app · domains and IP ranges · weekly');
    if (u.indexOf('china-list') >= 0 || u.indexOf('dnsmasq-china') >= 0) return L('国内域名归「国内网站」· 每日更新', 'Domestic domains fall back to China sites · daily');
    return (s.host ? s.host + ' · ' : '') + L('自动下载更新', 'auto updates');
  }
  function libStatusBadge(s) {
    const badges = [];
    if (s.error) badges.push(`<span class="badge warn" title="${esc(s.error)}">${esc(L('失败', 'Failed'))}</span>`);
    if (s.file_missing) badges.push(`<span class="badge warn" title="${esc(L('宿主机上的源文件已删除，下载的记录仍在数据库中；重新下载可恢复', 'Source file was deleted on the host; downloaded rules remain in the database. Re-download to restore.'))}">${esc(L('源文件缺失', 'File missing'))}</span>`);
    if (badges.length) return badges.join('');
    return s.enabled
      ? `<span class="badge allow">${esc(L('已加载', 'Loaded'))}</span>`
      : `<span class="badge neutral">${esc(L('已停用', 'Off'))}</span>`;
  }
  function libGroupOf(s) {
    const u = String(s.url || '').toLowerCase();
    return (u.indexOf('china-list') >= 0 || u.indexOf('dnsmasq-china') >= 0) ? 'fallback' : 'app';
  }
  function libRowHtml(s) {
    const acts = canWrite()
      ? `<button class="row-more" type="button" data-act="dpi-lib-more" data-id="${s.id}" title="${esc(L('更多', 'More'))}">${ic('more')}</button>`
      : '';
    return `<div class="dpi-librow${s.enabled ? '' : ' is-off'}">
      <div class="dpi-librow-main">
        <div class="dpi-librow-title"><b>${esc(s.name)}</b>${libStatusBadge(s)}</div>
        <small class="dpi-librow-desc">${esc(libDesc(s))}${s.host ? ` · <span class="mono">${esc(s.host)}</span>` : ''}</small>
      </div>
      <div class="dpi-librow-meta">
        <span class="chip tiny">${esc(fmtN(s.entries))} ${esc(L('条域名规则', 'domain rules'))}</span>
        <span class="chip tiny">${esc(fmtN(s.apps))} ${esc(L('应用', 'apps'))}</span>
        <span class="muted dpi-librow-upd">${s.updated ? esc(relTime(s.updated * 1000)) : '—'}</span>
      </div>
      ${acts}
    </div>`;
  }
  function asnProgressHtml(p) {
    if (!p || !p.active) return '';
    const stage = String(p.stage || '');
    if (stage === 'downloading' && num(p.percent) >= 0) {
      const pct = Math.max(0, Math.min(100, num(p.percent)));
      return `<div class="dpi-asn-prog"><div class="dpi-asn-prog-track"><i style="width:${pct}%"></i></div><span>${pct}% · ${esc(fmtB(num(p.bytes)))}${num(p.total) > 0 ? ' / ' + esc(fmtB(num(p.total))) : ''}</span></div>`;
    }
    const label = stage === 'verifying' ? L('校验文件…', 'Verifying…')
      : stage === 'loading' ? L('载入数据库…', 'Loading…') : L('正在准备下载…', 'Preparing…');
    return `<div class="dpi-asn-prog"><div class="dpi-asn-prog-track busy"><i></i></div><span>${esc(label)}</span></div>`;
  }
  function paintAsnProgress(p) {
    const el = document.getElementById('dpiAsnProg');
    if (el) PageRuntime.patch(el, asnProgressHtml(p));
  }
  function asnRowHtml() {
    const a = (R.lib && R.lib.asn) || {};
    // loaded 由后端按“有数据且库可解析”给出；更新失败但库可用时不算失败。
    const loaded = a.loaded !== undefined ? !!a.loaded : num(a.rows) > 0;
    const failed = !!a.error || (a.loaded === false && num(a.rows) === 0);
    return `<div class="dpi-librow is-fixed">
      <div class="dpi-librow-main">
        <div class="dpi-librow-title"><b>${esc(L('IP 归属库（ASN）', 'IP ownership (ASN)'))}</b>
          ${failed ? `<span class="badge warn" title="${esc(a.error || '')}">${esc(L('失败', 'Failed'))}</span>`
            : loaded ? `<span class="badge allow">${esc(L('已加载', 'Loaded'))}</span>`
            : `<span class="badge neutral">${esc(L('未下载', 'Not downloaded'))}</span>`}
          ${a.file_missing ? `<span class="badge warn" title="${esc(a.file || '')}">${esc(L('源文件缺失', 'File missing'))}</span>` : ''}</div>
        <small class="dpi-librow-desc">iptoasn.com · ${esc(L('没有域名时按 IP 认出应用与服务商', 'Identifies apps and providers by IP when no domain is available'))}${a.update_error ? ` · <span class="dpi-asn-upderr" title="${esc(a.update_error)}">${esc(L('自动更新失败，仍在使用本地库', 'auto-update failed, using local library'))}</span>` : ''}</small>
        <div id="dpiAsnProg">${asnProgressHtml(R.asnProgress)}</div>
      </div>
      <div class="dpi-librow-meta">
        <span class="chip tiny">${esc(fmtN(a.rows))} ${esc(L('段', 'ranges'))}</span>
        <span class="chip tiny">${esc(fmtN(a.asns))} ASN</span>
        <span class="chip tiny">PDDL v1.0</span>
        ${a.updated ? `<span class="muted dpi-librow-upd">${esc(relTime(num(a.updated) * 1000))}</span>` : ''}
        ${canWrite() ? `<button class="row-more" type="button" data-act="dpi-asn-more" title="${esc(L('更多', 'More'))}">${ic('more')}</button>` : ''}
      </div>
    </div>`;
  }
  function openAsnMenu(anchor) {
    if (!window.UI || !UI.openMenu) return;
    UI.openMenu(anchor, [
      { label: L('重新下载', 'Re-download'), icon: 'i-refresh', action: () => downloadAsn() },
      { label: L('下载源', 'Source URL'), icon: 'i-gear', action: () => openAsnSource() },
      { sep: true },
      { label: L('详情', 'Details'), icon: 'i-log', action: () => openAsnDetail() },
    ], { head: `<div class="ui-menu-head"><b>${esc(L('IP 归属库（ASN）', 'IP ownership (ASN)'))}</b><small>${esc(fmtN(((R.lib && R.lib.asn) || {}).rows || 0) + L(' 个地址段', ' ranges'))}</small></div>` });
  }
  function openAsnDetail() {
    const a = (R.lib && R.lib.asn) || {};
    const kv = [
      [L('地址段', 'Ranges'), esc(fmtN(a.rows || 0))],
      [L('ASN 数', 'ASNs'), esc(fmtN(a.asns || 0))],
      [L('最近更新', 'Updated'), a.updated ? esc(relTime(num(a.updated) * 1000)) : '—'],
      [L('源文件', 'Source file'), `<span class="mono">${esc(a.file || '')}</span>`],
      [L('状态', 'Status'), a.loaded ? `<span class="badge allow">${esc(L('已加载', 'Loaded'))}</span>` : `<span class="badge neutral">${esc(L('未加载', 'Not loaded'))}</span>`],
    ];
    if (a.error) kv.push([L('加载错误', 'Load error'), `<span class="badge warn">${esc(a.error)}</span>`]);
    if (a.update_error) kv.push([L('更新错误', 'Update error'), `<span class="badge warn">${esc(a.update_error)}</span>`]);
    const body = `<div class="dpi-form">${kv.map(([k, v]) => `<div class="kv"><span>${esc(k)}</span><b>${v}</b></div>`).join('')}</div>`;
    UI.openModal({ title: L('IP 归属库详情', 'IP ownership details'), body: body, foot: `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>` });
  }
  function openAsnSource() {
    const cur = String((R.lib && R.lib.asn_url) || '');
    const body = `<div class="dpi-form">
      <p class="muted dpi-hint">${esc(L('默认从 iptoasn.com 下载 ip2asn-combined.tsv.gz。若不可达，可在此填入任意可访问的下载地址（.tsv.gz）；留空恢复默认。保存后自动更新也会使用该地址。', 'By default it downloads ip2asn-combined.tsv.gz from iptoasn.com. If unreachable, set any accessible .tsv.gz URL here; leave empty to restore default. Auto-update will use it too.'))}</p>
      <label class="dpi-fld"><span>${esc(L('下载源地址', 'Source URL'))}</span><input id="dpiAsnUrl" type="url" spellcheck="false" placeholder="https://iptoasn.com/data/ip2asn-combined.tsv.gz" value="${esc(cur)}"></label>
    </div>`;
    UI.openModal({ title: L('IP 归属库下载源', 'IP ownership source'), body: body, foot: `<button class="btn" data-close>${esc(L('取消', 'Cancel'))}</button>
       <button class="btn" id="dpiAsnSave">${esc(L('保存', 'Save'))}</button>
       <button class="btn primary" id="dpiAsnSaveDownload">${esc(L('保存并下载', 'Save & download'))}</button>`, onMount: (m) => {
        const url = () => m.querySelector('#dpiAsnUrl').value.trim();
        const save = async (thenDownload) => {
          try {
            await dpiSend('/admin/asn/source', 'PUT', { url: url() });
            UI.closeModal();
            R.lib = null; await loadLibrary();
            if (thenDownload) downloadAsn(url());
            else say(L('下载源已保存', 'Source saved'), 'ok');
          } catch (e) { say(errText(e), 'warn'); }
        };
        m.querySelector('#dpiAsnSave').onclick = () => save(false);
        m.querySelector('#dpiAsnSaveDownload').onclick = () => save(true);
      } });
  }
  function stopAsnPolling() {
    if (asnPollTimer) { asnPollTimer.stop(); asnPollTimer = null; }
  }
  function startAsnPolling() {
    stopAsnPolling();
    asnPollTimer = window.PageRuntime.interval(() => {
      dpiGet('/admin/asn/progress', true).then((p) => {
        R.asnProgress = p;
        paintAsnProgress(p);
      }).catch(() => {});
    }, 500, { source: 'dpi:asnProgress', autoRefresh: true });
  }
  async function downloadAsn(urlOverride) {
    if (R.libBusyAsn) return;
    R.libBusyAsn = true;
    R.asnProgress = { active: true, stage: 'starting', percent: -1 };
    repaint();
    startAsnPolling();
    let res = null;
    try {
      res = await dpiSend('/admin/asn/download', 'POST', urlOverride ? { url: urlOverride } : {});
      if (res && res.ok) say(L('IP 归属库已下载并生效', 'IP ownership DB downloaded and active'), 'ok');
      else say((res && res.message) || L('下载失败，请检查下载源地址或网络', 'Download failed; check the source URL or network'), 'warn');
    } catch (e) { say(errText(e), 'warn'); }
    stopAsnPolling();
    R.libBusyAsn = false;
    R.asnProgress = res && res.progress ? res.progress : null;
    R.lib = null; await loadLibrary(); loadDest();
  }
  function libGroupHtml(no, title, sub, rows) {
    if (!rows) return '';
    return `<div class="dpi-libgrp">
      <div class="dpi-libgrp-head"><span class="dpi-libgrp-no">${no}</span><b>${esc(title)}</b><small>${esc(sub)}</small></div>
      ${rows}</div>`;
  }

  function libCard() {
    const t = (R.lib && R.lib.totals) || null;
    const srcs = (R.lib && R.lib.sources) || [];
    const appLibs = srcs.filter((s) => libGroupOf(s) !== 'fallback').sort((x, y) => num(y.entries) - num(x.entries));
    const fbLibs = srcs.filter((s) => libGroupOf(s) === 'fallback');
    const appTotal = R.meta && R.meta.apps ? R.meta.apps.length : num(t && t.union_apps);
    const ruleTotal = srcs.reduce((sum, x) => sum + (x.enabled ? num(x.entries) : 0), 0);
    const auto = !!(R.lib && R.lib.auto_update);
    const note = L('所有规则库均来自网络下载，每天自动检查更新（blackmatrix7 每周）；单个来源下载失败时继续用旧数据。关掉「自动更新」后只会在点「立即检查更新」时更新。',
      'All libraries are downloaded; checked daily (blackmatrix7 weekly). A failed download keeps the previous data. With auto-update off, libraries refresh only via "Check updates".');
    return `<section class="card dpi-libcard">
      <div class="card-head"><div>
        <h2 class="card-title">${esc(L('识别库', 'Libraries'))}</h2>
        <div class="card-sub">${esc(L('共 ', '') + fmtN(appTotal) + L(' 个应用、', ' apps, ') + fmtN(ruleTotal) + L(' 条域名规则', ' domain rules'))}</div></div>
        <div class="dpi-head-actions">
          <button class="btn" type="button" data-act="dpi-lib-check" ${R.libBusyAll ? 'disabled' : ''}>${ic('refresh')}${esc(L('立即检查更新', 'Check updates'))}</button>
          ${canWrite() ? `<button class="btn primary" type="button" data-act="dpi-lib-add">${ic('plus')}${esc(L('新建识别库', 'New library'))}</button>` : ''}
        </div></div>
      ${R.lib ? `<div class="dpi-libgrps">
        ${libGroupHtml('①', L('按域名认应用', 'Identify apps by domain'), L('命中域名后直接认出应用', 'a domain hit identifies the app'), appLibs.map(libRowHtml).join(''))}
        ${libGroupHtml('②', L('按 IP 认应用', 'Identify apps by IP'), L('没有域名时按 IP 归属认出应用', 'fall back to IP ownership'), asnRowHtml())}
        ${libGroupHtml('④', L('兜底', 'Fallback'), L('域名没被识别时归到「国内网站」', 'unmatched domains fall back to China sites'), fbLibs.map(libRowHtml).join(''))}
      </div>
      ${R.libCheckResult ? `<div class="dpi-lib-checkres ${esc(R.libCheckResult.kind)}">${ic(R.libCheckResult.kind === 'warn' ? 'alert' : 'check')}<span>${esc(R.libCheckResult.msg)}</span><small>${esc(R.libCheckResult.time)}</small></div>` : ''}
      <div class="dpi-lib-note">
        <span class="dpi-lib-note-txt">${esc(note)}</span>
        <span class="dpi-lib-auto">${esc(L('自动更新', 'Auto update'))}
          ${canWrite()
            ? `<button class="dpi-sw${auto ? ' on' : ''}" type="button" role="switch" aria-checked="${auto}" data-act="dpi-lib-auto" title="${esc(auto ? L('已开启', 'On') : L('已关闭', 'Off'))}"><i></i></button>`
            : `<span class="badge ${auto ? 'allow' : 'neutral'}">${esc(auto ? L('开', 'On') : L('关', 'Off'))}</span>`}
        </span>
      </div>` : loadingCard()}
    </section>`;
  }

  /* ---------- 自定义规则（仅自定义，客户端过滤 / 分页） ---------- */
  function rulesFiltered() {
    const q = R.rq.trim().toLowerCase();
    const q2 = R.rq2.trim().toLowerCase();
    return (R.rules || []).filter((r) => {
      if (R.rkind !== 'all' && r.kind !== R.rkind) return false;
      if (q && String(r.pattern || '').toLowerCase().indexOf(q) < 0) return false;
      if (q2 && [r.app_name, r.app_id, r.category].join(' ').toLowerCase().indexOf(q2) < 0) return false;
      return true;
    });
  }
  function customRulesTableHtml() {
    if (!R.rules) return loadingCard();
    const rows = rulesFiltered();
    const { pages, cur, start, items: shown } = pageSlice(rows, R.rpage || 1);
    const body = shown.map((r) => {
      const kl = KIND_LABEL[r.kind] || [r.kind, r.kind];
      const acts = canWrite()
        ? `<button class="row-more" type="button" data-act="dpi-rule-more" data-id="${r.id}" title="${esc(L('更多', 'More'))}">${ic('more')}</button>`
        : '<span class="muted">—</span>';
      return `<tr${canWrite() ? ` class="dpi-click" data-act="dpi-rule-row" data-id="${r.id}"` : ''}>
        <td data-label="${esc(L('类型', 'Type'))}"><span class="chip">${esc(L(kl[0], kl[1]))}</span></td>
        <td data-label="${esc(L('匹配内容', 'Pattern'))}"><b class="mono dpi-pat" title="${esc(r.pattern)}">${esc(r.pattern)}</b></td>
        <td data-label="${esc(L('归类到', 'Mapped to'))}"><div class="dpi-cell dpi-app-cell">${appAvatar(r.app_id, r.app_name)}<div class="dpi-app-txt"><b>${esc(r.app_name || r.app_id)}</b><small>${esc(r.app_id)}${r.category ? ' · ' + esc(r.category) : ''}</small></div></div></td>
        <td class="num muted" data-label="${esc(L('创建', 'Created'))}">${esc(fmtDate(r.created))}</td>
        <td class="num dpi-actcell" data-label="${esc(L('操作', 'Actions'))}">${acts}</td>
      </tr>`;
    }).join('');
    const empty = `<tr><td colspan="5" class="dpi-empty-td">${esc(L('还没有自定义规则 — 点击「新增规则」把域名、IP 段或端口归到应用', 'No custom rules yet — click "Add rule" to map domains, CIDRs or ports to an app'))}</td></tr>`;
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:70px"><col><col style="width:200px"><col style="width:100px"><col style="width:70px"></colgroup>
      <thead><tr><th>${esc(L('类型', 'Type'))}</th><th>${esc(L('匹配内容', 'Pattern'))}</th><th>${esc(L('归类到', 'Mapped to'))}</th>
      <th class="num">${esc(L('创建', 'Created'))}</th><th></th></tr></thead>
      <tbody>${body || empty}</tbody></table></div>
      <div class="table-foot"><span>${footRange(start, shown.length, rows.length, L('条规则', 'rules'))}</span>${pagerHtml(cur, pages, 'dpi-rpage')}</div>`;
  }

  function customCard() {
    const chips = [['all', L('全部', 'All')], ['domain', L('域名', 'Domain')], ['cidr', L('IP 段', 'CIDR')], ['port', L('端口', 'Port')]]
      .map(([v, l]) => `<button class="chip ${R.rkind === v ? ' on' : ''}" type="button" data-act="dpi-rkind" data-kind="${v}">${esc(l)}</button>`).join('');
    const acts = canWrite()
      ? `<button class="btn" type="button" data-act="dpi-reclass">${ic('refresh')}${esc(L('重算历史', 'Reclassify'))}</button>
         <button class="btn primary" type="button" data-act="dpi-rule-add">${ic('plus')}${esc(L('新增规则', 'Add rule'))}</button>` : '';
    return `<section class="card span8">
      <div class="card-head"><div><h2 class="card-title">${esc(L('自定义规则', 'Custom rules'))}</h2>
        <div class="card-sub">${esc(L('命中后直接归类，优先于所有识别库；支持域名、IP 段和端口', 'Match first, ahead of all libraries · domains, CIDRs and ports'))}</div></div>
        <div class="dpi-head-actions">${acts}</div></div>
      <div class="toolbar">
        <label class="field">${ic('search')}<input id="dpiRuleSearch" placeholder="${esc(L('搜索域名、IP 段或端口', 'Search domain, CIDR or port'))}" aria-label="${esc(L('匹配内容', 'Pattern'))}"></label>
        <label class="field">${ic('search')}<input id="dpiRuleAppSearch" placeholder="${esc(L('搜索应用名称或 ID', 'Search app name or ID'))}" aria-label="${esc(L('归类到', 'Mapped to'))}"></label>
        <div class="chips">${chips}</div></div>
      <div id="dpiRulesTable">${customRulesTableHtml()}</div>
    </section>`;
  }

  function openRuleMenu(id, anchor) {
    const r = (R.rules || []).find((x) => String(x.id) === String(id));
    if (!r || !window.UI || !UI.openMenu) return;
    const kl = KIND_LABEL[r.kind] || [r.kind, r.kind];
    UI.openMenu(anchor, [
      { label: L('编辑规则', 'Edit rule'), icon: 'i-sliders', action: () => openRuleModal(r) },
      { sep: true },
      { label: L('删除规则', 'Delete rule'), icon: 'i-trash', danger: true, action: () => deleteRule(r) },
    ], { head: `<div class="ui-menu-head"><b>${esc(r.pattern)}</b><small>${esc(L(kl[0], kl[1]) + ' · ' + (r.app_name || r.app_id))}</small></div>` });
  }

  function deleteRule(r) {
    confirmModal(L('删除规则', 'Delete rule'), esc(L('确定删除规则 ', 'Delete rule ')) + '<b class="mono">' + esc(r.pattern) + '</b>' + esc(L(' ？历史流量会重新识别。', '? History will be reclassified.')), true, async () => {
      try {
        await dpiSend('/admin/rules/' + r.id, 'DELETE');
        say(L('已删除', 'Deleted'));
        R.lib = null;
        await Promise.all([loadRules(), loadLibrary()]);
        loadApps();
        loadDest();
      } catch (e) { say(errText(e), 'warn'); }
    });
  }

  /* ---------- 关于优先顺序 ---------- */
  function prioOrder() {
    const lib = R.lib || {};
    const names = {};
    ((lib.sources) || []).forEach((s) => { names['lib:' + s.id] = s.name; });
    const valid = (tok) => tok === 'custom' || !!names[tok];
    let order = Array.isArray(lib.priority) ? lib.priority.filter(valid) : [];
    /* 默认：自定义 1、其余按下载先后（id 升序）；全部可排序 */
    const def = ['custom'].concat(((lib.sources) || []).slice().sort((a, b) => num(a.id) - num(b.id)).map((s) => 'lib:' + s.id));
    def.forEach((tok) => { if (order.indexOf(tok) < 0) order.push(tok); });
    return { order, names };
  }
  function prioLabel(tok, names) {
    if (tok === 'custom') return L('自定义规则', 'Custom rules');
    return names[tok] || tok;
  }
  function prioCard() {
    if (!R.lib) return '';
    const { order, names } = prioOrder();
    const chain = order.map((tok, i) => `${i ? '<span class="dpi-prio-gt">›</span>' : ''}<span class="chip${tok === 'custom' ? ' on' : ''}">${esc(prioLabel(tok, names))}</span>`).join('');
    return `<section class="card">
      <div class="card-head"><div><h2 class="card-title">${esc(L('规则优先级', 'Rule priority'))}</h2>
        <div class="card-sub">${esc(L('越靠前越优先', 'Earlier wins'))}</div></div>
        ${canWrite() ? `<button class="btn tiny" type="button" data-act="dpi-prio-edit">${ic('sliders')}${esc(L('调整', 'Adjust'))}</button>` : ''}</div>
      <div class="rail-body">
        <div class="dpi-prio-chain">${chain}</div>
        <ul class="dpi-prio-list">
          <li>${esc(L('同一级内，匹配得越具体越优先（v.qq.com 先于 qq.com）', 'Within a tier the most specific match wins (v.qq.com before qq.com)'))}</li>
          <li>${esc(L('一样具体时，按上面的先后顺序，越靠前越优先', 'Same specificity: earlier in the order wins'))}</li>
          <li>${esc(L('自定义规则、各识别库都可自由调整先后', 'Custom rules and all libraries can be freely reordered'))}</li>
          <li>${esc(L('默认：自定义规则第 1，其余按下载先后', 'Default: custom 1st, the rest by download order'))}</li>
          <li>${esc(L('顺序改动立即生效，今天的流量会在后台重新识别', 'Changes apply immediately; today\'s traffic is re-classified in the background'))}</li>
        </ul>
      </div></section>`;
  }

  function openPrioModal() {
    if (!R.lib) return;
    const { order, names } = prioOrder();
    const body = `<div class="dpi-form">
      <p class="muted dpi-hint">${esc(L('越靠前越优先；按住左侧 ⠿ 拖动即可调整自定义规则和各识别库的先后。', 'Earlier wins; drag the ⠿ handle to reorder custom rules and all libraries.'))}</p>
      <div id="dpiPrioList" class="dpi-prio-rows"></div>
    </div>`;
    UI.openModal({ title: L('规则优先级', 'Rule priority'), body: body, foot: `<button class="btn" data-close>${esc(L('取消', 'Cancel'))}</button>
       <button class="btn primary" id="dpiPrioSave">${esc(L('保存', 'Save'))}</button>`, onMount: (m) => {
        const host = m.querySelector('#dpiPrioList');
        function renderRows() {
          PageRuntime.patch(host, order.map((tok, i) => {
            const isCustom = tok === 'custom';
            return `<div class="dpi-prio-row${isCustom ? ' is-custom' : ''}" draggable="true" data-i="${i}">
              <span class="dpi-prio-grip" title="${esc(L('拖动排序', 'Drag to reorder'))}">⠿</span>
              <span class="dpi-prio-idx">${i + 1}</span>
              <b>${esc(prioLabel(tok, names))}</b>
            </div>`;
          }).join(''));
        }
        let dragI = -1;
        host.addEventListener('dragstart', (ev) => {
          const row = ev.target.closest('.dpi-prio-row');
          if (!row) return;
          dragI = Number(row.dataset.i);
          row.classList.add('dragging');
          if (ev.dataTransfer) { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', String(dragI)); }
        });
        host.addEventListener('dragover', (ev) => {
          if (dragI < 0) return;
          ev.preventDefault();
          const row = ev.target.closest('.dpi-prio-row');
          host.querySelectorAll('.dpi-prio-row').forEach((r) => r.classList.remove('drag-over'));
          if (row && Number(row.dataset.i) !== dragI) row.classList.add('drag-over');
        });
        host.addEventListener('drop', (ev) => {
          if (dragI < 0) return;
          ev.preventDefault();
          const row = ev.target.closest('.dpi-prio-row');
          if (!row) return;
          const j = Number(row.dataset.i);
          if (j !== dragI) {
            const [t] = order.splice(dragI, 1);
            order.splice(j, 0, t);
          }
          dragI = -1;
          renderRows();
        });
        host.addEventListener('dragend', () => {
          dragI = -1;
          host.querySelectorAll('.dpi-prio-row').forEach((r) => r.classList.remove('dragging', 'drag-over'));
        });
        renderRows();
        const save = m.querySelector('#dpiPrioSave');
        save.onclick = async () => {
          save.disabled = true;
          try {
            await dpiSend('/admin/library/priority', 'PUT', { order });
            R.lib = null;
            UI.closeModal();
            say(L('优先级已保存，后台正在重算今天的流量', 'Priority saved; re-classifying today\'s traffic'));
            await Promise.all([loadLibrary(), loadRules()]);
            loadApps();
            loadDest();
          } catch (e) {
            save.disabled = false;
            say(errText(e), 'warn');
          }
        };
      } });
  }

  async function checkLibUpdates() {
    if (R.libBusyAll) return;
    R.libBusyAll = true;
    repaint();
    say(L('正在检查识别库更新…', 'Checking library updates…'));
    try {
      const res = await dpiSend('/admin/library/check', 'POST');
      const r = (res && res.result) || {};
      const checked = num(r.checked), updated = num(r.updated), failed = num(r.failed), delta = num(r.entryDelta);
      let msg, kind = 'ok';
      if (updated > 0) {
        msg = L('检查完成：', 'Checked: ') + checked + L(' 个库，', ' libs, ') + updated + L(' 个有更新', ' updated');
        if (delta !== 0) msg += L('（规则 ', ' (') + (delta > 0 ? '+' : '') + fmtN(delta) + L(' 条）', ' rules)');
      } else if (checked === 0) {
        msg = L('检查完成：没有需要更新的识别库', 'Checked: no libraries due for update');
      } else {
        msg = L('检查完成：', 'Checked: ') + checked + L(' 个库均无更新', ' libs, all up to date');
      }
      if (failed > 0) { msg += L('，', '; ') + failed + L(' 个失败', ' failed'); kind = 'warn'; }
      say(msg, kind);
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
      R.libCheckResult = { msg, kind, time: hh };
      R.lib = null;
      await Promise.all([loadLibrary(), loadRules()]);
      loadApps();
      loadDest();
    } catch (e) {
      say(errText(e), 'warn');
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
      R.libCheckResult = { msg: L('检查失败：', 'Check failed: ') + errText(e), kind: 'warn', time: hh };
    }
    R.libBusyAll = false;
    repaint();
  }

  async function toggleLibAuto() {
    const cur = !!(R.lib && R.lib.auto_update);
    try {
      await dpiSend('/admin/library/auto', 'PUT', { enabled: !cur });
      if (R.lib) R.lib.auto_update = !cur;
      say(!cur ? L('自动更新已开启', 'Auto update on') : L('自动更新已关闭，仅手动检查更新', 'Auto update off — manual check only'));
      repaint();
    } catch (e) { say(errText(e), 'warn'); }
  }

  function unknownCard() {
    const U = R.unknown || [];
    const sel = R.unknownSel;
    const { pages, cur, start, items: shown } = pageSlice(U, R.upage);
    const rows = shown.map((d) => `<div class="dpi-unk-row">
        <label class="dpi-chk"><input type="checkbox" data-unk="${esc(d.domain)}" ${sel.has(d.domain) ? 'checked' : ''}></label>
        <div class="dpi-cell"><b class="mono">${esc(d.domain)}</b><small>${esc(fmtB(d.bytes))} · ${d.hosts} ${esc(L('台终端', 'hosts'))}</small></div>
        ${canWrite() ? `<div class="dpi-unk-actions">
          <button class="dpi-unk-act" type="button" data-act="dpi-unk-classify" data-domain="${esc(d.domain)}" title="${esc(L('归类到应用', 'Classify'))}" aria-label="${esc(L('归类到应用', 'Classify'))}">${ic('check')}<span>${esc(L('归类', 'Classify'))}</span></button>
          <button class="dpi-unk-act icon danger" type="button" data-act="dpi-unk-ignore" data-domain="${esc(d.domain)}" title="${esc(L('忽略此域名', 'Ignore'))}" aria-label="${esc(L('忽略此域名', 'Ignore'))}">${ic('x')}</button>
        </div>` : ''}
      </div>`).join('');
    return `<section class="card"><div class="card-head"><div><h2 class="card-title">${esc(L('未识别域名', 'Unknown domains'))}</h2>
      <div class="card-sub">${esc(L('近 7 天 · 按流量排序 · 一键归类', 'Last 7 days · by traffic'))}</div></div>
      ${canWrite() && sel.size ? `<button class="btn tiny primary" type="button" data-act="dpi-unk-batch">${esc(L('归类所选', 'Classify selected') + ' (' + sel.size + ')')}</button>` : ''}</div>
      <div class="rail-body dpi-unk-list">${rows || `<div class="muted" style="padding:8px 0">${esc(L('没有未识别域名 — 识别覆盖良好', 'No unknown domains — good coverage'))}</div>`}</div>
      ${U.length ? `<div class="table-foot"><span>${footRange(start, shown.length, U.length, L('个域名', 'domains'))}</span>${pagerHtml(cur, pages, 'dpi-unk-page')}</div>` : ''}</section>`;
  }

  function testCard() {
    const t = R.testRes;
    const res = t ? `<div class="dpi-test ${t.app ? 'ok' : 'warn'}">
        <b>${esc(t.domain)}</b>
        <span>${t.app ? esc(L('识别为：', 'Matched: ') + (t.app.name || t.app.id) + ' · ' + (t.app.category_name || t.app.category || '')) : esc(L('未识别（不属于任何应用）', 'Unmatched'))}</span>
      </div>` : '';
    return `<section class="card"><div class="card-head"><div><h2 class="card-title">${esc(L('识别测试', 'Match test'))}</h2>
      <div class="card-sub">${esc(L('查看一个域名当前会被识别成什么', 'See what a domain matches'))}</div></div></div>
      <div class="rail-body dpi-form">
        <div class="dpi-btn-row dpi-test-row">
          <input id="dpiTestDomain" placeholder="v.qq.com" class="dpi-input">
          <button class="btn" type="button" data-act="dpi-test">${ic('search')}${esc(L('测试', 'Test'))}</button>
        </div>${res}</div></section>`;
  }

  function rulesKpis() {
    const RL = R.rules || [];
    const st = R.ruleStats;
    /* 顶部统计口径 = 全部生效规则（内置 + 识别库 + 自定义）；接口未就绪时回退到自定义规则 */
    const n = (k) => st ? num(st[k]) : RL.filter((r) => r.kind === k).length;
    const total = st ? num(st.total) : RL.length;
    return [
      kpi('filter', 'blue', L('规则总数', 'Rules'), esc(fmtN(total)), esc(L('内置 + 识别库 + 自定义', 'built-in + libraries + custom')), ''),
      kpi('dns', 'teal', L('域名规则', 'Domain rules'), esc(fmtN(n('domain'))), esc(L('按域名匹配', 'by domain')), ''),
      kpi('globe', 'violet', L('IP 段规则', 'CIDR rules'), esc(fmtN(n('cidr'))), esc(L('按网段匹配', 'by CIDR')), ''),
      kpi('conn', 'amber', L('端口规则', 'Port rules'), esc(fmtN(n('port'))), esc(L('按端口匹配', 'by port')), ''),
    ].join('');
  }

  function rulesHtml() {
    const err = R.err.dpiRules || R.err.dpiLib || '';
    const appTotal = R.meta && R.meta.apps ? R.meta.apps.length : 0;
    return `${pageHead('识别规则', 'Identification rules',
      [L('规则库共 ', 'Libraries provide ') + fmtN(appTotal) + L(' 个应用', ' apps'),
       R.rules ? R.rules.length + L(' 条自定义规则', ' custom rules') : ''],
      liveAction('dpiRules'))}
      ${err && !R.rules ? errCard(err, 'dpi-refresh') : ''}
      <div class="grid align-start dpi-rulegrid">
        <section class="kpis">${rulesKpis()}</section>
        <div class="span8 dpi-rulecol">${customCard()}${libCard()}</div>
        <div class="span4 rail">${prioCard()}${unknownCard()}${testCard()}</div>
      </div>`;
  }

  function pageHtml() {
    if (state.section === 'dpiPeople') return peopleHtml();
    if (state.section === 'dpiDestinations') return destHtml();
    if (state.section === 'dpiProxy') return proxyHtml();
    if (state.section === 'dpiRules') return rulesHtml();
    return appsHtml();
  }

  /* ---------- 应用选择器（规则 / 归类共用） ----------
     两种模式互斥，避免“搜索列表”和“新应用表单”同时出现分不清以哪个为准：
     · 选择已有应用：从内置识别库/自定义应用里挑一个，把域名归到它名下
     · 新建应用：给这批域名起一个自己的名字（名称 = 展示名，ID 自动生成可修改） */
  function pickerHtml() {
    return `<div class="dpi-fld"><span>${esc(L('归类应用', 'Target app'))}</span>
      <div id="dpiAppSel" class="dpi-app-sel"></div>
      <div class="dpi-ptabs" role="tablist">
        <button type="button" class="dpi-ptab on" id="dpiModePick" role="tab">${esc(L('选择已有应用', 'Pick existing'))}</button>
        <button type="button" class="dpi-ptab" id="dpiModeNew" role="tab">${esc(L('新建应用', 'New app'))}</button>
      </div>
      <div id="dpiPickPane" class="dpi-pick-pane">
        <label class="field">${ic('search')}<input id="dpiPickSearch" placeholder="${esc(L('搜索应用 id / 名称…', 'Search app id / name…'))}"></label>
        <div id="dpiAppList" class="dpi-app-list"></div>
      </div>
      <div id="dpiNewPane" class="dpi-pick-pane" hidden>
        <div class="dpi-app-new">
          <input id="dpiNewAppName" placeholder="${esc(L('应用名称（这批域名的名字）', 'App name (the label for these domains)'))}" maxlength="64">
          <input id="dpiNewAppId" placeholder="${esc(L('应用 ID（按名称自动生成，可修改）', 'App id (auto from name, editable)'))}" maxlength="48">
          <select id="dpiNewAppCat"></select>
          <p class="muted dpi-hint">${esc(L('归类后这批域名会作为新应用出现在“流量识别 / 应用排行”中。', 'Classified domains appear as a new app in Traffic identification.'))}</p>
        </div>
      </div>
    </div>`;
  }
  function bindPicker(m, st, refreshShare) {
    const list = m.querySelector('#dpiAppList');
    const sel = m.querySelector('#dpiAppSel');
    const q = m.querySelector('#dpiPickSearch');
    const tabPick = m.querySelector('#dpiModePick');
    const tabNew = m.querySelector('#dpiModeNew');
    const panePick = m.querySelector('#dpiPickPane');
    const paneNew = m.querySelector('#dpiNewPane');
    const newName = m.querySelector('#dpiNewAppName');
    const newId = m.querySelector('#dpiNewAppId');
    const catSel = m.querySelector('#dpiNewAppCat');
    const cats = (R.meta && R.meta.categories) || [];
    PageRuntime.patch(catSel, `<option value="">${esc(L('选择分类…', 'Category…'))}</option>` + cats.map((c) => `<option value="${esc(c.id)}">${esc(L(c.name || c.id, c.name_en || c.id))}</option>`).join(''));
    const picked = { id: st.app_id || '', name: st.app_name || '', cat: st.category || '' };
    let mode = st.isNew ? 'new' : 'pick';

    function applyState() {
      if (mode === 'new') {
        st.app_id = newId.value.trim();
        st.app_name = '';
        st.category = '';
      } else {
        st.app_id = picked.id;
        st.app_name = picked.name;
        st.category = picked.cat;
      }
      st.isNew = mode === 'new';
    }
    function renderSel() {
      if (mode === 'new') {
        PageRuntime.patch(sel, st.app_id
          ? `<span class="chip on">${appAvatar(st.app_id, newName.value || st.app_id, true)}${esc(L('将新建', 'New'))} <b>${esc(st.app_id)}</b></span>`
          : `<span class="muted">${esc(L('填写下方新应用信息', 'Fill the new-app form below'))}</span>`);
      } else if (picked.id) {
        PageRuntime.patch(sel, `<span class="chip on">${appAvatar(picked.id, picked.name, true)}${esc(picked.name || picked.id)} <b>${esc(picked.id)}</b></span>`);
      } else {
        PageRuntime.patch(sel, `<span class="muted">${esc(L('尚未选择应用', 'No app selected'))}</span>`);
      }
      if (refreshShare) refreshShare();
    }
    function renderList() {
      const s = (st.q || '').toLowerCase();
      const apps = ((R.meta && R.meta.apps) || []).filter((a) => !s || [a.id, a.name, a.name_en, a.category].join(' ').toLowerCase().indexOf(s) >= 0);
      const shown = apps.slice(0, 80);
      PageRuntime.patch(list, (shown.map((a) => `<button type="button" class="dpi-app-item ${mode === 'pick' && a.id === picked.id ? 'on' : ''}" data-pick="${esc(a.id)}" data-name="${esc(a.name || '')}" data-cat="${esc(a.category || '')}">
          ${appAvatar(a.id, a.name)}<span class="dpi-app-meta"><b>${esc(a.name || a.id)}</b><small>${esc(a.id)} · ${esc(a.category || '')}</small></span></button>`).join('')
        || `<div class="muted dpi-more">${esc(L('没有匹配的应用', 'No matching apps'))}</div>`)
        + (apps.length > 80 ? `<div class="muted dpi-more">… ${apps.length - 80} ${esc(L('个，请用搜索缩小范围', 'more, refine search'))}</div>` : ''));
    }
    function setMode(next) {
      mode = next;
      tabPick.classList.toggle('on', mode === 'pick');
      tabNew.classList.toggle('on', mode === 'new');
      panePick.hidden = mode !== 'pick';
      paneNew.hidden = mode !== 'new';
      applyState();
      renderSel();
      renderList();
      if (mode === 'new') newName.focus();
    }
    /* 名称 → ID：小写、非字母数字转下划线；用户手动改过 ID 后不再自动覆盖 */
    const slugify = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
    list.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pick]');
      if (!b) return;
      picked.id = b.dataset.pick; picked.name = b.dataset.name; picked.cat = b.dataset.cat;
      applyState(); renderList(); renderSel();
    });
    q.addEventListener('input', () => { st.q = q.value; renderList(); });
    tabPick.addEventListener('click', () => { if (mode !== 'pick') setMode('pick'); });
    tabNew.addEventListener('click', () => { if (mode !== 'new') setMode('new'); });
    newName.addEventListener('input', () => {
      if (!newId.dataset.touched) newId.value = slugify(newName.value);
      if (mode === 'new') { applyState(); renderSel(); }
    });
    newId.addEventListener('input', () => { newId.dataset.touched = '1'; if (mode === 'new') { applyState(); renderSel(); } });
    applyState();
    renderList(); renderSel();
  }
  function pickerPayload(st, m) {
    if (!st.app_id) throw new Error(L('请选择或新建一个应用', 'Pick or create an app'));
    const body = { app_id: st.app_id, share: !!st.share };
    if (st.isNew) {
      body.app_name = (m.querySelector('#dpiNewAppName').value || '').trim();
      body.category = m.querySelector('#dpiNewAppCat').value || '';
      if (!/^[a-z0-9_]{1,48}$/.test(st.app_id)) throw new Error(L('新应用 ID 只能包含小写字母、数字和下划线', 'New app id: lowercase letters, digits, underscore only'));
      if (!body.app_name) throw new Error(L('请填写新应用名称', 'New app name required'));
      if (!body.category) throw new Error(L('请选择新应用分类', 'New app category required'));
    }
    return body;
  }

  async function openRuleModal(rule, preset) {
    try { await ensureMeta(); } catch (e) { say(errText(e), 'warn'); return; }
    const st = {
      kind: rule ? rule.kind : 'domain', pattern: rule ? rule.pattern : '',
      app_id: rule ? rule.app_id : ((preset && preset.app_id) || ''),
      app_name: rule ? (rule.app_name || '') : ((preset && preset.app_name) || ''),
      category: rule ? (rule.category || '') : ((preset && preset.category) || ''),
      share: !!(rule && rule.share), isNew: false, q: '',
    };
    const kindOpts = Object.keys(KIND_LABEL).map((k) => `<option value="${k}" ${st.kind === k ? 'selected' : ''}>${esc(L(KIND_LABEL[k][0], KIND_LABEL[k][1]))}</option>`).join('');
    const body = `<div class="dpi-form">
      <label class="dpi-fld"><span>${esc(L('类型', 'Type'))}</span><select id="dpiRuleKind" ${rule ? 'disabled' : ''}>${kindOpts}</select></label>
      <label class="dpi-fld"><span>${esc(L('匹配内容', 'Pattern'))}</span><input id="dpiRulePattern" maxlength="255" value="${esc(st.pattern)}" ${rule ? 'disabled' : ''}
        placeholder="example.com / 10.0.0.0/8 / tcp/8080"></label>
      ${rule ? `<p class="muted dpi-hint">${esc(L('匹配内容不可修改；如需更换匹配内容请删除后重建。', 'Pattern is immutable; delete & recreate to change it.'))}</p>` : ''}
      ${pickerHtml()}
      <label class="dpi-check" id="dpiShareRow"><input type="checkbox" id="dpiShare" ${st.share ? 'checked' : ''}>${esc(L('命中域名贡献给社区共享库（仅内置应用）', 'Share matched domains with the community (built-in apps only)'))}</label>
    </div>`;
    const foot = `<button class="btn" data-close>${esc(L('取消', 'Cancel'))}</button>
      <button class="btn primary" id="dpiRuleSave">${esc(L('保存', 'Save'))}</button>`;
    UI.openModal({ title: rule ? L('编辑识别规则', 'Edit rule') : L('新增识别规则', 'Add rule'), body: body, foot: foot, onMount: (m) => {
      const shareRow = m.querySelector('#dpiShareRow');
      const shareBox = m.querySelector('#dpiShare');
      const refreshShare = () => {
        const hide = st.isNew;
        shareRow.style.display = hide ? 'none' : '';
        if (hide) shareBox.checked = false;
        st.share = !hide && shareBox.checked;
      };
      shareBox.addEventListener('change', () => { st.share = shareBox.checked; });
      bindPicker(m, st, refreshShare);
      m.querySelector('#dpiRuleSave').onclick = async () => {
        try {
          const body2 = pickerPayload(st, m);
          if (rule) {
            await dpiSend('/admin/rules/' + rule.id, 'PUT', body2);
          } else {
            const pattern = (m.querySelector('#dpiRulePattern').value || '').trim();
            const kind = m.querySelector('#dpiRuleKind').value;
            if (!pattern) throw new Error(L('请填写匹配内容', 'Pattern required'));
            body2.kind = kind; body2.pattern = pattern;
            await dpiSend('/admin/rules', 'POST', body2);
          }
          UI.closeModal(); say(L('规则已保存，立即生效', 'Rule saved & active'));
          R.lib = null;
          loadRules();
          await loadLibrary();
          loadApps();
          loadDest();
        } catch (e) { say(errText(e), 'warn'); }
      };
    } });
  }

  async function openClassifyModal(patterns) {
    try { await ensureMeta(); } catch (e) { say(errText(e), 'warn'); return; }
    const st = { app_id: '', app_name: '', category: '', share: false, isNew: false, q: '' };
    const body = `<div class="dpi-form">
      <div class="dpi-kv-title">${esc(L('归类域名', 'Domains to classify'))} (${patterns.length})</div>
      <div class="dpi-pat-list">${patterns.map((p) => `<span class="chip tiny mono">${esc(p)}</span>`).join('')}</div>
      ${pickerHtml()}
      <label class="dpi-check" id="dpiShareRow"><input type="checkbox" id="dpiShare">${esc(L('命中域名贡献给社区共享库（仅内置应用）', 'Share matched domains with the community (built-in apps only)'))}</label>
    </div>`;
    UI.openModal({ title: L('归类未识别域名', 'Classify unknown domains'), body: body, foot: `<button class="btn" data-close>${esc(L('取消', 'Cancel'))}</button><button class="btn primary" id="dpiClassifySave">${esc(L('归类', 'Classify'))}</button>`, onMount: (m) => {
        const shareRow = m.querySelector('#dpiShareRow');
        const shareBox = m.querySelector('#dpiShare');
        const refreshShare = () => {
          shareRow.style.display = st.isNew ? 'none' : '';
          if (st.isNew) shareBox.checked = false;
          st.share = !st.isNew && shareBox.checked;
        };
        shareBox.addEventListener('change', () => { st.share = shareBox.checked; });
        bindPicker(m, st, refreshShare);
        m.querySelector('#dpiClassifySave').onclick = async () => {
          try {
            const payload = pickerPayload(st, m);
            payload.patterns = patterns;
            await dpiSend('/admin/rules/classify', 'POST', payload);
            UI.closeModal(); say(L('已归类，历史流量将在后台重算', 'Classified; history recalculated in background'));
            R.unknownSel.clear(); R.lib = null; loadRules();
            await loadLibrary();
            loadApps();
            loadDest();
          } catch (e) { say(errText(e), 'warn'); }
        };
      } });
  }

  /* ---------- 识别库：新建 / 详情 / 启用 / 删除 ---------- */
  function libSourceById(id) {
    return ((R.lib && R.lib.sources) || []).find((x) => String(x.id) === String(id));
  }

  async function openLibNew() {
    const body = `<div class="dpi-form">
      <label class="dpi-fld"><span>${esc(L('链接', 'URL'))}</span>
        <input id="dpiLibUrl" maxlength="255" spellcheck="false" placeholder="https://github.com/v2fly/domain-list-community"></label>
      <label class="dpi-fld"><span>${esc(L('名称（可选）', 'Name (optional)'))}</span>
        <input id="dpiLibName" maxlength="40" placeholder="${esc(L('留空自动按来源命名', 'Auto from source'))}"></label>
      <p class="muted dpi-hint">${esc(L('支持 GitHub 仓库（自动打包下载全部列表文件）、raw 文件、dnsmasq-china-list、v2fly domain-list、ROS-DPI 规则库（apps.yaml / apps_v2fly.yaml）与纯域名列表；下载后自动解析并立即参与识别。', 'Supports GitHub repos (whole list bundled), raw files, dnsmasq-china-list, v2fly domain lists, ROS-DPI rule libraries (apps.yaml / apps_v2fly.yaml) and plain domain lists — parsed & applied right after download.'))}</p>
      <div class="chips dpi-lib-examples">
        <a class="chip tiny" href="https://github.com/BackspaceM/ros-center-rules" target="_blank" rel="noopener noreferrer">BackspaceM/ros-center-rules</a>
      </div>
      <div id="dpiLibAddMsg" class="muted dpi-hint"></div>
    </div>`;
    UI.openModal({ title: L('新建识别库', 'New library'), body: body, foot: `<button class="btn" data-close>${esc(L('取消', 'Cancel'))}</button>
       <button class="btn primary" id="dpiLibCreate">${esc(L('下载并应用', 'Download & apply'))}</button>`, onMount: (m) => {
        const urlIn = m.querySelector('#dpiLibUrl');
        const msg = m.querySelector('#dpiLibAddMsg');
        const btn = m.querySelector('#dpiLibCreate');
        btn.onclick = async () => {
          const url = urlIn.value.trim();
          const name = m.querySelector('#dpiLibName').value.trim();
          if (!/^https?:\/\//i.test(url)) { say(L('请粘贴 http(s) 链接', 'Paste an http(s) URL'), 'warn'); return; }
          btn.disabled = true;
          btn.textContent = L('下载中…', 'Downloading…');
          msg.textContent = L('正在下载并解析，仓库较大时需要一点时间…', 'Downloading & parsing; large repos may take a while…');
          try {
            const res = await dpiSend('/admin/library', 'POST', { url, name });
            if (res && res.ok) {
              UI.closeModal();
              say(res.message || L('识别库已创建并生效', 'Library created & active'));
              R.lib = null;
              await loadLibrary();
              loadApps();
              loadDest();
              loadRules();
            } else {
              btn.disabled = false;
              btn.textContent = L('重试', 'Retry');
              msg.textContent = (res && res.message) || L('下载失败', 'Download failed');
              say((res && res.message) || L('下载失败', 'Download failed'), 'warn');
              loadLibrary();
            }
          } catch (e) {
            btn.disabled = false;
            btn.textContent = L('重试', 'Retry');
            msg.textContent = errText(e);
            say(errText(e), 'warn');
          }
        };
        urlIn.focus();
      } });
  }

  function openLibMenu(id, anchor) {
    const s = libSourceById(id);
    if (!s || !window.UI || !UI.openMenu) return;
    UI.openMenu(anchor, [
      { label: L('详情', 'Details'), icon: 'i-log', action: () => openLibDetail(s.id) },
      { label: L('下载源', 'Source URL'), icon: 'i-gear', action: () => openLibSource(s.id) },
      { label: L('优先级', 'Priority'), icon: 'i-sliders', action: () => openPrioModal() },
      { label: s.local ? L('重新读取本地文件', 'Re-read local file') : L('重新下载', 'Re-download'), icon: 'i-refresh', action: () => refreshLib(s.id) },
      { label: s.enabled ? L('停用', 'Disable') : L('启用', 'Enable'), icon: 'i-check', action: () => toggleLib(s.id, !s.enabled) },
      { sep: true },
      { label: L('删除识别库', 'Delete library'), icon: 'i-trash', danger: true, action: () => deleteLib(s.id) },
    ], { head: `<div class="ui-menu-head"><b>${esc(s.name)}</b><small>${esc(fmtN(s.entries) + L(' 条规则 · ', ' rules · ') + fmtN(s.apps) + L(' 个应用', ' apps'))}</small></div>` });
  }

  function openLibSource(id) {
    const s = libSourceById(id);
    if (!s) return;
    const body = `<div class="dpi-form">
      <p class="muted dpi-hint">${esc(L('修改后保存并重新下载即可生效。', 'Save and re-download to apply.'))}</p>
      <label class="dpi-fld"><span>${esc(L('下载源地址', 'Source URL'))}</span><input id="dpiLibSrcUrl" type="url" spellcheck="false" placeholder="https://github.com/owner/repo" value="${esc(s.url || '')}"></label>
      <label class="dpi-fld"><span>${esc(L('名称', 'Name'))}</span><input id="dpiLibSrcName" value="${esc(s.name || '')}"></label>
    </div>`;
    UI.openModal({ title: L('识别库下载源', 'Library source') + ' · ' + s.name, body: body, foot: `<button class="btn" data-close>${esc(L('取消', 'Cancel'))}</button>
       <button class="btn primary" id="dpiLibSrcSave">${esc(L('保存并下载', 'Save & download'))}</button>`, onMount: (m) => {
        m.querySelector('#dpiLibSrcSave').onclick = async () => {
          const url = m.querySelector('#dpiLibSrcUrl').value.trim();
          const name = m.querySelector('#dpiLibSrcName').value.trim();
          if (!/^https?:\/\//i.test(url)) { say(L('请粘贴 http(s) 链接', 'Paste an http(s) URL'), 'warn'); return; }
          try {
            const res = await dpiSend('/admin/library/' + id, 'PUT', { url, name });
            UI.closeModal();
            say(res && res.message ? res.message : L('下载源已保存', 'Source saved'), 'ok');
            R.lib = null;
            await loadLibrary();
            refreshLib(id);
          } catch (e) { say(errText(e), 'warn'); }
        };
      } });
  }

  function openLibDetail(id) {
    const s = libSourceById(id);
    if (!s) return;
    const kv = [
      [L('链接', 'URL'), `<span class="mono dpi-break">${esc(s.url)}</span>`],
      [L('格式', 'Format'), esc(s.fmt || '—')],
      [L('条目', 'Entries'), esc(fmtN(s.entries))],
      [L('应用', 'Apps'), esc(fmtN(s.apps))],
      [L('文件大小', 'Size'), esc(s.bytes ? fmtB(s.bytes) : '—')],
      [L('最近更新', 'Updated'), esc(s.updated ? relTime(s.updated * 1000) : '—')],
      [L('状态', 'Status'), s.enabled
        ? `<span class="badge allow">${esc(L('已启用', 'Enabled'))}</span>`
        : `<span class="badge neutral">${esc(L('已停用', 'Disabled'))}</span>`],
    ];
    if (s.error) kv.push([L('错误', 'Error'), `<span class="badge warn">${esc(s.error)}</span>`]);
    kv.push([L('源文件', 'Source file'), s.file_missing
      ? `<span class="badge warn">${esc(L('缺失（宿主机已删除）', 'Missing (deleted on host)'))}</span> <span class="mono">${esc(s.file || '')}</span>`
      : `<span class="mono">${esc(s.file || 'data/libraries/')}</span>`]);
    const body = `<div class="dpi-form">${kv.map(([k, v]) => `<div class="kv"><span>${esc(k)}</span><b>${v}</b></div>`).join('')}
      <p class="muted dpi-hint">${esc(L('下载的源文件保存在 ', 'Downloaded sources live under ') + (s.file || 'data/libraries/') + L('；重新下载会覆盖该库的识别条目。', '; re-download replaces this library\'s entries.'))}</p>
    </div>`;
    const foot = [
      canWrite() ? `<button class="btn" data-ope="refresh">${ic('refresh')}${esc(L('重新下载', 'Re-download'))}</button>` : '',
      canWrite() ? `<button class="btn danger" data-ope="del">${ic('trash')}${esc(L('删除', 'Delete'))}</button>` : '',
      `<button class="btn" data-close>${esc(L('关闭', 'Close'))}</button>`,
    ].join('');
    UI.openModal({ title: L('识别库详情', 'Library details') + ' · ' + s.name, body: body, foot: foot, onMount: (m) => {
      const rf = m.querySelector('[data-ope="refresh"]');
      if (rf) rf.onclick = () => { UI.closeModal(); refreshLib(s.id); };
      const dl = m.querySelector('[data-ope="del"]');
      if (dl) dl.onclick = () => { UI.closeModal(); deleteLib(s.id); };
    } });
  }

  async function refreshLib(id) {
    R.libBusy[id] = L('下载中', 'Downloading');
    maybeRepaint();
    try {
      const res = await dpiSend('/admin/library/' + id + '/refresh', 'POST');
      R.lib = null;
      if (res && res.ok) say(res.message || L('识别库已重新下载并生效', 'Library re-downloaded & active'));
      else say((res && res.message) || L('下载失败', 'Download failed'), 'warn');
    } catch (e) {
      R.lib = null;
      say(errText(e), 'warn');
    }
    delete R.libBusy[id];
    await loadLibrary();
    loadApps();
    loadDest();
    loadRules();
  }

  async function toggleLib(id, on) {
    const s = libSourceById(id);
    if (s) s.enabled = on;
    maybeRepaint();
    try {
      await dpiSend('/admin/library/' + id, 'PUT', { enabled: on });
      say(on ? L('识别库已启用', 'Library enabled') : L('识别库已停用', 'Library disabled'));
      R.lib = null;
      await loadLibrary();
      loadApps();
      loadDest();
      loadRules();
    } catch (e) {
      say(errText(e), 'warn');
      R.lib = null;
      loadLibrary();
    }
  }

  function deleteLib(id) {
    const s = libSourceById(id);
    confirmModal(L('删除识别库', 'Delete library'),
      esc(L('删除后该库的识别条目立即失效，历史流量会在后台重新识别：', 'This library\'s entries stop matching immediately; history is reclassified in the background: ')) +
      '<b class="mono">' + esc(s ? s.name : id) + '</b>', true, async () => {
        try {
          await dpiSend('/admin/library/' + id, 'DELETE');
          say(L('识别库已删除', 'Library deleted'));
          R.lib = null;
          await loadLibrary();
          loadApps();
          loadDest();
          loadRules();
        } catch (e) { say(errText(e), 'warn'); }
      });
  }

  /* ---------- 重绘 ---------- */
  function paint() {
    const c = $('content');
    if (!c) return;
    if (!onPage()) return;
    // 地图节点跨重绘复用，避免动画每次刷新从头播放
    const oldMap = c.querySelector('#dpiMapLive');
    c.className = 'content dash pg-dpi pg-' + state.section;
    PageRuntime.patch(c, pageHtml());
    const newMap = c.querySelector('#dpiMapLive');
    if (oldMap && newMap && oldMap.dataset.struct === newMap.dataset.struct) {
      newMap.replaceWith(oldMap);
    }
    bindInputs();
    const wrap = c.querySelector('#dpiMapLive');
    if (wrap && R.dest) {
      applyMapLive(wrap, R.dest);
      bindMapTip(wrap);
      // 必须在插入/重挂载后的下一帧再重建动画，同 tick 重建会被 Chromium 忽略
      const w = wrap;
      requestAnimationFrame(() => { if (w.isConnected) hydrateMapAnims(w); });
    }
  }
  function repaint() {
    // 弹窗交互期间禁止重建页面 DOM（避免滚轮/轮询导致弹窗背后闪一下）。
    if (modalOpen()) return;
    if (onPage()) paint();
  }
  /* 数据加载完成后的重绘入口：能立即重绘就重绘；被弹窗/suspendRepaint 挡住时
     记下 pending，等下一次可重绘时机（轮询 / 页面重新可见 / 切页）补上，
     避免"数据已到却停在加载中，要等手动刷新才显示"。 */
  function maybeRepaint() {
    if (mayRepaint()) { repaint(); R.pendingRepaint = false; }
    else if (onPage()) R.pendingRepaint = true;
  }
  function flushRepaint() {
    if (R.pendingRepaint && mayRepaint()) { R.pendingRepaint = false; repaint(); }
  }

  function bindInputs() {
    const as = $('dpiAppSearch');
    if (as) {
      as.value = R.aq;
      as.oninput = () => { R.aq = as.value; R.apage = 1; const host = $('dpiAppsTable'); if (host) PageRuntime.patch(host, appsTableHtml()); };
    }
    const rs = $('dpiRuleSearch');
    if (rs) {
      rs.value = R.rq;
      rs.oninput = () => {
        R.rq = rs.value;
        R.rpage = 1;
        clearTimeout(R.rqTimer);
        R.rqTimer = setTimeout(() => {
          R.focus = 'dpiRuleSearch';
          const host = $('dpiRulesTable');
          if (host) PageRuntime.patch(host, customRulesTableHtml());
        }, 300);
      };
      if (R.focus === 'dpiRuleSearch') {
        R.focus = '';
        rs.focus();
        try { rs.setSelectionRange(rs.value.length, rs.value.length); } catch (e) { /* ignore */ }
      }
    }
    const ra = $('dpiRuleAppSearch');
    if (ra) {
      ra.value = R.rq2;
      ra.oninput = () => {
        R.rq2 = ra.value;
        R.rpage = 1;
        clearTimeout(R.rqTimer);
        R.rqTimer = setTimeout(() => {
          R.focus = 'dpiRuleAppSearch';
          const host = $('dpiRulesTable');
          if (host) PageRuntime.patch(host, customRulesTableHtml());
        }, 300);
      };
      if (R.focus === 'dpiRuleAppSearch') {
        R.focus = '';
        ra.focus();
        try { ra.setSelectionRange(ra.value.length, ra.value.length); } catch (e) { /* ignore */ }
      }
    }
    const ds = $('dpiDestSearch');
    if (ds) {
      ds.value = R.dq;
      ds.oninput = () => {
        R.dq = ds.value;
        clearTimeout(R.dqTimer);
        R.dqTimer = setTimeout(() => { R.focus = 'dpiDestSearch'; R.dpage = 1; loadDest(); }, 450);
      };
      if (R.focus === 'dpiDestSearch') {
        R.focus = '';
        ds.focus();
        try { ds.setSelectionRange(ds.value.length, ds.value.length); } catch (e) { /* ignore */ }
      }
    }
    const dm = $('dpiMerge');
    if (dm) dm.onchange = () => { R.dmerge = dm.checked; R.dpage = 1; loadDest(); };
  }

  /* ---------- 事件 ---------- */
  function onClick(e) {
    const el = e.target.closest('[data-act]');
    if (!el || SECTIONS.indexOf(state.section) < 0) return;
    const a = el.dataset.act;
    if (a === 'dpi-refresh') {
      R.settings = null;
      R.settingsErr = '';
      clearDpi();  /* 手动重试：立即失效共享缓存，强制拉新数据 */
      loadCurrent();
      return;
    }
    if (a === 'dpi-set-tab') {
      const card = el.closest('.pg-set-card');
      const tabName = el.dataset.tab || 'time';
      R.setTab = tabName;
      if (card) {
        card.querySelectorAll('.panel-tab').forEach((b) => {
          const on = b === el;
          b.classList.toggle('on', on);
          b.setAttribute('aria-selected', String(on));
        });
        card.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('on', p.dataset.panel === tabName));
      }
      return;
    }
    if (a === 'dpi-win-edit') { openDayWindowEdit(el.dataset.day); return; }
    if (a === 'dpi-study-win-edit') { openStudyDayEdit(el.dataset.day); return; }
    if (a === 'dpi-night-edit') { openNightEdit(); return; }
    if (a === 'dpi-limit-edit') { openLimitEdit(el.dataset.key); return; }
    if (a === 'dpi-th-edit') { openThresholdEdit(el.dataset.id); return; }
    if (a === 'dpi-scenario') {
      const val = el.dataset.scenario;
      const cur = isHome() ? 'home' : 'enterprise';
      if (val === cur) return;
      (async () => {
        try {
          await dpiSend('/admin/settings', 'PUT', { scenario: val });
          R.settings = null;
          R.people = null;
          // 通知类别按场景过滤：让 webUI 设置页下次进入时强制重拉 /api/notify
          window.__notifySceneDirty = true;
          say(L('已切换到', 'Switched to') + (val === 'home' ? L('家庭场景', 'Home') : L('企业场景', 'Enterprise')));
          await loadPeople();
        } catch (e) { say(errText(e), 'warn'); }
      })();
      return;
    }
    if (a === 'dpi-range') {
      if (R.range === el.dataset.range) return;
      R.range = el.dataset.range;
      R.apage = 1; R.ppage = 1; R.dpage = 1; R.rypage = 1; R.upage = 1;
      R.loadedAt[state.section] = 0;
      repaint();
      loadCurrent();
      return;
    }
    if (a === 'dpi-copy') {
      const ids = String(el.dataset.target || '').split(',');
      const t = ids.map((id) => { const n = $(id); return n ? n.textContent : ''; }).filter(Boolean).join('\n\n');
      if (t) copyText(t);
      return;
    }
    if (a === 'dpi-acat') { R.acat = el.dataset.cat || 'all'; R.apage = 1; repaint(); return; }
    if (a === 'dpi-app') { openAppDetail(el.dataset.id); return; }
    if (a === 'dpi-app-icon-clear') { clearAppIcon(el.dataset.app); return; }
    if (a === 'dpi-app-icon') { pickAppIcon(el.dataset.app); return; }
    if (a === 'dpi-person') {
      if (e.target.closest('[data-act="dpi-person-avatar"]')) return;
      openPersonDetail(el.dataset.id); return;
    }
    if (a === 'dpi-person-avatar') {
      e.stopPropagation();
      // 从详情弹窗 data-name 或成员列表按 id 取名字
      let name = el.dataset.name || '';
      if (!name) {
        const P = R.people;
        const p = P && (P.people || []).find((x) => String(x.id) === String(el.dataset.id));
        name = p ? p.name : '';
      }
      pickPersonAvatar(el.dataset.id, name);
      return;
    }
    if (a === 'dpi-person-add') { openPersonEdit(null); return; }
    if (a === 'dpi-ptab') { R.ptab = el.dataset.tab === 'group' ? 'group' : 'member'; repaint(); return; }
    if (a === 'dpi-dept-add') { openDeptEdit(null); return; }
    if (a === 'dpi-dept-edit') { openDeptEdit(el.dataset.id); return; }
    if (a === 'dpi-bind') { openBind(el.dataset.host, el.dataset.name); return; }
    if (a === 'dpi-dkind') { R.dkind = el.dataset.kind; R.dpage = 1; loadDest(); return; }
    if (a === 'dpi-dest-row') { openDestHosts(el.dataset.dest, el.dataset.merge === '1'); return; }
    if (a === 'dpi-map-cc') {
      const cc = String(el.dataset.cc || '').toUpperCase();
      R.dcc = R.dcc === cc ? '' : cc;
      R.dpage = 1;
      repaint();
      return;
    }
    if (a === 'dpi-dcc-clear') { R.dcc = ''; R.dpage = 1; repaint(); return; }
    if (a === 'dpi-proxy-save') { saveProxySettings(); return; }
    if (a === 'dpi-proxy-test') { testProxy(); return; }
    if (a === 'dpi-proxy-guide') { openProxyGuide(); return; }
    if (a === 'dpi-rkind') {
      R.rkind = el.dataset.kind || 'all';
      R.rpage = 1;
      repaint();
      return;
    }
    if (a === 'dpi-rpage') { R.rpage = Math.max(1, Number(el.dataset.page) || 1); repaint(); return; }
    if (a === 'dpi-lib-check') { checkLibUpdates(); return; }
    if (a === 'dpi-asn-download') { downloadAsn(); return; }
    if (a === 'dpi-asn-source') { openAsnSource(); return; }
    if (a === 'dpi-asn-more') { openAsnMenu(el); return; }
    if (a === 'dpi-lib-auto') { toggleLibAuto(); return; }
    if (a === 'dpi-prio-edit') { openPrioModal(); return; }
    if (a === 'dpi-apps-page') { R.apage = Math.max(1, Number(el.dataset.page) || 1); repaint(); return; }
    if (a === 'dpi-people-page') { R.ppage = Math.max(1, Number(el.dataset.page) || 1); repaint(); return; }
    if (a === 'dpi-dest-page') { R.dpage = Math.max(1, Number(el.dataset.page) || 1); repaint(); return; }
    if (a === 'dpi-proxy-page') { R.rypage = Math.max(1, Number(el.dataset.page) || 1); repaint(); return; }
    if (a === 'dpi-unk-page') { R.upage = Math.max(1, Number(el.dataset.page) || 1); repaint(); return; }
    if (a === 'dpi-rule-add') { openRuleModal(null); return; }
    if (a === 'dpi-rule-row') {
      const r = (R.rules || []).find((x) => String(x.id) === String(el.dataset.id));
      if (r) openRuleModal(r);
      return;
    }
    if (a === 'dpi-rule-more') { openRuleMenu(el.dataset.id, el); return; }
    if (a === 'dpi-reclass') {
      confirmModal(L('重算历史分类', 'Reclassify history'), esc(L('按当前识别库与规则重算历史流量归属，可能需要一些时间。', 'Recalculate historical traffic with current rules. May take a while.')), false, async () => {
        try { await dpiSend('/admin/rules/reclassify', 'POST'); say(L('已开始重算历史分类', 'Reclassification started')); }
        catch (e) { say(errText(e), 'warn'); }
      });
      return;
    }
    if (a === 'dpi-lib-add') { openLibNew(); return; }
    if (a === 'dpi-lib-toggle') {
      const s = libSourceById(el.dataset.id);
      if (s) toggleLib(s.id, !s.enabled);
      return;
    }
    if (a === 'dpi-lib-more') { openLibMenu(el.dataset.id, el); return; }
    if (a === 'dpi-unk-classify') { openClassifyModal([el.dataset.domain]); return; }
    if (a === 'dpi-unk-batch') {
      const pats = Array.from(R.unknownSel);
      if (pats.length) openClassifyModal(pats);
      return;
    }
    if (a === 'dpi-unk-ignore') {
      const d = el.dataset.domain;
      confirmModal(L('忽略域名', 'Ignore domain'), esc(L('忽略后该域名不再出现在“未识别”列表：', 'Hide from unknown list: ') + d), false, async () => {
        try { await dpiSend('/admin/rules/ignore', 'POST', { patterns: [d] }); say(L('已忽略', 'Ignored')); R.unknownSel.delete(d); loadRules(); }
        catch (e) { say(errText(e), 'warn'); }
      });
      return;
    }
    if (a === 'dpi-test') {
      const inp = $('dpiTestDomain');
      const d = inp ? inp.value.trim() : '';
      if (!d) return;
      dpiGet('/admin/rules/test?domain=' + encodeURIComponent(d))
        .then((res) => { R.testRes = res; repaint(); })
        .catch((e) => say(errText(e), 'warn'));
      return;
    }
  }

  /* 勾选事件（委托）：未识别域名 */
  function onChange(e) {
    if (!onPage()) return;
    const t = e.target;
    const cb = t.closest && t.closest('[data-unk]');
    if (!cb) return;
    if (cb.checked) R.unknownSel.add(cb.dataset.unk); else R.unknownSel.delete(cb.dataset.unk);
    repaint();
  }

  async function loadRulesPage() {
    R.suspendRepaint = true;
    try {
      await Promise.all([loadRules(), R.lib ? null : loadLibrary()]);
      R.loadedAt.dpiRules = Date.now();
    } finally {
      R.suspendRepaint = false;
    }
    maybeRepaint();
  }

  function loadCurrent() {
    if (state.section === 'dpiPeople') return loadPeople();
    if (state.section === 'dpiDestinations') return loadDest();
    if (state.section === 'dpiProxy') return loadProxy();
    if (state.section === 'dpiRules') return loadRulesPage();
    return loadApps();
  }

  /* 打开 DPI 页面时补一次自动接入（连接设备成功后 app.js 也会触发，二者靠 window.__dpiAutoSetupDone 去重） */
  function ensureRouterSetup() {
    if (typeof window.autoRouterSetup === 'function') window.autoRouterSetup();
  }

  function enter() {
    R.section = state.section;
    R.pendingRepaint = false; // 立即 paint 一次，之前的 pending 已无意义
    paint();
    // 设置与重统计并行预取；自动接入延后到首屏完成后再触发，避免抢 RouterOS/SQLite 资源
    ensureSettings();
    Promise.resolve(loadCurrent()).finally(() => ensureRouterSetup());
    // 应用图标映射单独拉取，加载完成后原地重绘让头像切到图片
    ensureAppIcons().then(() => { if (onPage() && SECTIONS.indexOf(state.section) >= 0) maybeRepaint(); });
  }

  function install() {
    if (window.__dpiInsightInstalled) return;
    window.__dpiInsightInstalled = true;
    const content = $('content');
    if (content) {
      content.addEventListener('click', onClick);
      content.addEventListener('change', onChange);
    }
    if (typeof window.renderPage === 'function') {
      const orig = window.renderPage;
      window.renderPage = function () {
        const r = orig.apply(this, arguments);
        if (SECTIONS.indexOf(state.section) >= 0) enter();
        return r;
      };
    }
    if (SECTIONS.indexOf(state.section) >= 0) enter();
    /* 保持 3s 轮询 + 1.2s TTL，不拉长：用户注重数据新鲜度。
       减负已由后端响应缓存承担（落库即失效 + 30s TTL 兜底），前端命中时零后端查询开销。
       实时速率另走 /api/ip-rates（1.5s），不受此处影响。 */
    window.PageRuntime.register({
      id: 'dpiInsight',
      poll: { interval: 3000, run: () => {
        if (!onPage()) return;
        // 先把之前被弹窗/焦点挡住的数据更新补绘出来，不受下面的 activeElement 守卫影响。
        flushRepaint();
        if (modalOpen()) return;
        // 仅当焦点在输入控件时暂停，避免点过按钮/标签后永久停止刷新
        if (document.activeElement && document.activeElement.closest &&
            document.activeElement.closest('.pg-dpi input, .pg-dpi textarea, .pg-dpi select, .pg-dpi [contenteditable="true"]')) return;
        loadCurrent();
      } }
    });
    // 页面从后台切回可见时补一次：后台期间到达的数据常被 document.hidden 挡住未重绘。
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) flushRepaint();
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install); else install();
})();
