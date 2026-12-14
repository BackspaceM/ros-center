'use strict';
/* ============================================================
   Shell v2 · 主路由切换 / 通知 / 账户 / 外观 / 侧栏收起
   与设计稿一致：所有操作都在顶栏就地完成，不再跳设置页
   ============================================================ */
(function () {
  const $ = (id) => document.getElementById(id);
  const icon = (name, cls) => `<svg class="i${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#${name}"/></svg>`;
  const modeLabel = (m) => m === 'light' ? L('浅色', 'Light') : m === 'dark' ? L('深色', 'Dark') : L('跟随系统', 'System');
  const statusOf = (d) => (d && d.status) || {};
  const isLive = (s) => !!(s.connected || s.mode === 'live');
  const isDemo = (s) => s.mode === 'demo' || !!s.forceDemo;
  const isOff = (s) => !!s && (s.enabled === false || s.mode === 'disabled');

  /* ---------- 外观设置（调色板按钮 + 锚定面板 / 移动端底部抽屉） ---------- */
  let themePanel = null, themeScrim = null;

  window.__paintModeBtn = function () {
    const mb = $('modeBtn');
    if (!mb) return;
    mb.innerHTML = icon('i-palette');
    mb.dataset.mode = mode;
    mb.title = L('外观设置', 'Appearance');
  };

  function setMode(m) {
    mode = m;
    applyTheme();
    if (typeof window.__paintModeBtn === 'function') window.__paintModeBtn();
    syncThemePanel();
    toast(L('外观', 'Appearance') + ': ' + modeLabel(m), 'ok');
    if (state.section === 'dashboard' && typeof renderDashboard === 'function') renderDashboard();
  }
  function densityMode() { return document.body.classList.contains('ui-compact') ? 'compact' : 'comfort'; }
  function setDensity(v, silent) {
    const compact = v === 'compact';
    document.body.classList.toggle('ui-compact', compact);
    try { localStorage.setItem('ros-density', compact ? 'compact' : 'comfort'); } catch (e) { /* ignore */ }
    syncThemePanel();
    if (!silent) toast(L('布局密度', 'Density') + ': ' + (compact ? L('紧凑', 'Compact') : L('舒适', 'Comfort')), 'ok');
  }
  function setPalette(id) {
    if (!THEMES.includes(id)) return;
    theme = id;
    applyTheme();
    syncThemePanel();
    toast(L('配色', 'Palette') + ': ' + (t('theme_' + id) || id), 'ok');
    if (state.section === 'dashboard' && typeof renderDashboard === 'function') renderDashboard();
    if (state.section === 'topology' && typeof renderTopology === 'function') { try { renderTopology(); } catch (e) { /* ignore */ } }
  }
  function resetTheme() {
    theme = 'default'; mode = 'system';
    applyTheme();
    setDensity('comfort', true);
    if (typeof window.__paintModeBtn === 'function') window.__paintModeBtn();
    syncThemePanel();
    toast(L('已恢复默认外观', 'Appearance reset'), 'ok');
    if (state.section === 'dashboard' && typeof renderDashboard === 'function') renderDashboard();
  }

  /* 配色微缩预览色板（取现有 styles.css 的主题色） */
  const PREVIEW_COLORS = {
    default: ['#2563eb', '#eef2ff', '#2563eb'],
    ocean: ['#1f8fbf', '#e6f6fb', '#1f8fbf'], aurora: ['#9b7cff', '#2ab8e0', '#8b5cf6'],
    sakura: ['#d9668f', '#ffe6ee', '#d9668f'], forest: ['#2f8f5b', '#e8f6ee', '#2f8f5b'],
    amber: ['#d9851c', '#fff3e0', '#d9851c'], violet: ['#6d5ce0', '#efeaff', '#6d5ce0'],
    coffee: ['#a9773f', '#f5ece2', '#a9773f'], mint: ['#1f9e8f', '#e3f8f4', '#1f9e8f'],
    mono: ['#4a4a4a', '#ececec', '#4a4a4a'], glass: ['#2f6ae8', '#dfe8ff', '#7c5cff'],
    porcelain: ['#1a4f9c', '#f4f7fc', '#1a4f9c'], liquid: ['#2f6ae8', '#8b5cf6', '#2f6ae8'],
  };

  function renderThemePanel() {
    if (themePanel) return themePanel;
    const modes = [['system', L('跟随系统', 'Auto')], ['light', L('浅色', 'Light')], ['dark', L('深色', 'Dark')]];
    const cards = THEMES.map((id) => {
      const c = PREVIEW_COLORS[id] || ['#2563eb', '#eef2ff', '#2563eb'];
      return `<button type="button" class="theme-card" data-theme="${id}" aria-pressed="false" title="${esc(t('theme_' + id) || id)}">
        <span class="theme-preview" aria-hidden="true" style="--pv-p:${c[0]};--pv-bg:${c[1]};--pv-a:${c[2]}">
          <i class="pv-side"></i><i class="pv-main"><i class="pv-bar"></i><i class="pv-row"><i class="pv-tile"></i><i class="pv-chart"></i></i></i>
        </span>
        <span class="theme-name">${esc(t('theme_' + id) || id)}</span>
        ${icon('i-check', 'theme-check')}
      </button>`;
    }).join('');
    themeScrim = document.createElement('div');
    themeScrim.className = 'theme-scrim';
    themePanel = document.createElement('div');
    themePanel.className = 'theme-panel';
    themePanel.setAttribute('role', 'dialog');
    themePanel.setAttribute('aria-label', L('外观设置', 'Appearance'));
    themePanel.innerHTML = `
      <div class="tp-head">
        <div><b>${L('外观设置', 'Appearance')}</b><span>${L('配色主题 · 明暗模式 · 布局密度', 'Palette, color mode, density')}</span></div>
        <button type="button" class="icon-btn tp-close" data-theme-close aria-label="${L('关闭面板', 'Close panel')}">${icon('i-x')}</button>
      </div>
      <div class="tp-section">
        <div class="tp-label">${L('明暗模式', 'Color mode')}</div>
        <div class="theme-mode-seg" role="group" aria-label="${L('明暗模式', 'Color mode')}">
          ${modes.map(([v, n]) => `<button type="button" data-mode="${v}">${n}</button>`).join('')}
        </div>
      </div>
      <div class="tp-section">
        <div class="tp-label">${L('布局密度', 'Layout density')} <em>${L('全站生效', 'Applies everywhere')}</em></div>
        <div class="theme-mode-seg" role="group" aria-label="${L('布局密度', 'Layout density')}">
          <button type="button" data-density="comfort">${L('舒适', 'Comfortable')}</button>
          <button type="button" data-density="compact">${L('紧凑', 'Compact')}</button>
        </div>
      </div>
      <div class="tp-section">
        <div class="tp-label">${L('配色主题', 'Palette')} <em>${THEMES.length} ${L('套', 'themes')}</em></div>
        <div class="theme-grid">${cards}</div>
      </div>
      <div class="tp-foot">
        <button type="button" class="btn ghost tp-reset" data-theme-reset>${L('恢复默认', 'Reset')}</button>
        <span>${L('设置已自动保存', 'Saved automatically')}</span>
      </div>`;
    document.body.append(themeScrim, themePanel);
    themeScrim.addEventListener('click', () => closeThemePanel());
    themePanel.addEventListener('click', (e) => {
      if (e.target.closest('[data-theme-close]')) { closeThemePanel(); return; }
      const modeBtn = e.target.closest('.theme-mode-seg [data-mode]');
      if (modeBtn) { setMode(modeBtn.dataset.mode); return; }
      const densityBtn = e.target.closest('[data-density]');
      if (densityBtn) { setDensity(densityBtn.dataset.density); return; }
      const card = e.target.closest('.theme-card');
      if (card) { setPalette(card.dataset.theme); return; }
      if (e.target.closest('[data-theme-reset]')) { resetTheme(); return; }
    });
    return themePanel;
  }

  function syncThemePanel() {
    if (!themePanel) return;
    themePanel.querySelectorAll('.theme-mode-seg [data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    themePanel.querySelectorAll('[data-density]').forEach((b) => b.classList.toggle('active', b.dataset.density === densityMode()));
    themePanel.querySelectorAll('.theme-card').forEach((c) => {
      const on = c.dataset.theme === theme;
      c.classList.toggle('selected', on);
      c.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function positionThemePanel() {
    if (!themePanel) return;
    const mb = $('modeBtn');
    if (!mb) return;
    const b = mb.getBoundingClientRect();
    themePanel.style.setProperty('--anchor-top', Math.round(b.bottom + 10) + 'px');
    themePanel.style.setProperty('--anchor-right', Math.round(Math.max(12, window.innerWidth - b.right)) + 'px');
  }

  function openThemePanel() {
    const p = renderThemePanel();
    positionThemePanel(); syncThemePanel();
    p.classList.add('show');
    themeScrim.classList.add('show');
    $('modeBtn').setAttribute('aria-expanded', 'true');
    const first = p.querySelector('.theme-mode-seg button');
    if (first) first.focus();
  }

  function closeThemePanel(restoreFocus) {
    if (!themePanel) return;
    themePanel.classList.remove('show');
    themeScrim.classList.remove('show');
    $('modeBtn').setAttribute('aria-expanded', 'false');
    if (restoreFocus !== false) $('modeBtn').focus();
  }

  /* ---------- 主路由按钮 ---------- */
  const boardKey = (id) => 'ros-board-name:' + (id || 'default');
  function cachedBoard(id) {
    try { return String(localStorage.getItem(boardKey(id)) || '').trim(); } catch (e) { return ''; }
  }
  function paintDevBtn() {
    const cur = state.devices.find((d) => d.id === state.deviceId) || state.devices[0];
    const s = statusOf(cur);
    const nameEl = $('devBtnName'), subEl = $('devBtnSub'), dotEl = $('devBtnDot');
    /* 设计稿：主路由后面的字段取自当前连接路由的 board-name，长度不限、按钮自适应。
       刷新瞬间 state.latest 尚未到达，先用按设备缓存的 board-name 立即显示，避免闪成 RouterOS。 */
    const res = (state.latest && state.latest.resource) || {};
    const liveBoard = String(res['board-name'] || '').trim();
    const cacheId = cur && cur.id ? cur.id : state.deviceId;
    const savedBoard = cachedBoard(cacheId);
    if (liveBoard && liveBoard !== 'RouterOS') {
      try { localStorage.setItem(boardKey(cacheId), liveBoard); } catch (e) { /* ignore */ }
    }
    const board = liveBoard || savedBoard;
    const off = isOff(s);
    if (nameEl) nameEl.textContent = (cur && cur.name) || L('主路由', 'Primary');
    if (subEl) subEl.textContent = !cur ? 'RouterOS' : off ? L('已禁用', 'Disabled') : board || (isDemo(s) ? 'DEMO' : isLive(s) ? 'RouterOS' : L('连接中', 'Connecting'));
    if (dotEl) {
      dotEl.classList.toggle('live', !!cur && !off && (isLive(s) || isDemo(s)));
      dotEl.classList.toggle('is-off', !!off);
    }
  }

  function openDeviceMenu(anchor) {
    if (!window.UI) return;
    const rows = state.devices.map((d) => {
      const s = statusOf(d);
      const off = isOff(s);
      const dot = off ? 'is-muted' : isLive(s) || isDemo(s) ? 'on' : 'is-amber';
      const sub = off ? L('已禁用', 'Disabled') : isDemo(s) ? L('演示数据 · DEMO', 'Demo data') : isLive(s) ? (s.host || 'RouterOS') : (s.error ? String(s.error) : L('正在连接…', 'Connecting…'));
      return {
        dot, label: d.name, sub,
        badge: d.id === state.deviceId ? L('当前', 'Active') : '',
        keepOpen: false,
        action: () => { if (d.id !== state.deviceId) switchDevice(d.id); else paintDevBtn(); }
      };
    });
    const head = `<div class="ui-menu-head"><span>${L('切换设备', 'Switch device')}</span><small>${state.devices.length} ${L('台', 'devices')}</small></div>`;
    UI.openMenu(anchor || $('devBtn'), [
      { sep: false, html: head },
      ...rows,
      { sep: true },
      { label: L('查看所有设备', 'All devices'), icon: 'i-device', action: () => navigate('devices') }
    ], { wide: true });
  }

  /* 启动时恢复布局密度：默认舒适，只有显式选择过紧凑才启用 */
  try { if (localStorage.getItem('ros-density') === 'compact') document.body.classList.add('ui-compact'); } catch (e) { /* ignore */ }

  /* ---------- 通知 ---------- */
  let updateInfo = null;
  /* 已读状态按账号持久化：同一账号重登后不再冒出相同通知；换账号互不干扰 */
  const NOTIF_READ_KEY = () => 'rosCenter.notifRead.' + (state.authUser || '__anon');
  let readKeys = new Set();
  function loadReadKeys() {
    try { readKeys = new Set(JSON.parse(localStorage.getItem(NOTIF_READ_KEY()) || '[]')); }
    catch (e) { readKeys = new Set(); }
  }
  function saveReadKeys() {
    try { localStorage.setItem(NOTIF_READ_KEY(), JSON.stringify(Array.from(readKeys).slice(-200))); }
    catch (e) { /* ignore */ }
  }
  function markRead(key) {
    if (!key) return;
    readKeys.add(key); saveReadKeys(); paintBell();
  }
  function markAllRead(keys) {
    keys.forEach((k) => { if (k) readKeys.add(k); });
    saveReadKeys(); paintBell();
  }
  /* 真实日志事实：严重（防火墙丢弃）、恢复（绿）各取一条最新样例；正常（蓝）不进通知中心 */
  let notifFacts = { firewallDrops: 0, firewallSample: '', recovered: null };
  /* 审计日志事实：与 webUI 设置页共用 /api/audit 共享源；只取严重红 / 提醒黄，正常蓝不进通知中心 */
  let auditFacts = [];
  const shortText = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n || 90);

  /* ---------- 通知等级规则：铃铛颜色跟随「通知 → 规则」为每类指定的等级 ----------
     等级 → 铃铛圆点：critical 红 / warn 黄 / info 蓝 / recovered 绿。
     规则按场景由后端 kindDefs 给出默认，rules.levels 存用户覆盖值。 */
  let bellRules = null; // { levels: {kind: level}, defaults: {kind: level} }
  const RULE_LEVEL_DOT = { critical: 'is-red', warn: 'is-amber', info: 'is-blue', recovered: 'is-green' };
  async function loadBellRules() {
    try {
      const d = await api('/api/notify');
      if (!d || d.error) return;
      const defaults = {};
      ((d.allKindDefs || d.kindDefs || []).forEach((x) => { defaults[x.kind] = x.level || 'info'; }));
      bellRules = {
        levels: (d.rules && d.rules.levels) || {},
        defaults,
        bellKinds: (d.rules && d.rules.bellKinds) || {},
        bellMinLevel: (d.rules && d.rules.bellMinLevel) || 'info',
      };
    } catch (e) { /* 拉取失败保留上次规则 */ }
  }
  const BELL_DEFAULT_KINDS = ['device-offline', 'link-quality', 'firmware-update', 'firewall-drop', 'audit', 'log-recovered'];
  const LEVEL_RANK = { info: 0, recovered: 1, warn: 2, critical: 3 };
  function ruleDotOf(kind, fallback) {
    if (!bellRules) return fallback;
    const base = String(kind || '').split(':')[0];
    const set = bellRules.levels[kind] || bellRules.levels[base];
    const def = bellRules.defaults[kind] || bellRules.defaults[base];
    // 仅在用户显式改动过该类别等级（与默认不同）时覆盖，避免默认视图突变
    if (!set || set === def) return fallback;
    return RULE_LEVEL_DOT[set] || fallback;
  }
  /* 通知中心规则：某类别是否进入铃铛、等级是否达铃铛最低级别。
     外部推送的 Kinds/MinLevel 由后端处理，不影响这里。 */
  function bellAllows(kind, dot) {
    if (!bellRules) return true;
    const base = String(kind || '').split(':')[0];
    const on = (base in bellRules.bellKinds) ? !!bellRules.bellKinds[base]
      : (kind in bellRules.bellKinds) ? !!bellRules.bellKinds[kind]
      : BELL_DEFAULT_KINDS.indexOf(base) >= 0;
    if (!on) return false;
    // 等级口径：优先用规则里该类等级，其次用事件自带的 dot 反推
    let lv = bellRules.levels[kind] || bellRules.levels[base] || '';
    if (!lv) {
      lv = dot === 'is-red' ? 'critical' : dot === 'is-amber' ? 'warn' : dot === 'is-green' ? 'recovered' : 'info';
    }
    return (LEVEL_RANK[lv] || 0) >= (LEVEL_RANK[bellRules.bellMinLevel] || 0);
  }

  async function loadNotifFacts() {
    try {
      /* 走共享源：与日志中心页、路由防火墙页共用同一份日志，统一 4.5s 频率 */
      const d = await loadLogsData();
      const rows = (d && d.rows) || [];
      let n = 0, sample = '', recovered = null;
      const logLatest = { 'log-error': null, 'log-warn': null, 'log-info': null };
      for (const r of rows) {
        const topics = String(r.topics || '').toLowerCase();
        const msg = String(r.message || '');
        if (/\bfirewall\b/.test(topics) && /(drop|reject|丢弃)/i.test(msg + ' ' + topics)) {
          n++;
          if (!sample) {
            const ip = msg.match(/(\d{1,3}\.){3}\d{1,3}/);
            sample = ip ? ip[0] : String(r.time || '');
          }
        }
        /* 与日志中心事件流同源：只保留绿=恢复；蓝=正常不在通知中心展示 */
        const lv = typeof window.__notifLevelOf === 'function' ? window.__notifLevelOf(r) : '';
        if (lv === 'recovered' && !recovered) recovered = { msg, topics, time: r.time };
        /* 需求2：为三类 ROS 日志各留一条最新样例，作为外部推送的事件源（是否入铃铛仍由 bell 规则决定） */
        const lk = lv === 'error' ? 'log-error' : lv === 'warning' ? 'log-warn' : lv === 'info' ? 'log-info' : '';
        if (lk && !logLatest[lk]) logLatest[lk] = { msg, topics, time: r.time };
      }
      notifFacts = { firewallDrops: n, firewallSample: sample, recovered, logLatest };
    } catch (e) { /* 保留上次事实 */ }
    return notifFacts;
  }
  async function loadAuditFacts(force) {
    if (typeof window.loadAuditData !== 'function') return auditFacts;
    try {
      const d = await loadAuditData(force);
      /* 正常（蓝）审计事件不进通知中心，先过滤再取最近 20 条，避免被正常事件挤掉提醒 */
      auditFacts = ((d && d.events) || []).filter((e) => {
        const k = typeof window.__auditLevelOf === 'function' ? window.__auditLevelOf(e).key : 'info';
        return k === 'err' || k === 'warn';
      }).sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0)).slice(0, 20);
    } catch (e) { /* 保留上次事实 */ }
    return auditFacts;
  }
  function auditDotOf(e) {
    const key = typeof window.__auditLevelOf === 'function' ? window.__auditLevelOf(e).key : 'info';
    return key === 'err' ? 'is-red' : key === 'warn' ? 'is-amber' : 'is-blue';
  }
  /* 同类合并：按 kind 归并，保留最高严重级别的样式与最新一条内容，标签加 ×N。
     合并后的 key 含数量和最新时间戳；数量或时间变了才算新通知，已读状态才失效。 */
  const DOT_RANK = { 'is-red': 4, 'is-amber': 3, 'is-blue': 2, 'is-green': 1 };
  function mergeNotifications(items) {
    const map = new Map();
    items.forEach((it) => {
      const kind = it.kind || it.label;
      const cur = map.get(kind);
      if (!cur) { map.set(kind, Object.assign({}, it, { count: 1, ts: Number(it.ts) || 0 })); return; }
      cur.count++;
      cur.ts = Math.max(cur.ts, Number(it.ts) || 0);
      if ((DOT_RANK[it.dot] || 0) > (DOT_RANK[cur.dot] || 0)) {
        cur.dot = it.dot; cur.label = it.label; cur.sub = it.sub; cur.action = it.action;
      }
    });
    return Array.from(map.values()).map((x) => {
      const stamp = x.ts ? String(x.ts) : shortText(x.sub, 50);
      x.key = (x.kind || x.label) + '|' + x.count + '|' + stamp;
      if (x.count > 1) {
        x.label = String(x.label || '').replace(/ ×\d+$/, '') + ' ×' + x.count;
        x.sub = (x.sub || '') + ' · ' + x.count + L(' 条同类', ' similar');
      }
      return x;
    });
  }

  function collectNotifications(skipBellFilter) {
    const out = [];
    const offline = state.devices.filter((d) => {
      const s = statusOf(d);
      return s.enabled !== false && !isLive(s) && !isDemo(s);
    });
    if (offline.length) {
      const first = statusOf(offline[0]);
      out.push({ kind: 'device-offline',
        dot: 'is-red', label: L('设备连接中断', 'Device offline') + ' · ' + offline.map((d) => d.name).join('、'),
        sub: first.error ? String(first.error) : L('正在自动重连…', 'Reconnecting…'),
        action: () => { const d = offline[0]; if (d.id !== state.deviceId) switchDevice(d.id); navigate('devices'); } });
    }
    const q = (state.quality && state.quality.rows) || [];
    const bad = q.filter((r) => r.status === 'down' || (r.loss != null && Number(r.loss) > 5) || (r.latency != null && Number(r.latency) > 200));
    if (bad.length) {
      const r = bad[0];
      out.push({ kind: 'link-quality', dot: 'is-amber', label: L('链路质量异常', 'Link quality alert') + ' · ' + bad.length,
        sub: `${r.target || r.name || '—'}${r.loss != null ? ' · ' + r.loss + '% ' + L('丢包', 'loss') : ''}${r.latency != null ? ' · ' + Math.round(r.latency) + ' ms' : ''}`,
        action: () => navigate('dashboard') });
    }
    if (updateInfo && updateInfo.ok && updateInfo.hasUpdate) {
      out.push({ kind: 'firmware-update', dot: 'is-amber', label: L('发现固件更新', 'Firmware update available'),
        sub: L('最新版本', 'Latest') + ' ' + ((updateInfo.latest || {}).version || '—'),
        action: () => navigate('updates') });
    }
    if (notifFacts.firewallDrops > 0) {
      const n = notifFacts.firewallDrops;
      out.push({ kind: 'firewall-drop', dot: 'is-red', label: L('防火墙丢弃规则触发', 'Firewall drop rule triggered') + ' ' + n + L(' 次', ' times'),
        sub: (notifFacts.firewallSample ? L('来源', 'Source') + ' ' + notifFacts.firewallSample + ' · ' : '') + L('打开日志中心查看', 'View in log center'),
        action: () => navigate('logsCenter') });
    }
    /* 审计事件：只展示严重红 / 提醒黄；点击进 webUI 设置页并展开对应详情 */
    auditFacts.forEach((e) => {
      const detail = typeof window.__auditDetailOf === 'function' ? window.__auditDetailOf(e) : '';
      out.push({
        kind: 'audit:' + String(e.event || '—'),
        ts: Number(e.ts) || 0,
        dot: auditDotOf(e),
        label: L('审计事件', 'Audit event') + ' · ' + String(e.event || '—'),
        sub: shortText([e.username || '—', e.ip || '—', detail || '—'].join(' · '), 120),
        action: () => {
          navigate('webuiSettings');
          if (typeof window.__auditOpenEvent === 'function') window.__auditOpenEvent(e);
        }
      });
    });
    /* 日志中心同款口径：只保留恢复绿；正常蓝不进通知中心 */
    if (notifFacts.recovered) {
      out.push({ kind: 'log-recovered', dot: 'is-green', label: L('恢复事件', 'Recovered') + ' · ' + (notifFacts.recovered.topics || 'system'),
        sub: shortText(notifFacts.recovered.msg, 110), action: () => navigate('logsCenter') });
    }
    /* 铃铛颜色跟随「通知 → 规则」里为每类指定的等级（仅当用户改过该类别时） */
    out.forEach((it) => { it.dot = ruleDotOf(it.kind, it.dot); });
    /* 需求1：按「通知中心」规则过滤——只展示用户勾选进入铃铛、且达到铃铛最低级别的类别。
       dispatch 路径传 skipBellFilter=true：外部推送只看渠道规则(Kinds/MinLevel)，与铃铛类别无关。 */
    return skipBellFilter ? out : out.filter((it) => bellAllows(it.kind, it.dot));
  }
  /* 铃铛通知 → 外部渠道推送：本会话内新出现的未读通知上报后端，由后端按规则+渠道分发。
     后端有 30 分钟去重兜底，这里只做会话内去重，避免同一次刷新的重复调用。
     注意：audit 类由后端审计扫描器独立推送（不依赖前端在线），此处不再上报，避免双重推送。 */
  const NOTIF_DISPATCHED = new Set();
  function dispatchNotifications(items) {
    // 事件源 = 未过滤的铃铛事实 + 三类 ROS 日志（需求2：所有类型按渠道规则可选推送）
    // audit:* 交给后端扫描器，铃铛展示仍保留（collectNotifications 不受影响）
    const levelOf = (dot) => dot === 'is-red' ? 'critical' : dot === 'is-amber' ? 'warn' : dot === 'is-green' ? 'recovered' : 'info';
    const merged = (items || []).filter((it) => !String(it.kind || '').startsWith('audit:')).slice();
    const latest = notifFacts.logLatest || {};
    Object.keys(latest).forEach((kind) => {
      const x = latest[kind];
      if (!x) return;
      const lv = kind === 'log-error' ? 'critical' : kind === 'log-warn' ? 'warn' : 'info';
      merged.push({ kind, key: kind + '|' + String(x.msg || '').slice(0, 40), level: lv,
        dot: lv === 'critical' ? 'is-red' : lv === 'warn' ? 'is-amber' : 'is-blue',
        label: kind === 'log-error' ? L('严重日志', 'Critical logs') : kind === 'log-warn' ? L('提醒日志', 'Warning logs') : L('正常日志', 'Normal logs'),
        sub: shortText(x.msg || x.topics || '', 110), ts: x.time ? Date.now() : 0 });
    });
    if (!merged.length) return;
    const events = merged.filter((it) => {
      const key = it.key || (String(it.kind || it.label || '') + '|' + String(it.title || it.label || '').slice(0, 40));
      if (NOTIF_DISPATCHED.has(key)) return false;
      NOTIF_DISPATCHED.add(key);
      it._key = key;
      return true;
    }).map((it) => ({
      key: it._key, kind: it.kind || it.label || '', level: it.level || levelOf(it.dot),
      title: String(it.label || ''), text: String(it.sub || ''), ts: Number(it.ts) || 0,
    }));
    if (!events.length) return;
    api('/api/notify/dispatch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
    }).catch(() => { /* 推送失败不影响铃铛显示 */ });
  }
  function paintBell() {
    const unread = unreadNotifications();
    const dot = $('bellDot');
    if (dot) {
      dot.hidden = unread.length === 0;
      dot.title = unread.length + ' ' + L('条通知', 'notifications');
    }
    /* 外部推送源用未经过铃铛类别过滤的事实，保证「推送类别」与「铃铛类别」两条规则互不干扰 */
    dispatchNotifications(collectNotifications(true));
  }
  /* 同类先合并，再滤掉当前账号已读的 key；只保留真正未读的事件 */
  function unreadNotifications() {
    return mergeNotifications(collectNotifications()).filter((it) => !readKeys.has(it.key));
  }
  function noticeRows() {
    return unreadNotifications().slice(0, 6).map((it) => ({
      key: it.key, dot: it.dot || 'is-green', label: it.label, sub: it.sub,
      act: () => { markRead(it.key); it.action(); }
    }));
  }
  function openBell() {
    if (!window.UI) return;
    const rows = noticeRows();
    const hasRows = rows.length > 0;
    const headSmall = hasRows ? `${rows.length} ${L('条未读', 'unread')}` : '';
    const head = `<div class="ui-menu-head"><b>${L('通知', 'Notifications')}</b>${
      headSmall ? `<small>${esc(headSmall)}</small>` : ''
    }</div>`;
    const notif = `<div class="ui-notif">${hasRows ? rows.map((it, i) =>
      `<button class="ui-notif-item" type="button" data-ni="${i}"><span class="dot ${esc(it.dot)}"></span><div><b title="${esc(it.label)}">${esc(it.label)}</b><small title="${esc(it.sub)}">${esc(it.sub)}</small></div></button>`
    ).join('') : `<div class="ui-menu-empty">${L('暂无新通知', 'No new notifications')}</div>`}</div>`;
    /* 无通知：左侧「全部标记已读」位置留空；「打开日志中心」始终靠右 */
    const foot = `<div class="ui-notif-foot">${
      hasRows ? `<button type="button" class="ui-linkbtn" id="notifReadAll">${L('全部标记已读', 'Mark all read')}</button>` : ''
    }<button type="button" class="ui-linkbtn" id="notifOpenLogs">${L('打开日志中心', 'Open log center')}</button></div>`;
    UI.openMenu($('bellBtn'), [{ html: head + notif + foot }], {
      wide: true,
      alignLeft: true,
      onMount(el) {
        el.querySelectorAll('[data-ni]').forEach((b) => {
          b.onclick = () => { UI.closeMenu(); const it = rows[Number(b.dataset.ni)]; if (it && it.act) it.act(); };
        });
        const read = el.querySelector('#notifReadAll');
        if (read) read.onclick = () => {
          markAllRead(unreadNotifications().map((r) => r.key)); UI.closeMenu();
          toast(L('通知已全部标记已读', 'Notifications marked as read'),
            L('按当前账号保存，重新登录后不再显示。', 'Saved for this account; they will stay hidden after sign-in.'), 'success');
        };
        const logs = el.querySelector('#notifOpenLogs');
        if (logs) logs.onclick = () => { UI.closeMenu(); navigate('logsCenter'); };
      }
    });
  }

  /* ---------- 账户 ---------- */
  let avatarUrl = '';
  function paintAvatar(url) {
    const av = $('avatarBtn'); if (!av) return;
    if (url) {
      av.innerHTML = '<img src="' + url + '" alt="">';
      av.title = L('账户 / 更换头像', 'Account / change avatar');
    } else {
      av.textContent = ((state.authUser || 'admin')[0] || 'A').toUpperCase();
      av.title = L('账户 / Account', 'Account / Account');
    }
  }
  function loadAvatar() {
    const bust = '?t=' + Date.now();
    const url = '/api/user/avatar' + bust;
    fetch(url, { credentials: 'same-origin' }).then((r) => {
      if (!r.ok) return null;
      return r.blob();
    }).then((blob) => {
      if (!blob || !/^image\//.test(blob.type)) return;
      if (avatarUrl && avatarUrl.indexOf('blob:') === 0) URL.revokeObjectURL(avatarUrl);
      avatarUrl = URL.createObjectURL(blob);
      paintAvatar(avatarUrl);
    }).catch(() => { /* 头像不存在时保留首字母 */ });
  }
  window.addEventListener('ros-avatar-updated', (e) => {
    /* 上传成功后先用所选图片立即刷新顶栏；随后再回源一次确认落盘版本 */
    const d = e && e.detail;
    if (d && d.data && (!d.user || d.user === state.authUser)) {
      if (avatarUrl && avatarUrl.indexOf('blob:') === 0) URL.revokeObjectURL(avatarUrl);
      avatarUrl = d.data;
      paintAvatar(avatarUrl);
    }
    loadAvatar();
  });
  /* 账户改名后同步顶栏与账户菜单使用的登录名 */
  window.addEventListener('ros-auth-updated', () => {
    api('/api/auth').then((a) => {
      if (!a) return;
      state.authEnabled = !!a.enabled;
      state.authUser = a.user || '';
      loadAvatar();
    }).catch(() => { /* ignore */ });
  });

  function openAvatar() {
    if (!window.UI) return;
    const user = state.authUser || 'admin';
    const authOn = !!state.authEnabled;
    const role = state.authRole || 'admin';
    const roleTxt = role === 'write' ? L('可写', 'Write') : role === 'read' ? L('只读', 'Read-only') : L('管理员', 'Administrator');
    const head = `<div class="ui-menu-head"><span>${esc(user)}</span><small>${authOn ? L('WebUI · 已登录', 'WebUI · signed in') + ' · ' + roleTxt : L('WebUI · 免登录', 'WebUI · open')}</small></div>`;
    const rows = [{ html: head }];
    if (role === 'admin') {
      rows.push({ label: L('用户与权限', 'Users & access'), icon: 'i-users', action: () => navigate('usersCenter') });
    }
    rows.push(
      { label: L('设备与固件', 'Devices & firmware'), icon: 'i-device', action: () => navigate('devices') });
    rows.push(
      { label: L('导出配置快照', 'Export snapshot'), icon: 'i-download', action: () => { const b = $('exportBtn'); if (b) b.click(); } },
      { sep: true },
      { label: lang === 'zh' ? 'Switch to English' : '切换到中文', icon: 'i-globe', action: () => { const b = $('langBtn'); if (b) b.click(); } },
      authOn
        ? { label: L('退出登录', 'Sign out'), icon: 'i-lock', danger: true, action: () => { const b = $('authLogoutBtn'); if (b) b.click(); } }
        : { label: L('未启用登录保护', 'Login protection off'), sub: L('在「用户与权限」中设置账户密码', 'Set a password in Users & access'), disabled: true }
    );
    UI.openMenu($('avatarBtn'), rows, { wide: true });
  }

  /* ---------- 侧栏收起 ---------- */
  function syncCollapseChrome() {
    const sb = $('sidebar');
    const shell = $('shell');
    const btn = $('collapseBtn');
    const c = !!(sb && sb.classList.contains('collapsed'));
    if (shell) shell.classList.toggle('side-collapsed', c);
    if (btn) {
      if (!btn.querySelector('svg')) btn.innerHTML = icon('i-panel');
      btn.title = c ? L('展开侧栏', 'Expand sidebar') : L('收起侧栏', 'Collapse sidebar');
      btn.setAttribute('aria-expanded', String(!c));
    }
  }
  window.__openDeviceMenu = openDeviceMenu;
  window.__paintDevBtn = paintDevBtn;
  window.__shellAfterCollapse = function () {
    state.flyoutGroup = '';
    const sb = $('sidebar');
    if (sb) sb.querySelectorAll('.nav-group.flyout-open').forEach((g) => g.classList.remove('flyout-open'));
    if (window.UI) UI.closeMenu();
    syncCollapseChrome();
    paintDevBtn();
  };
  function setCollapsed(on) {
    const sb = $('sidebar');
    if (!sb) return;
    sb.classList.toggle('collapsed', !!on);
    try { localStorage.setItem('ros-traffic-collapsed', on ? '1' : '0'); } catch (e) { /* ignore */ }
    window.__shellAfterCollapse();
    setTimeout(() => {
      if (state.section === 'dashboard' && typeof renderDashboard === 'function') renderDashboard();
      if (state.section === 'trafficStats' && typeof renderTrafficStats === 'function') renderTrafficStats();
    }, 200);
  }

  /* ---------- 绑定 ---------- */
  function bind() {
    if (window.__shellV2Bound) return;
    window.__shellV2Bound = true;

    window.__paintModeBtn();
    const mb = $('modeBtn');
    if (mb) mb.onclick = (e) => {
      e.stopPropagation();
      if (themePanel && themePanel.classList.contains('show')) closeThemePanel();
      else openThemePanel();
    };
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeThemePanel(false); });

    const devBtn = $('devBtn');
    if (devBtn) devBtn.onclick = (e) => { e.stopPropagation(); openDeviceMenu(devBtn); };

    const bell = $('bellBtn');
    if (bell) bell.onclick = (e) => { e.stopPropagation(); openBell(); };

    const av = $('avatarBtn');
    if (av) av.onclick = (e) => { e.stopPropagation(); openAvatar(); };

    const sideStatus = document.querySelector('.side-foot .side-status');
    if (sideStatus) sideStatus.addEventListener('click', (e) => {
      if (e.target.closest('select, label')) return;
      const sb = $('sidebar');
      if (sb && sb.classList.contains('collapsed')) { setCollapsed(false); return; }
      openDeviceMenu(sideStatus);
    });

    const cb = $('collapseBtn');
    if (cb) cb.onclick = (e) => {
      e.stopPropagation();
      const sb = $('sidebar');
      setCollapsed(!(sb && sb.classList.contains('collapsed')));
    };

    const logo = document.querySelector('.side-brand .logo');
    if (logo) {
      logo.style.cursor = 'pointer';
      logo.title = L('展开侧栏', 'Expand sidebar');
      logo.onclick = () => {
        const sb = $('sidebar');
        if (sb && sb.classList.contains('collapsed')) setCollapsed(false);
      };
    }

    /* 设备切换 / 侧栏刷新后同步顶栏 */
    const origPicker = window.renderDevicePicker;
    if (typeof origPicker === 'function') {
      window.renderDevicePicker = function () {
        const r = origPicker.apply(this, arguments);
        paintDevBtn();
        return r;
      };
    }
  }

  function bootShell() {
    bind();
    syncCollapseChrome();
    paintDevBtn();
    loadReadKeys();
    paintBell();
    /* 共享源事件：任一页面拉到新日志/新版本状态，通知铃同步刷新，不再各自定时拉 */
    window.addEventListener('logs-data', () => { loadNotifFacts().then(() => paintBell()); });
    window.addEventListener('audit-data', () => { loadAuditFacts().then(() => paintBell()); });
    window.addEventListener('update-data', () => {
      const d = window.sharedData.update.peek();
      updateInfo = (d && d.status) || null; paintBell();
    });
    Promise.all([loadBellRules(), loadNotifFacts(), loadAuditFacts()]).then(() => paintBell());
    /* 规则页改动等级 / 切换场景后，同步刷新铃铛颜色 */
    window.addEventListener('ros-notify-rules-changed', () => { loadBellRules().then(() => paintBell()); });
    loadUpdateStatus().then((d) => { updateInfo = (d && d.status) || null; paintBell(); }).catch(() => {});
    api('/api/auth').then((a) => {
      if (!a) return;
      state.authEnabled = !!a.enabled;
      state.authUser = a.user || '';
      loadReadKeys(); paintBell();
      paintAvatar('');
      loadAvatar();
    }).catch(() => {});
    setInterval(() => {
      paintDevBtn();
      Promise.all([loadNotifFacts(), loadAuditFacts()]).then(() => paintBell());
    }, 5000);
    window.addEventListener('resize', () => { syncCollapseChrome(); if (themePanel && themePanel.classList.contains('show')) positionThemePanel(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootShell);
  else bootShell();
})();