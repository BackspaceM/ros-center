'use strict';
/* ============================================================
   Pages v3 · 设备与固件 / 用户与权限 / 日志中心
   结构复刻 design/devices.html · users.html · logs.html，
   数据全部来自 ros-center API 与 RouterOS REST。
   ============================================================ */
(function () {
  const $ = (id) => document.getElementById(id);
  const ex = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ic = (id, cls) => `<svg class="i${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${id}"/></svg>`;
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d == null ? 0 : d); };
  const CUSTOM = new Set(['devices', 'usersCenter', 'logsCenter', 'webuiSettings']);
  /* 写操作入口：按 WebUI 能力裁剪（服务端同样会校验） */
  const canWrite = () => can('config:write');
  /* 本地二维码渲染：qrcode.bundle.js 提供 window.QRCode.toCanvas */
  function qrTo(canvas, text, size) {
    if (!canvas || !text) return false;
    const Q = window.QRCode;
    if (!Q || typeof Q.toCanvas !== 'function') return false;
    try {
      Q.toCanvas(canvas, text, { width: size || 220, margin: 2, errorCorrectionLevel: 'M', color: { dark: '#1a2340', light: '#ffffff' } });
      return true;
    } catch (e) { return false; }
  }

  /* ---------- 数据采集保留策略（RouterOS设置 → 数据采集保留） ---------- */
  const DP = { data: null, retention: null, routerAutoSetup: true, err: '', loading: false };
  function fmtBytes(n) {
    n = num(n); if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  async function loadDataPolicy() {
    if (DP.loading) return;
    DP.loading = true;
    try {
      /* 设备采样策略 + DPI 识别数据保留期，统一在「采集策略」弹窗里管理 */
      const [data, dpiView] = await Promise.all([
        api('/api/data-policy'),
        api('/api/dpi/admin/settings').catch(() => null),
      ]);
      DP.data = data;
      if (dpiView) {
        if (dpiView.retention) DP.retention = dpiView.retention;
        if (typeof dpiView.routerAutoSetup === 'boolean') DP.routerAutoSetup = dpiView.routerAutoSetup;
      }
      DP.err = '';
    } catch (e) { DP.err = (e && e.message) || '加载失败'; }
    DP.loading = false;
    if (state.section === 'webuiSettings') paintDataPolicyInto();
  }
  function dpTotals() {
    const d = DP.data || {};
    const stats = Array.isArray(d.stats) ? d.stats : [];
    /* 数据统一存于 SQLite metrics.db，无分片；这里统计的是各设备采样行数与占用。 */
    const totalRows = stats.reduce((s, x) => s + num(x.metricsRows), 0);
    const totalBytes = stats.reduce((s, x) => s + num(x.metricsBytes), 0);
    return { d, stats, totalRows, totalBytes };
  }
  function dataUsageCardHtml() {
    const { totalRows, totalBytes } = dpTotals();
    return kpiCard({ span: 'span3', id: 'pgDataUsageCard', label: L('采样数据', 'Sample data'), icon: 'layers', color: 'amber',
      num: fmtBytes(totalBytes),
      state: { dot: totalRows ? 'green' : 'muted', text: totalRows ? L('已采集', 'Collecting') : L('暂无', 'Empty') },
      foot: [totalRows.toLocaleString() + L(' 行采样', ' rows'), 'SQLite · metrics.db'] });
  }
  /* webUI 审计日志：与日志中心「事件流」同款结构（级别 / 话题 / 消息 + 每页 12 行翻页） */
  const AUDIT_LEVELS = [
    { key: 'err', zh: '严重', en: 'Error', cls: 'err' },
    { key: 'warn', zh: '提醒', en: 'Warning', cls: 'warn' },
    { key: 'info', zh: '正常', en: 'Info', cls: 'info' },
  ];
  function auditLevelOf(e) {
    const s = String((e && e.event) || '').toLowerCase();
    if (/fail|error|deny|revoke|delete|disable|drop/.test(s)) return AUDIT_LEVELS[0];
    if (/change|update|write|config|import|export|create|save/.test(s)) return AUDIT_LEVELS[1];
    return AUDIT_LEVELS[2];
  }
  function auditEventOf(e) { return String((e && e.event) || '—'); }
  function auditDetailOf(e) {
    const d = e && e.detail;
    return d && typeof d === 'object' ? JSON.stringify(d) : String(d || '');
  }
  /* 顶栏铃铛复用同一套级别判定与详情弹窗，避免两处口径漂移 */
  window.__auditLevelOf = auditLevelOf;
  window.__auditDetailOf = auditDetailOf;
  function auditFiltered() {
    const q = String(WEBUI.auditQ || '').trim().toLowerCase();
    return (WEBUI.audit || []).slice().sort((a, b) => (num(b.ts) || 0) - (num(a.ts) || 0)).filter((e) => {
      if (WEBUI.auditLevel !== 'all' && auditLevelOf(e).key !== WEBUI.auditLevel) return false;
      if (WEBUI.auditEvent !== 'all' && auditEventOf(e) !== WEBUI.auditEvent) return false;
      if (!q) return true;
      return [auditEventOf(e), e.username, e.ip, auditDetailOf(e)]
        .some((v) => String(v == null ? '' : v).toLowerCase().includes(q));
    });
  }
  function auditPaged() {
    const all = auditFiltered();
    const pages = Math.max(1, Math.ceil(all.length / AUDIT_PAGE));
    const page = Math.min(Math.max(1, num(WEBUI.auditPage, 1)), pages);
    WEBUI.auditPage = page;
    return { all, pages, page, rows: all.slice((page - 1) * AUDIT_PAGE, page * AUDIT_PAGE) };
  }
  function auditChipsHtml() {
    const all = WEBUI.audit || [];
    const levelChips = AUDIT_LEVELS.map((l) => {
      const n = all.filter((e) => auditLevelOf(e).key === l.key).length;
      return `<button class="chip chip-level ${l.key === 'err' ? 'chip-danger' : l.key === 'warn' ? 'chip-warning' : ''}${WEBUI.auditLevel === l.key ? ' on' : ''}" type="button" data-act="webui-audit-level" data-level="${l.key}">${esc(L(l.zh, l.en))} <b>${n}</b></button>`;
    }).join('');
    const counts = new Map();
    all.forEach((e) => { const k = auditEventOf(e); counts.set(k, (counts.get(k) || 0) + 1); });
    const events = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6);
    return `<div class="toolbar log-level-bar"><span class="toolbar-note">${esc(L('级别', 'Level'))}</span>
        <div class="chips"><button class="chip${WEBUI.auditLevel === 'all' ? ' on' : ''}" type="button" data-act="webui-audit-level" data-level="all">${esc(L('全部', 'All'))} <b>${all.length}</b></button>${levelChips}</div></div>
      <div class="toolbar log-topic-bar"><span class="toolbar-note">${esc(L('事件', 'Event'))}</span>
        <div class="chips"><button class="chip${WEBUI.auditEvent === 'all' ? ' on' : ''}" type="button" data-act="webui-audit-event" data-event="all">${esc(L('全部', 'All'))} <b>${all.length}</b></button>
          ${events.map(([k, n]) => `<button class="chip${WEBUI.auditEvent === k ? ' on' : ''}" type="button" data-act="webui-audit-event" data-event="${ex(k)}">${ex(k)} <b>${n}</b></button>`).join('')}</div></div>`;
  }
  function auditRowsHtml() {
    const { rows, page } = auditPaged();
    const body = rows.map((e, i) => {
      const lv = auditLevelOf(e);
      const ev = auditEventOf(e);
      const evCls = lv.key === 'err' ? 't-error' : lv.key === 'warn' ? 't-warning' : 't-user';
      const msg = [L('用户', 'User') + ' ' + (e.username || '—'), L('来源', 'Source') + ' ' + (e.ip || '—'), auditDetailOf(e) || '—'].join(' · ');
      return `<tr data-act="row-open" data-row="audit" data-idx="${(page - 1) * AUDIT_PAGE + i}" title="${esc(L('点击查看完整日志', 'Click to view full log'))}">
        <td><span class="log-time">${ex(fmtTs(e.ts))}</span></td>
        <td><span class="level ${lv.cls}"><span class="dot"></span>${esc(L(lv.zh, lv.en))}</span></td>
        <td><span class="topic ${evCls}">${ex(ev)}</span></td>
        <td><span class="rf-expand log-msg pg-log-msg"><span class="rf-expand-text">${ex(msg)}</span><span class="rf-expand-more" data-rf-expand data-more="${esc(L('展开', 'More'))}" data-less="${esc(L('收起', 'Less'))}">${esc(L('展开', 'More'))}</span></span></td>
      </tr>`;
    }).join('');
    return `<div class="table-scroll"><table class="dt dense log-table pg-log-table pg-audit-table">
      <colgroup><col style="width:12%"><col style="width:12%"><col style="width:18%"><col></colgroup>
      <thead><tr><th>${esc(L('时间', 'Time'))}</th><th>${esc(L('级别', 'Level'))}</th><th>${esc(L('事件', 'Event'))}</th><th>${esc(L('消息', 'Message'))}</th></tr></thead>
      <tbody>${body || `<tr><td colspan="4">${emptyBox(L('暂无审计事件', 'No audit events'), L('登录、账户变更与配置写入会记录在这里', 'Sign-ins, account changes and config writes appear here'))}</td></tr>`}</tbody>
    </table></div>`;
  }
  function auditFootHtml() {
    const { all, pages, page, rows } = auditPaged();
    const pager = `<span class="dh-pager">
      <button class="btn icon-only dh-prev" type="button" data-act="webui-audit-page" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''} title="${esc(L('上一页', 'Previous'))}">${ic('chevron')}</button>
      <span class="mono">${page} / ${pages}</span>
      <button class="btn icon-only" type="button" data-act="webui-audit-page" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''} title="${esc(L('下一页', 'Next'))}">${ic('chevron')}</button></span>`;
    return `<span>${esc(L('最近', 'Latest'))} ${rows.length} / ${all.length} ${esc(L('条', 'entries'))}</span>${pager}`;
  }
  function auditStreamCardHtml() {
    return `<section class="card pg-audit-card">
      <div class="card-head"><div><h2 class="card-title">${esc(L('审计日志', 'Audit log'))}</h2>
        <div class="card-sub">${esc(L('webUI 自身操作记录 · 每页 12 条', 'webUI activity · 12 per page'))}</div></div>
        <button class="btn icon-only" type="button" data-act="webui-audit" title="${esc(L('查看全部', 'View all'))}" aria-label="${esc(L('查看全部', 'View all'))}">${ic('more')}</button></div>
      <div class="toolbar" style="padding-top:14px"><label class="field">${ic('search')}<input id="pgAuditSearch" value="${esc(WEBUI.auditQ || '')}" placeholder="${esc(L('搜索事件、用户或 IP…', 'Search event, user or IP…'))}" aria-label="${esc(L('搜索审计日志', 'Search audit log'))}"></label></div>
      <div id="pgAuditChips">${auditChipsHtml()}</div>
      <div id="pgAuditTable">${auditRowsHtml()}</div>
      <div class="table-foot" id="pgAuditFoot">${auditFootHtml()}</div>
    </section>`;
  }
  function paintAuditCardOnly() {
    if (state.section !== 'webuiSettings') return;
    const c = $('pgAuditChips'); if (c) PageRuntime.patch(c, auditChipsHtml());
    const t = $('pgAuditTable'); if (t) PageRuntime.patch(t, auditRowsHtml());
    const f = $('pgAuditFoot'); if (f) PageRuntime.patch(f, auditFootHtml());
  }
  function openAuditEvent(e) {
    if (!e || !window.UI || !UI.openModal) return;
    const lv = auditLevelOf(e);
    const body = `<div class="rail-body tight">
      <div class="kv"><span>${esc(L('时间', 'Time'))}</span><b class="mono">${ex(fmtTs(e.ts))}</b></div>
      <div class="kv"><span>${esc(L('级别', 'Level'))}</span><b><span class="level ${lv.cls}"><span class="dot"></span>${esc(L(lv.zh, lv.en))}</span></b></div>
      <div class="kv"><span>${esc(L('事件', 'Event'))}</span><b class="mono">${ex(auditEventOf(e))}</b></div>
      <div class="kv"><span>${esc(L('用户', 'User'))}</span><b>${ex(e.username || '—')}</b></div>
      <div class="kv"><span>${esc(L('来源 IP', 'Source IP'))}</span><b class="mono">${ex(e.ip || '—')}</b></div>
      <div class="kv"><span>${esc(L('详情', 'Detail'))}</span><b style="white-space:normal;word-break:break-all">${ex(auditDetailOf(e) || '—')}</b></div>
    </div>`;
    UI.openModal({ title: L('审计事件详情', 'Audit event'), sub: ex(auditEventOf(e)), body, actions: [{ label: L('关闭', 'Close') }] });
  }
  window.__auditOpenEvent = openAuditEvent;
  function webuiTokenKpiHtml() {
    const rows = (WEBUI.tokens || []).filter((t) => !t.revoked);
    const exp = rows.filter((t) => t.expiresAt && t.expiresAt < Date.now()).length;
    return kpiCard({ span: 'span3', id: 'pgTokenCard', label: L('API 令牌', 'API tokens'), icon: 'lock', color: 'teal',
      num: String(rows.length),
      state: { dot: exp ? 'amber' : (rows.length ? 'green' : 'muted'), text: exp ? exp + L(' 个已过期', ' expired') : (rows.length ? L('有效', 'Active') : L('暂无', 'None')) },
      footHtml: `<span>${esc(L('Bearer · 外部调用', 'Bearer · external'))}</span><button class="kpi-link" type="button" data-act="webui-tokens">${esc(L('管理', 'Manage'))} ›</button>`,
      clickAct: 'webui-tokens' });
  }
  function webuiUsersKpiHtml() {
    const users = WEBUI.users || [];
    const names = users.map((u) => u.user).filter(Boolean);
    const auth = US.auth || {};
    return kpiCard({ span: 'span3', id: 'pgWebuiUsersCard', label: L('用户', 'Users'), icon: 'users', color: 'blue',
      num: String(users.length),
      state: { dot: users.length ? 'green' : 'muted', text: auth.enabled ? L('可登录', 'Can sign in') : L('免登录', 'No login') },
      foot: [names.slice(0, 2).join(' · ') || L('暂无账户', 'No accounts'), L('本机账户', 'Local accounts')] });
  }
  function webuiGroupsKpiHtml() {
    const groups = WEBUI.groups || [];
    const nameOf = (g) => String((g && (g.Name || g.name)) || '').trim();
    const names = groups.map(nameOf).filter(Boolean);
    const sys = groups.filter((g) => !!(g && (g.IsSystem || g.isSystem))).length;
    return kpiCard({ span: 'span3', id: 'pgWebuiGroupsCard', label: L('用户组', 'Groups'), icon: 'layers', color: 'green',
      num: String(groups.length),
      state: { dot: groups.length ? 'green' : 'muted', text: groups.length ? L('角色级访问', 'Role-based') : L('暂无', 'None') },
      foot: [names.slice(0, 2).join(' · ') || L('暂无用户组', 'No groups'), sys ? sys + L(' 个内置组', ' built-in') : L('内置与自定义', 'Built-in')] });
  }
  /* ================= 通知渠道（联动铃铛通知中心） ================= */
  const NOTIFY_TYPES = {
    wecom:   { zh: '企业微信应用', en: 'WeCom App' },
    tg:      { zh: 'Telegram', en: 'Telegram' },
    webhook: { zh: 'Webhook', en: 'Webhook' },
    bark:    { zh: 'Bark', en: 'Bark' },
  };
  function notifyTypeName(t) { const m = NOTIFY_TYPES[t] || {}; return L(m.zh || t, m.en || t); }
  /* 渠道品牌图标：使用官方图标 PNG（圆角矩形 + 官方底色，圆角外透明），放于 public/icons/。
     Webhook 无官方 PNG，保留内联 SVG 兜底。 */
  const NOTIFY_BRAND_IMG = {
    wecom: '/icons/wechat.png',
    tg: '/icons/telegram.png',
    bark: '/icons/bark.png',
  };
  const NOTIFY_WEBHOOK_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="6" fill="#8B5CF6"/><g transform="translate(3 3) scale(0.75)" fill="#fff"><path d="M7 8a3 3 0 1 0-2.8-4H3a1 1 0 0 0 0 2h1.2A3 3 0 0 0 7 8Zm0-4a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm10 6a3 3 0 0 0-2.8 2H9a1 1 0 0 0 0 2h5.2A3 3 0 1 0 17 10Zm0 4a1 1 0 1 1 0-2 1 1 0 0 1 0 2ZM7 24a3 3 0 0 0 2.8-2H15a1 1 0 0 0 0-2H9.8A3 3 0 1 0 7 24Zm0-4a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z"/></g></svg>`;
  function notifyTypeIcon(t) {
    const img = NOTIFY_BRAND_IMG[t];
    return `<span class="nt-badge" title="${esc(notifyTypeName(t))}">${img ? `<img src="${esc(img)}" alt="" aria-hidden="true">` : NOTIFY_WEBHOOK_SVG}</span>`;
  }
  /* 通知规则快照：统一收集所有维度字段，避免任一保存点遗漏导致其它设置被覆盖。
     kinds=外部推送类别开关；bellKinds=进入铃铛的类别；levels=每类等级；minLevel/bellMinLevel=两条链路各自的最低级别。 */
  function notifyRulesCur() {
    const r = ((WEBUI.notify || {}).rules) || {};
    return {
      enabled: !!r.enabled,
      kinds: Object.assign({}, r.kinds || {}),
      minLevel: r.minLevel || 'info',
      levels: Object.assign({}, r.levels || {}),
      bellKinds: Object.assign({}, r.bellKinds || {}),
      bellMinLevel: r.bellMinLevel || 'info',
    };
  }
  function bindKindLevelButtons(root) {
    root.querySelectorAll('.nk-lv').forEach((btn) => {
      btn.onclick = () => {
        const N = WEBUI.notify || {};
        const kind = btn.dataset.kind, lv = btn.dataset.level;
        const rules = notifyRulesCur();
        rules.levels[kind] = lv;
        const siblings = root.querySelectorAll('.nk-lv[data-kind="' + (window.CSS && CSS.escape ? CSS.escape(kind) : kind) + '"]');
        siblings.forEach((b) => { b.classList.remove('on'); b.removeAttribute('aria-pressed'); });
        btn.classList.add('on'); btn.setAttribute('aria-pressed', 'true');
        // 同步本地缓存，避免下次保存把刚改的等级覆盖回去
        N.rules = Object.assign({}, N.rules, { levels: Object.assign({}, rules.levels) });
        saveNotifyInline(rules);
        UI.toast(L('通知等级已保存并同步铃铛', 'Level saved and bell synced'), 'ok');
      };
    });
  }
  /* 类别分组标签：通知中心 / 外部推送弹窗共用。 */
  /* 语言切换会重绘页面，标签须在渲染时按当前语言计算，不能模块加载时缓存 */
  function notifyGroupLabel(g) {
    return ({
      system: L('系统通知 · 铃铛中心（含 ROS 日志）', 'System · bell center (incl. ROS logs)'),
      family: L('家庭成员行为 · DPI 洞察', 'Family activity · DPI insight'),
      enterprise: L('员工行为 · DPI 洞察', 'Employee activity · DPI insight'),
    })[g] || '';
  }
  /* 通知中心：类别分组表格。每个大类一行，点击行弹出该大类的类别设置（等级 + 是否进入通知中心）。 */
  const BELL_DEFAULT_KINDS = ['device-offline', 'link-quality', 'firmware-update', 'audit', 'log-recovered'];
  function bellDefaultOn(kind) { return BELL_DEFAULT_KINDS.indexOf(kind) >= 0; }
  function bellGroupShort(g) {
    return ({
      system: L('系统通知', 'System'), family: L('家庭成员行为', 'Family activity'), enterprise: L('员工行为', 'Employee activity'),
    })[g] || '';
  }
  function notifyBellTableHtml() {
    const N = WEBUI.notify || {};
    const defs = N.allKindDefs || N.kindDefs || [];
    const rules = N.rules || {};
    const map = rules.bellKinds || {};
    const onOf = (d) => (d.kind in map) ? !!map[d.kind] : bellDefaultOn(d.kind);
    const groups = ['system', 'family', 'enterprise'].map((g) => {
      const items = defs.filter((d) => (d.group || 'system') === g);
      return { g, items, onCount: items.filter(onOf).length };
    }).filter((x) => x.items.length);
    const rows = groups.map(({ g, items, onCount }) => `<tr class="nkb-group-link" data-act="bell-group-open" data-group="${ex(g)}" title="${esc(L('点击设置该分类的等级与进入通知中心', 'Click to set levels and center entry'))}">
      <td><span class="nkb-name">${esc(bellGroupShort(g) || notifyGroupLabel(g) || g)}</span><small class="nkb-sub">${esc(notifyGroupLabel(g))}</small></td>
      <td><span class="nkb-g-total">${items.length}${esc(L(' 类', ' types'))}</span></td>
      <td><span class="nkb-g-on">${onCount} ${esc(L('进入', 'in center'))}</span></td>
    </tr>`).join('');
    return `<div class="table-scroll"><table class="dt nkb-table nkb-group-table"><colgroup><col><col style="width:90px"><col style="width:100px"></colgroup>
      <thead><tr><th>${esc(L('通知类别', 'Category'))}</th><th>${esc(L('类型数', 'Types'))}</th><th>${esc(L('进入通知中心', 'In center'))}</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="3" style="text-align:center;padding:20px">${esc(L('暂无类别', 'No categories'))}</td></tr>`}</tbody></table></div>`;
  }
  /* 点击大类弹出：表格列出该大类全部类别，每行含 4 个等级按钮 + 是否进入通知中心开关。 */
  function openBellGroupModal(group) {
    if (!window.UI || !UI.openModal) return;
    const N = WEBUI.notify || {};
    const defs = (N.allKindDefs || N.kindDefs || []).filter((d) => (d.group || 'system') === group);
    const rules = N.rules || {};
    const map = rules.bellKinds || {};
    const levels = rules.levels || {};
    const levelChoices = [
      { value: 'info', label: L('正常', 'Normal'), cls: 'lv-info' },
      { value: 'recovered', label: L('恢复', 'Recovered'), cls: 'lv-recovered' },
      { value: 'warn', label: L('警告', 'Warning'), cls: 'lv-warn' },
      { value: 'critical', label: L('严重', 'Critical'), cls: 'lv-critical' },
    ];
    const rows = defs.map((d) => {
      const on = (d.kind in map) ? !!map[d.kind] : bellDefaultOn(d.kind);
      const cur = levels[d.kind] || d.level || 'info';
      const btns = levelChoices.map((o) => `<button type="button" class="nk-lv ${o.cls}${cur === o.value ? ' on' : ''}" data-kind="${ex(d.kind)}" data-level="${o.value}" title="${esc(o.label)}" aria-label="${esc(L(d.zh, d.en) + ' · ' + o.label)}"${cur === o.value ? ' aria-pressed="true"' : ''}>${esc(o.label)}</button>`).join('');
      return `<tr class="nkb-cfg-row${on ? ' on' : ''}" data-kind="${ex(d.kind)}">
        <td><span class="nkb-name">${esc(L(d.zh, d.en))}</span></td>
        <td><div class="nk-levels nkl-levels" role="group">${btns}</div></td>
        <td><label class="nt-toggle nkb-cfg-sw" data-act="bell-cfg-toggle" data-kind="${ex(d.kind)}" title="${esc(on ? L('点击移出通知中心', 'Click to remove') : L('点击加入通知中心', 'Click to add'))}"><input type="checkbox"${on ? ' checked' : ''}><span class="sw-rail"></span></label></td>
      </tr>`;
    }).join('');
    UI.openModal({
      title: esc(bellGroupShort(group) || notifyGroupLabel(group) || group),
      sub: L('设置每类通知的等级，以及是否进入右上角通知中心 · 修改即时保存', 'Set each type\'s level and whether it enters the bell · saved instantly'),
      wide: true,
      body: `<div class="table-scroll"><table class="dt nkb-table nkl-table"><colgroup><col><col style="width:250px"><col style="width:70px"></colgroup>
        <thead><tr><th>${esc(L('通知类别', 'Category'))}</th><th>${esc(L('等级', 'Level'))}</th><th>${esc(L('进入中心', 'In center'))}</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="3" style="text-align:center;padding:20px">${esc(L('暂无类别', 'No categories'))}</td></tr>`}</tbody></table></div>`,
      actions: [{ label: L('完成', 'Done'), primary: true }],
      onMount(modal) {
        bindKindLevelButtons(modal);
        // 等级按钮保存后同步本地 levels 缓存（bindKindLevelButtons 已处理），无需额外动作
        modal.querySelectorAll('.nkb-cfg-sw').forEach((lbl) => {
          lbl.onclick = (e) => {
            /* label 内嵌 checkbox：必须阻止默认转发，否则点击会触发两次 onclick（真实点击 + input 冒泡），
               状态切回原值，表现为开关“打不开”，还会制造并发保存。checked 由下方 JS 显式设置。 */
            e.preventDefault();
            e.stopPropagation();
            const kind = lbl.dataset.kind;
            const N = WEBUI.notify || {};
            const r = notifyRulesCur();
            const cur = (kind in r.bellKinds) ? !!r.bellKinds[kind] : bellDefaultOn(kind);
            const next = !cur;
            r.bellKinds[kind] = next;
            const input = lbl.querySelector('input'); if (input) input.checked = next;
            lbl.title = next ? L('点击移出通知中心', 'Click to remove') : L('点击加入通知中心', 'Click to add');
            lbl.closest('.nkb-cfg-row').classList.toggle('on', next);
            N.rules = Object.assign({}, N.rules, { bellKinds: Object.assign({}, r.bellKinds) });
            saveNotifyInline(r);
            /* 即时重绘通知卡：分类行的「N 进入」计数是生成 DOM 时算出来的静态文本，
               不重绘就要刷新浏览器才更新。弹窗在 body 下、不在 #pgNotifyBody 内，不受影响。 */
            paintNotifyCardOnly();
          };
        });
      },
    });
  }
  /* 规则：通知等级大类表格。与通知中心同款交互——点击大类行进入弹窗逐类设置等级。 */
  function notifyRuleGroupTableHtml() {
    const N = WEBUI.notify || {};
    const defs = N.allKindDefs || N.kindDefs || [];
    const kinds = (N.rules && N.rules.kinds) || {};
    const groups = ['system', 'family', 'enterprise'].map((g) => {
      const items = defs.filter((d) => (d.group || 'system') === g);
      const onCount = items.filter((d) => { const k = pushKindKey(d.kind); return (k in kinds) ? !!kinds[k] : pushDefaultOn(d.kind); }).length;
      return { g, items, onCount };
    }).filter((x) => x.items.length);
    const rows = groups.map(({ g, items, onCount }) => `<tr class="nkb-group-link" data-act="rule-group-open" data-group="${ex(g)}" title="${esc(L('点击设置该分类各类通知的等级与推送', 'Click to set levels and push for this group'))}">
      <td><span class="nkb-name">${esc(bellGroupShort(g) || notifyGroupLabel(g) || g)}</span><small class="nkb-sub">${esc(notifyGroupLabel(g))}</small></td>
      <td><span class="nkb-g-total">${items.length}${esc(L(' 类', ' types'))}</span></td>
      <td><span class="nkb-g-on">${onCount} ${esc(L('推送', 'push'))}</span></td>
    </tr>`).join('');
    return `<div class="table-scroll"><table class="dt nkb-table nkb-group-table"><colgroup><col><col style="width:90px"><col style="width:100px"></colgroup>
      <thead><tr><th>${esc(L('通知类别', 'Category'))}</th><th>${esc(L('类型数', 'Types'))}</th><th>${esc(L('推送', 'Push'))}</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="3" style="text-align:center;padding:20px">${esc(L('暂无类别', 'No categories'))}</td></tr>`}</tbody></table></div>`;
  }
  /* 规则弹窗：与通知中心同款——每类 4 个彩色等级按钮 + 「推送」开关；等级共享、推送按大类生效。 */
  function pushKindKey(kind) { const i = kind.indexOf(':'); return i > 0 ? kind.slice(0, i) : kind; }
  function pushDefaultOn(kind) { return pushKindKey(kind) === kind; } // 大类默认开，子类型跟随大类
  function openRuleGroupModal(group) {
    if (!window.UI || !UI.openModal) return;
    const N = WEBUI.notify || {};
    const defs = (N.allKindDefs || N.kindDefs || []).filter((d) => (d.group || 'system') === group);
    const levels = (N.rules && N.rules.levels) || {};
    const kinds = (N.rules && N.rules.kinds) || {};
    const levelChoices = [
      { value: 'info', label: L('正常', 'Normal'), cls: 'lv-info' },
      { value: 'recovered', label: L('恢复', 'Recovered'), cls: 'lv-recovered' },
      { value: 'warn', label: L('警告', 'Warning'), cls: 'lv-warn' },
      { value: 'critical', label: L('严重', 'Critical'), cls: 'lv-critical' },
    ];
    const onOf = (d) => { const k = pushKindKey(d.kind); return (k in kinds) ? !!kinds[k] : pushDefaultOn(d.kind); };
    const rows = defs.map((d) => {
      const cur = levels[d.kind] || d.level || 'info';
      const on = onOf(d);
      const btns = levelChoices.map((o) => `<button type="button" class="nk-lv ${o.cls}${cur === o.value ? ' on' : ''}" data-kind="${ex(d.kind)}" data-level="${o.value}" title="${esc(o.label)}" aria-label="${esc(L(d.zh, d.en) + ' · ' + o.label)}"${cur === o.value ? ' aria-pressed="true"' : ''}>${esc(o.label)}</button>`).join('');
      return `<tr class="nkb-cfg-row${on ? ' on' : ''}" data-kind="${ex(d.kind)}">
        <td><span class="nkb-name">${esc(L(d.zh, d.en))}</span></td>
        <td><div class="nk-levels nkl-levels" role="group">${btns}</div></td>
        <td><label class="nt-toggle nkb-cfg-sw" data-act="rule-push-toggle" data-kind="${ex(d.kind)}" title="${esc(on ? L('点击停止推送', 'Click to stop pushing') : L('点击开始推送', 'Click to start pushing'))}"><input type="checkbox"${on ? ' checked' : ''}><span class="sw-rail"></span></label></td>
      </tr>`;
    }).join('');
    UI.openModal({
      title: esc(bellGroupShort(group) || notifyGroupLabel(group) || group),
      sub: L('选择哪些通知推送到外部渠道，并设置等级 · 修改即时保存', 'Choose which types push to external channels and set levels · saved instantly'),
      wide: true,
      body: `<div class="table-scroll"><table class="dt nkb-table nkl-table"><colgroup><col><col style="width:250px"><col style="width:70px"></colgroup>
        <thead><tr><th>${esc(L('通知类别', 'Category'))}</th><th>${esc(L('等级', 'Level'))}</th><th>${esc(L('推送', 'Push'))}</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="3" style="text-align:center;padding:20px">${esc(L('暂无类别', 'No categories'))}</td></tr>`}</tbody></table></div>`,
      actions: [{ label: L('完成', 'Done'), primary: true }],
      onMount(modal) {
        bindKindLevelButtons(modal);
        modal.querySelectorAll('.nkb-cfg-sw').forEach((lbl) => {
          lbl.onclick = (e) => {
            /* label 内嵌 checkbox：必须阻止默认转发，否则点击会触发两次 onclick（真实点击 + input 冒泡），
               状态切回原值，表现为开关“打不开”，还会制造并发保存。checked 由下方 JS 显式设置。 */
            e.preventDefault();
            e.stopPropagation();
            const kind = lbl.dataset.kind;
            const key = pushKindKey(kind);
            const r = notifyRulesCur();
            const cur = (key in r.kinds) ? !!r.kinds[key] : pushDefaultOn(kind);
            const next = !cur;
            r.kinds[key] = next;
            const input = lbl.querySelector('input'); if (input) input.checked = next;
            lbl.title = next ? L('点击停止推送', 'Click to stop pushing') : L('点击开始推送', 'Click to start pushing');
            // 同大类子类型联动视觉
            modal.querySelectorAll('.nkb-cfg-sw[data-kind]').forEach((sw) => {
              if (pushKindKey(sw.dataset.kind) === key) {
                const ip = sw.querySelector('input'); if (ip) ip.checked = next;
                sw.closest('.nkb-cfg-row').classList.toggle('on', next);
              }
            });
            const X = WEBUI.notify || {};
            X.rules = Object.assign({}, X.rules, { kinds: Object.assign({}, r.kinds) });
            saveNotifyInline(r);
            /* 即时重绘通知卡：分类行的「N 推送」计数同上，不重绘就要刷新浏览器才更新。 */
            paintNotifyCardOnly();
          };
        });
      },
    });
  }
  function bindNotifyBellTable(root) {
    root.querySelectorAll('.nkb-row').forEach((row) => {
      row.onclick = () => {
        const N = WEBUI.notify || {};
        const kind = row.dataset.kind, base = row.dataset.base;
        const rules = notifyRulesCur();
        const map = rules.bellKinds;
        const cur = (kind in map) ? !!map[kind] : bellDefaultOn(kind);
        const next = !cur;
        // 大类行联动全部同前缀子类型；子类型独立切换
        if (kind === base) {
          root.querySelectorAll('.nkb-row[data-base="' + (window.CSS && CSS.escape ? CSS.escape(base) : base) + '"]').forEach((r) => {
            map[r.dataset.kind] = next;
            r.classList.toggle('on', next);
            r.setAttribute('aria-pressed', String(next));
          });
        } else {
          map[kind] = next;
          row.classList.toggle('on', next);
          row.setAttribute('aria-pressed', String(next));
        }
        N.rules = Object.assign({}, N.rules, { bellKinds: Object.assign({}, map) });
        saveNotifyInline(rules);
      };
    });
  }
  function notifyCardHtml() {
    const N = WEBUI.notify || { channels: [], rules: null, kinds: [] };
    const chans = N.channels || [];
    const tab = ['bell', 'push'].indexOf(WEBUI.notifyTab) >= 0 ? WEBUI.notifyTab : 'bell';
    const pushSub = WEBUI.notifySub === 'rules' ? 'rules' : 'channels';
    const onCount = chans.filter((c) => c.enabled).length;
    const rows = chans.map((c) => `<tr data-act="row-open" data-row="notify" data-id="${ex(c.id)}" title="${esc(L('点击编辑', 'Click to edit'))}">
      <td><div class="if-name">${notifyTypeIcon(c.type)}<span class="cell"><b>${ex(c.name || notifyTypeName(c.type))}</b><small>${ex(notifyTypeName(c.type))}</small></span></div></td>
      <td data-label="${esc(L('是否启用', 'Enabled'))}"><label class="nt-toggle" data-act="notify-toggle" data-id="${ex(c.id)}" title="${esc(c.enabled ? L('点击停用', 'Click to disable') : L('点击启用', 'Click to enable'))}"><input type="checkbox"${c.enabled ? ' checked' : ''}><span class="sw-rail"></span></label></td>
      <td class="row-actions-cell" data-label="${esc(L('操作', 'Actions'))}"><span class="nt-actions"><button class="row-more" type="button" data-act="notify-more" data-id="${ex(c.id)}" title="${esc(L('更多', 'More'))}">${ic('more')}</button><button class="row-more nt-del" type="button" data-act="notify-del" data-id="${ex(c.id)}" title="${esc(L('删除', 'Delete'))}">${ic('trash')}</button></span></td></tr>`).join('');
    const defs = N.allKindDefs || N.kindDefs || [];
    return `<section class="card pg-notify-card">
      <div class="card-head"><div><h2 class="card-title">${ic('bell')}${esc(L('通知', 'Notifications'))}</h2>
        <div class="card-sub">${esc(L('把右上角铃铛的通知推送到外部渠道 · 管理渠道与推送规则', 'Push bell notifications to external channels · manage channels and rules'))}</div></div></div>
      <div class="panel-tabs" role="tablist">
        <button class="panel-tab${tab === 'bell' ? ' on' : ''}" type="button" role="tab" aria-selected="${tab === 'bell'}" data-act="notify-tab" data-tab="bell">${ic('bell')}${esc(L('通知中心', 'Notification center'))}</button>
        <button class="panel-tab${tab === 'push' ? ' on' : ''}" type="button" role="tab" aria-selected="${tab === 'push'}" data-act="notify-tab" data-tab="push">${ic('upload')}${esc(L('外部推送', 'External push'))}<span class="pt-count">${chans.length}</span></button>
      </div>
      <div class="tab-panel${tab === 'push' ? ' on' : ''}" data-panel="push">
        <div class="toolbar">
          <div class="chips" role="tablist">
            <button class="chip${pushSub === 'channels' ? ' on' : ''}" type="button" data-act="notify-push-sub" data-sub="channels">${esc(L('渠道', 'Channels'))} <b>${chans.length}</b></button>
            <button class="chip${pushSub === 'rules' ? ' on' : ''}" type="button" data-act="notify-push-sub" data-sub="rules">${esc(L('规则', 'Rules'))} <b>${defs.length}</b></button>
          </div>
          <span class="spacer"></span>
          ${pushSub === 'channels' ? `
          <span class="toolbar-note">${esc(L('管理推送目标渠道，可新增、编辑、删除与测试', 'Manage push channels: add, edit, delete, test'))}</span>
          <button class="btn primary" type="button" data-act="notify-add">${ic('plus')}${esc(L('添加渠道', 'Add channel'))}</button>` : `
          <span class="toolbar-note">${esc(L('点击分类行选择哪些通知推送、以及对应等级 · 修改即时保存', 'Click a group row to choose which types push and their levels · saved instantly'))}</span>`}
        </div>
        ${pushSub === 'channels' ? `
        <div class="table-scroll"><table class="dt"><colgroup><col><col style="width:100px"><col style="width:74px"></colgroup>
          <thead><tr><th>${esc(L('渠道', 'Channel'))}</th><th>${esc(L('是否启用', 'Enabled'))}</th><th>${esc(L('操作', 'Actions'))}</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="3" style="text-align:center;color:var(--v2-faint);padding:24px">${esc(L('暂无渠道 · 点击「添加渠道」开始', 'No channels · click "Add channel" to start'))}</td></tr>`}</tbody></table></div>
        <div class="table-foot"><span>${onCount} / ${chans.length} ${esc(L('个渠道已启用', 'channels enabled'))}</span><span>${esc(L('事件去重 30 分钟 · 已推送', 'Dedup 30 min · sent'))} ${N.sent || 0}</span></div>` : `
        ${notifyRuleGroupTableHtml()}
        <div class="table-foot"><span>${esc(L('规则对所有渠道生效 · 修改即时保存', 'Rules apply to all channels · changes save instantly'))}</span></div>`}
      </div>
      <div class="tab-panel${tab === 'bell' ? ' on' : ''}" data-panel="bell">
        <div class="toolbar"><span class="spacer"></span><span class="toolbar-note">${esc(L('点击分类行进入设置该类哪些通知进入通知中心', 'Click a category row to choose which types enter the notification center'))}</span></div>
        ${notifyBellTableHtml()}
        <div class="table-foot"><span>${esc(L('通知中心与渠道推送相互独立 · 修改即时保存', 'Bell center and channel push are independent · changes save instantly'))}</span></div>
      </div>
    </section>`;
  }
  function openNotifyForm(id) {
    const N = WEBUI.notify || {};
    const cur = id ? (N.channels || []).find((c) => c.id === id) : null;
    const t = cur ? cur.type : 'wecom';
    const mask = (key) => (cur && cur.hasSecret && cur.hasSecret[key]) ? notifyMask : '';
    const typeOptions = Object.keys(NOTIFY_TYPES).map((k) => ({ value: k, label: notifyTypeName(k) }));
    const proxyOptions = [{ value: 'none', label: L('不使用代理', 'No proxy') }, { value: 'http', label: 'HTTP' }, { value: 'socks5', label: 'SOCKS5' }];
    // 所有字段一次铺开，按类型用 CSS class 显隐（onMount 里切换）
    const fields = [
      { key: 'type', type: 'select', value: t, label: L('渠道类型', 'Channel type'), options: typeOptions },
      { key: 'name', type: 'text', value: cur ? cur.name : '', label: L('名称', 'Name'), placeholder: L('便于识别，如「家里群」', 'e.g. Home group') },
      { key: 'enabled', type: 'switch', value: cur ? cur.enabled !== false : true, label: L('启用此渠道', 'Enable this channel') },
      { type: 'heading', label: L('企业微信应用', 'WeCom App'), hint: L('AgentId / Secret 在企业微信后台应用里，CorpID 在「我的企业」。发消息无需「API 接收消息」的 Token', 'AgentId / Secret from WeCom app, CorpID from company info. The "API receiver" Token is NOT needed for sending') },
      { key: 'corpId', type: 'text', value: mask('corpId'), label: 'CorpID' },
      { key: 'secret', type: 'password', value: mask('secret'), label: 'Secret' },
      { key: 'agentId', type: 'text', value: cur ? cur.agentId : '', label: 'AgentID' },
      { key: 'toUser', type: 'text', value: cur ? cur.toUser : '', label: 'ToUser', hint: L('默认 @all，可填成员账号', 'Defaults to @all') },
      { key: 'wecomApi', type: 'text', value: cur ? cur.wecomApi : '', label: L('消息代理服务地址（VPS 反代）', 'Message proxy URL (VPS reverse proxy)'), full: true, placeholder: 'https://your-vps.example.com/cgi-bin', hint: L('无固定公网 IP 时填：VPS 上用 Nginx 反代 qyapi.weixin.qq.com 的 /cgi-bin/gettoken 与 /cgi-bin/message/send，再把 VPS 真实 IP 加入企微「可信 IP」。留空则直连官方 API。注意：这不是 SOCKS5 代理。', 'No static IP? Fill a VPS that reverse-proxies /cgi-bin/gettoken and /cgi-bin/message/send, then add the VPS IP to WeCom "trusted IP". Blank = direct official API. This is NOT a SOCKS5 proxy.') },
      { type: 'heading', label: 'Telegram', hint: L('Bot Token 从 @BotFather 获取，Chat ID 为会话 ID', 'Bot Token from @BotFather; Chat ID is the target chat') },
      { key: 'botToken', type: 'password', value: mask('botToken'), label: 'Bot Token' },
      { key: 'chatId', type: 'text', value: cur ? cur.chatId : '', label: 'Chat ID' },
      { type: 'heading', label: L('Telegram 代理（国内无法直连时用）', 'Telegram proxy (only when direct access is blocked)'), hint: L('HTTP / SOCKS5 网络代理，仅对 Telegram 生效。企业微信的可信 IP 场景请用上面的「消息代理服务地址」，不要用这里。', 'HTTP / SOCKS5 network proxy for Telegram only. For WeCom trusted-IP use the "Message proxy URL" above, not this.') },
      { key: 'proxyType', type: 'select', value: cur ? (cur.proxyType || 'none') : 'none', label: L('代理方式', 'Proxy type'), options: proxyOptions },
      { key: 'proxyHost', type: 'text', value: cur ? cur.proxyHost : '', label: L('代理地址', 'Proxy host'), hint: L('host:port，如 127.0.0.1:1080', 'host:port, e.g. 127.0.0.1:1080') },
      { key: 'proxyUser', type: 'text', value: cur ? cur.proxyUser : '', label: L('代理账号', 'Proxy user'), hint: L('选填', 'Optional') },
      { key: 'proxyPass', type: 'password', value: mask('proxyPass'), label: L('代理密码', 'Proxy password'), hint: L('选填', 'Optional') },
      { type: 'heading', label: 'Webhook / Bark', hint: L('Webhook 收 JSON POST；Bark 填完整推送 URL', 'Webhook receives JSON POST; Bark uses full push URL') },
      { key: 'url', type: 'text', value: mask('url'), label: L('推送 URL', 'Push URL'), full: true, placeholder: 'https://...' },
      { key: 'sound', type: 'text', value: cur ? cur.sound : '', label: 'Bark ' + L('声音', 'Sound'), hint: L('选填', 'Optional') },
    ];
    const mapField = (key) => { const i = fields.findIndex((f) => f.key === key); return i; };
    const grp = (keys) => keys.map((k) => mapField(k)).filter((i) => i >= 0);
    const groupWecom = grp(['corpId', 'secret', 'agentId', 'toUser', 'wecomApi']);
    const groupTg = grp(['botToken', 'chatId']);
    const groupProxy = grp(['proxyType', 'proxyHost', 'proxyUser', 'proxyPass']);
    const groupHook = grp(['url', 'sound']);
    const headWecom = mapField('corpId') - 1, headTg = mapField('botToken') - 1,
      headProxy = mapField('proxyType') - 1, headHook = mapField('url') - 1;
    UI.openForm({
      title: cur ? L('编辑通知渠道', 'Edit channel') : L('添加通知渠道', 'Add channel'),
      sub: L('凭据加密存储，编辑时留空即保持不变', 'Credentials are encrypted; leave blank to keep unchanged'),
      note: notifyMask + L(' 表示已配置但隐藏。保存前可点「测试发送」验证。', ' means configured but hidden. Use "Send test" to verify before saving.'),
      fields, submitLabel: cur ? L('保存修改', 'Save changes') : L('添加', 'Add'),
      onMount(m) {
        /* 编辑已有渠道时，在弹窗底部放一个显式删除按钮；新增时不显示。 */
        if (cur) {
          const foot = m.querySelector('.ui-modal-foot');
          if (foot) {
            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'ui-btn danger';
            del.textContent = L('删除', 'Delete');
            del.addEventListener('click', () => notifyDel(cur.id));
            foot.insertBefore(del, foot.firstChild);
          }
        }
        const apply = () => {
          const sel = m.querySelector('[name="type"]');
          const v = sel ? sel.value : t;
          const wraps = Array.from(m.querySelectorAll('.ui-fields > .ui-field, .ui-fields > .ui-heading'));
          const show = (idxList, on) => idxList.forEach((i) => { const el = wraps[i]; if (el) el.style.display = on ? '' : 'none'; });
          const allFields = groupWecom.concat(groupTg, groupProxy, groupHook);
          const allHeads = [headWecom, headTg, headProxy, headHook];
          // 先隐藏所有分组
          show(allFields, false);
          allHeads.forEach((i) => { if (wraps[i]) wraps[i].style.display = 'none'; });
          if (v === 'wecom') { if (wraps[headWecom]) wraps[headWecom].style.display = ''; show(groupWecom, true); }
          else if (v === 'tg') { if (wraps[headTg]) wraps[headTg].style.display = ''; show(groupTg, true); }
          else { if (wraps[headHook]) wraps[headHook].style.display = ''; show(groupHook, true); }
          // HTTP/SOCKS5 网络代理只对 Telegram 显示（企业微信走上面的 VPS 反代地址字段）
          if (v === 'tg') {
            if (wraps[headProxy]) wraps[headProxy].style.display = '';
            show([groupProxy[0]], true); // proxyType 始终显示
            const pt = m.querySelector('[name="proxyType"]');
            const proxyOn = pt && pt.value !== 'none';
            show(groupProxy.slice(1), !!proxyOn);
          }
        };
        const sel = m.querySelector('[name="type"]'); if (sel) sel.addEventListener('change', apply);
        const pt = m.querySelector('[name="proxyType"]'); if (pt) pt.addEventListener('change', apply);
        apply();
      },
      onSubmit: async (v) => {
        const type = v.type || 'wecom';
        if (type === 'wecom' && (!v.corpId || !v.secret || !v.agentId)) { UI.toast(L('请填写 CorpID / Secret / AgentID', 'Fill CorpID / Secret / AgentID'), 'warn'); return false; }
        if (type === 'tg' && (!v.botToken || !v.chatId)) { UI.toast(L('请填写 Bot Token / Chat ID', 'Fill Bot Token / Chat ID'), 'warn'); return false; }
        if (type === 'tg' && v.proxyType !== 'none' && !v.proxyHost) { UI.toast(L('请填写代理地址', 'Fill proxy host'), 'warn'); return false; }
        if ((type === 'webhook' || type === 'bark') && !v.url) { UI.toast(L('请填写推送 URL', 'Fill push URL'), 'warn'); return false; }
        const c = {
          id: cur ? cur.id : '', type, name: v.name || notifyTypeName(type), enabled: !!v.enabled,
          corpId: v.corpId, secret: v.secret, agentId: v.agentId, toUser: v.toUser, wecomApi: v.wecomApi,
          botToken: v.botToken, chatId: v.chatId, proxyType: v.proxyType, proxyHost: v.proxyHost,
          proxyUser: v.proxyUser, proxyPass: v.proxyPass, url: v.url, sound: v.sound,
          createdAt: cur ? cur.createdAt : 0,
        };
        const N = WEBUI.notify || {};
        const chans = (N.channels || []).slice();
        if (cur) { const i = chans.findIndex((x) => x.id === cur.id); if (i >= 0) chans[i] = c; }
        else chans.push(c);
        try {
          const r = await api('/api/notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save', channels: chans, rules: notifyRulesCur() }) });
          if (r && r.error) throw new Error(r.error);
          UI.toast(L('通知渠道已保存', 'Channel saved'), 'ok');
          await reloadWebui();
          return true;
        } catch (e) { UI.toast((e && e.message) || L('保存失败', 'Save failed'), 'err'); return false; }
      }
    });
  }
  async function notifyTest(id) {
    try {
      const r = await api('/api/notify/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
      if (r && r.ok) UI.toast(L('测试消息已发送', 'Test sent'), 'ok');
      else UI.toast((r && r.error) || L('发送失败，请检查配置', 'Send failed; check config'), 'err');
    } catch (e) { UI.toast((e && e.message) || L('发送失败', 'Send failed'), 'err'); }
  }
  function notifyDel(id) {
    const c = ((WEBUI.notify || {}).channels || []).find((x) => x.id === id);
    UI.openConfirm({
      title: L('删除通知渠道', 'Delete channel'), danger: true, confirmLabel: L('删除', 'Delete'),
      message: L('确定删除「', 'Delete "') + (c ? c.name || c.type : id) + L('」？此操作不可恢复。', '"? This cannot be undone.'),
      onConfirm: async () => {
        const N = WEBUI.notify || {};
        const chans = (N.channels || []).filter((x) => x.id !== id);
        try {
          await api('/api/notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save', channels: chans, rules: notifyRulesCur() }) });
          UI.toast(L('已删除', 'Deleted'), 'ok'); await reloadWebui();
        } catch (e) { UI.toast((e && e.message) || L('删除失败', 'Delete failed'), 'err'); }
      }
    });
  }
  function openNotifyMenu(id, anchor) {
    const c = ((WEBUI.notify || {}).channels || []).find((x) => x.id === id);
    if (!c) return;
    UI.openMenu(anchor, [
      { label: L('编辑渠道', 'Edit channel'), sub: c.name || notifyTypeName(c.type), icon: 'i-gear', action: () => openNotifyForm(id) },
      { label: L('测试发送', 'Send test'), sub: L('向此渠道发送一条测试消息', 'Send a test message to this channel'), icon: 'i-bell', action: () => notifyTest(id) },
      { sep: true },
      { label: L('删除渠道', 'Delete channel'), icon: 'i-trash', danger: true, action: () => notifyDel(id) },
    ]);
  }
  // 渠道「是否启用」开关：切换后即时保存。全部停用等价于关闭外部推送，任一启用即开启。
  async function toggleNotifyChannel(id) {
    const N = WEBUI.notify || {};
    const chans = (N.channels || []).slice();
    const i = chans.findIndex((x) => x.id === id);
    if (i < 0) return;
    chans[i] = Object.assign({}, chans[i], { enabled: !chans[i].enabled });
    const on = chans[i].enabled;
    // 即时反馈：更新本行开关状态，不整页重绘
    const lbl = document.querySelector('.nt-toggle[data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
    if (lbl) {
      const input = lbl.querySelector('input');
      if (input) input.checked = on;
      lbl.title = on ? L('点击停用', 'Click to disable') : L('点击启用', 'Click to enable');
      const foot = document.querySelector('.pg-notify-card [data-panel="push"] .table-foot span');
      if (foot) foot.textContent = chans.filter((c) => c.enabled).length + ' / ' + chans.length + ' ' + L('个渠道已启用', 'channels enabled');
    }
    try {
      const r = await api('/api/notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save', channels: chans, rules: notifyRulesCur() }) });
      if (r && r.error) throw new Error(r.error);
      UI.toast(on ? L('渠道已启用，外部推送开启', 'Channel enabled; push on') : (chans.some((c) => c.enabled) ? L('渠道已停用', 'Channel disabled') : L('渠道已停用，外部推送关闭', 'Channel disabled; push off')), 'ok');
    } catch (e) { UI.toast((e && e.message) || L('保存失败', 'Save failed'), 'err'); await reloadWebui(); }
  }
  // 卡片的开关与最低级别：即时保存（不必进表单）
  async function saveNotifyInline(rules) {
    const N = WEBUI.notify || {};
    try {
      await api('/api/notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save', channels: N.channels || [], rules }) });
      // 铃铛中心按新规则同步颜色
      window.dispatchEvent(new Event('ros-notify-rules-changed'));
    } catch (e) { UI.toast((e && e.message) || L('保存失败', 'Save failed'), 'err'); }
  }
  const notifyMask = '********';

  function dataPolicyCardsHtml(span) {
    const cls = span == null ? 'span12' : span;
    const { stats, totalRows, totalBytes } = dpTotals();
    const rows = stats.map((s) => {
      return `<tr>
      <td data-label="${esc(L('设备', 'Device'))}"><div class="if-name"><span class="if-badge eth">rtr</span><span class="cell"><b>${ex(s.name)}</b><small class="mono">${ex(s.id)} · ${num(s.metricsRows).toLocaleString()} ${esc(L('行', 'rows'))}</small></span></div></td>
      <td class="r" data-label="${esc(L('占用', 'Size'))}"><span class="num">${fmtBytes(s.metricsBytes)}</span></td>
      <td class="row-actions-cell" data-label="${esc(L('操作', 'Actions'))}"><button class="row-more" type="button" data-act="dp-dev-more" data-id="${ex(s.id)}" title="${esc(L('设备操作', 'Device actions'))}">${ic('more')}</button></td>
    </tr>`;
    }).join('');
    return `${DP.err ? `<div class="${cls}"><div class="notice" style="color:var(--v2-red)">${ex(DP.err)}</div></div>` : ''}
      <section class="card ${cls}"><div class="card-head"><div><h2 class="card-title">${esc(L('各设备采集数据', 'Samples per device'))}</h2>
        <div class="card-sub">${esc(L('数据存于 SQLite · 重启不丢失', 'Stored in SQLite · survives restart'))}</div></div>
        <div class="row-actions">
          ${DP.routerAutoSetup === false ? `<button class="btn" type="button" data-act="dp-cleanup-setup">${ic('trash')}${esc(L('清理采集下发', 'Clean up setup'))}</button>` : ''}
          <button class="btn" type="button" data-act="dp-policy">${ic('sliders')}${esc(L('采集策略', 'Collection policy'))}</button></div></div>
        <div class="table-scroll"><table class="dt"><colgroup><col style="width:64%"><col style="width:24%"><col></colgroup>
        <thead><tr><th>${esc(L('设备', 'Device'))}</th><th class="r">${esc(L('占用', 'Size'))}</th><th></th></tr></thead>
        <tbody>${rows || `<tr><td colspan="3" style="text-align:center;color:var(--v2-faint);padding:28px">${esc(L('暂无采集数据', 'No samples yet'))}</td></tr>`}</tbody></table></div>
        <div class="table-foot"><span>${totalRows.toLocaleString()} ${esc(L('行', 'rows'))} · ${fmtBytes(totalBytes)}</span>
          <span>${esc(L('策略对所有设备生效', 'Policy applies to all devices'))}</span></div>
      </section>`;
  }
  function paintDataPolicyInto() {
    const box = $('pgDpBody');
    if (!box || state.section !== 'webuiSettings') return;
    PageRuntime.patch(box, dataPolicyCardsHtml(''));
    const usage = $('pgDataUsageCard'); if (usage) PageRuntime.patchOuter(usage, dataUsageCardHtml());
  }
  function openDataPolicyForm() {
    const d = DP.data || {};
    const cur = d.policy || 'twoyear';
    const rt = DP.retention || {};
    const rtv = (k, def) => num(rt[k] || def);
    UI.openForm({
      title: L('采集策略', 'Collection policy'),
      sub: L('统一管理各类历史数据的保留时长', 'How long each kind of history is kept'),
      note: L('只影响历史数据能回看多久，不影响实时监控。缩短并保存后会立即清理过期数据并释放磁盘。', 'Affects how far back history goes, not live monitoring. Shorter values purge expired data right after saving.'),
      fields: [
        { type: 'heading', label: L('设备流量', 'Device traffic') },
        { key: 'policy', type: 'select', value: cur,
          label: L('趋势与用量统计', 'Trends & usage'),
          options: [
            { value: 'day', label: L('最近 1 天', 'Last 1 day') },
            { value: 'week', label: L('最近 7 天', 'Last 7 days') },
            { value: 'month', label: L('最近 31 天', 'Last 31 days') },
            { value: 'year', label: L('最近 1 年', 'Last 1 year') },
            { value: 'twoyear', label: L('最近 2 年', 'Last 2 years') },
            { value: 'forever', label: L('永久保留', 'Keep forever') }
          ],
          hint: L('影响：流量趋势、用量统计（按小时/天/月汇总），跨月不丢数据', 'Affects traffic trends & usage stats; no loss across months') },
        { key: 'fixed10s', type: 'text', value: L('固定 2 天', 'Fixed 2 days'), disabled: true,
          label: L('实时明细（10 秒）', 'Live detail (10s)'),
          hint: L('影响：最近 1 小时 / 24 小时实时曲线，不可修改', 'Affects last-1h/24h live charts; fixed') },
        { key: 'fixedRes', type: 'text', value: L('固定 2 天', 'Fixed 2 days'), disabled: true,
          label: L('CPU / 内存采样', 'CPU / memory samples'),
          hint: L('影响：设备资源监控曲线，不可修改', 'Affects device resource charts; fixed') },
        { type: 'heading', label: L('识别数据（DPI）', 'DPI data'), hint: L('单位：天，1–3650', 'Days, 1–3650') },
        { key: 'rtHour', type: 'number', min: 1, max: 3650, step: 1, value: rtv('hour', 2),
          label: L('小时汇总', 'Hourly rollup'), hint: L('影响：今日、昨日流量趋势', 'Affects today/yesterday trends') },
        { key: 'rtDay', type: 'number', min: 1, max: 3650, step: 1, value: rtv('day', 31),
          label: L('天汇总', 'Daily rollup'), hint: L('影响：本周、本月、近 7/30 天排行与趋势', 'Affects week/month/7d/30d rankings') },
        { key: 'rtDomain', type: 'number', min: 1, max: 3650, step: 1, value: rtv('domain', 31),
          label: L('域名明细', 'Domain detail'), hint: L('影响：访问目标排行', 'Affects destination rankings') },
        { key: 'rtLog', type: 'number', min: 1, max: 3650, step: 1, value: rtv('log', 31),
          label: L('访问日志', 'Access log'), hint: L('影响：访问记录、成员与设备详情', 'Affects access records & member details') },
        { key: 'rtUnmatched', type: 'number', min: 1, max: 3650, step: 1, value: rtv('unmatched', 2),
          label: L('未匹配诊断', 'Unmatched diagnostics'), hint: L('影响：未识别流量的排查线索', 'Affects unidentified traffic triage') },
        { type: 'heading', label: L('RouterOS 采集下发', 'RouterOS collector setup') },
        { key: 'routerAutoSetup', type: 'switch', value: DP.routerAutoSetup !== false,
          label: L('自动下发采集配置', 'Auto-apply collector setup'),
          hint: L('自动向纳管 RouterOS 下发 IPFIX/TZSP 采集配置并定期校正。多实例部署时仅主采集实例开启，否则嗅探规则会互相覆盖；关闭后不再自动修改 RouterOS，已下发配置保留。', 'Automatically apply & reconcile IPFIX/TZSP setup on managed RouterOS. With multiple instances, enable only on the primary collector, otherwise TZSP sniff rules overwrite each other. Turning off stops changes; existing RouterOS config is kept.') }
      ],
      submitLabel: L('保存并应用', 'Save & apply'),
      onSubmit: async (v) => {
        const defs = [
          ['rtHour', 'hour', 2], ['rtDay', 'day', 31],
          ['rtDomain', 'domain', 31], ['rtLog', 'log', 31], ['rtUnmatched', 'unmatched', 2],
        ];
        const retention = {};
        for (const [id, key] of defs) {
          const n = Math.round(Number(v[id]));
          if (!Number.isFinite(n) || n < 1 || n > 3650) {
            UI.toast(L('保留天数需在 1–3650 之间', 'Days must be 1–3650'), 'warn');
            return false;
          }
          retention[key] = n;
        }
        let ok = true;
        try {
          await api('/api/data-policy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ policy: v.policy || 'twoyear' }) });
        } catch (e) { ok = false; UI.toast((e && e.message) || L('设备流量策略保存失败', 'Failed to save device policy'), 'danger'); }
        try {
          await api('/api/dpi/admin/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retention, routerAutoSetup: v.routerAutoSetup !== false }) });
        } catch (e) { ok = false; UI.toast((e && e.message) || L('识别数据保留期保存失败', 'Failed to save DPI retention'), 'danger'); }
        if (!ok) return false;
        window.__dpiAutoSetupDone = '';
        if (v.routerAutoSetup !== false && typeof window.autoRouterSetup === 'function') window.autoRouterSetup(true);
        UI.toast(L('采集策略已保存并立即生效', 'Collection policy saved & applied'), 'success');
        loadDataPolicy();
        return true;
      }
    });
  }
  function cleanupOwnRouterSetup() {
    UI.openConfirm({
      title: L('清理本实例采集下发', 'Clean up collector setup'),
      message: L('仅移除 RouterOS 上指向本实例地址的 IPFIX 目标与 ROSDPI 嗅探规则，不影响其他实例与已有统计数据。', 'Only removes IPFIX targets and ROSDPI sniff rules pointing to this instance; other instances and stored data are untouched.'),
      confirmLabel: L('清理', 'Clean up'),
      danger: true,
      onConfirm: async () => {
        try {
          const res = await api('/api/dpi/admin/router/cleanup', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host: location.hostname || '' }),
          });
          const n = (res && res.actions || []).length;
          UI.toast(L('已清理本实例采集下发配置', 'Collector setup cleaned up') + (n ? `（${n}）` : ''), 'ok');
        } catch (e) { UI.toast((e && e.message) || L('清理失败', 'Cleanup failed'), 'err'); }
      },
    });
  }
  function clearDeviceSamples(deviceId, name) {
    UI.openConfirm({
      title: L('删除采集数据', 'Delete samples'),
      message: (name || deviceId) + L(' 的全部采集数据将被永久删除，且无法恢复。', ' — all collected samples will be permanently deleted.'),
      confirmLabel: L('删除', 'Delete'),
      danger: true,
      onConfirm: async () => {
        try { await api('/api/data-policy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'clear-data', deviceId }) });
          UI.toast(L('已删除该设备的采集数据', 'Device samples deleted'), 'ok'); loadDataPolicy();
        } catch (e) { UI.toast((e && e.message) || '删除失败', 'err'); }
      },
    });
  }

  const DV = { tab: 'devices', q: '', filter: 'all', rows: null, pkgs: [], up: null, backup: null, files: [], filesErr: '', filesErrs: [], filesAt: 0, bkFilter: 'all', bkCfg: null, err: '', note: '', loading: false, loadedAt: 0, statusAt: 0, statusLoading: false, paintSig: '', paintedAt: 0, fwScan: {}, fwBusy: {}, fwInstalling: {}, fwInstallAt: {} };
  const US = { tab: 'users', q: '', filter: '', users: null, groups: [], active: [], auth: { enabled: false, user: '', users: [] },
    twofa: { enabled: false, configured: false }, webPort: 0, hostPort: 0, demo: false, activeDemo: false,
    err: '', note: '', loading: false, loadedAt: 0 };
  const WEBUI = { users: [], groups: [], caps: [], tab: 'users', q: '', chip: '', err: '', note: '', loading: false, loadedAt: 0,
    audit: [], tokens: [], auditAt: 0, tokensAt: 0, auditQ: '', auditPage: 1, auditLevel: 'all', auditEvent: 'all',
    notify: { channels: [], rules: null, kinds: [], sent: 0 } };
  const LG = { q: '', topic: 'all', level: 'all', live: true, rows: [], demo: false, err: '', note: '', loading: false, at: 0, limit: 12, sig: '', view: [] };
  const LOG_PAGE = 12;
  const AUDIT_PAGE = 12;
  const RETENTION_KEY = 'rosCenter.logRetention';
  function logRetention() {
    const def = { days: '7', archive: true, size: '512', rotate: L('按天', 'Daily') };
    try {
      const saved = JSON.parse(localStorage.getItem(RETENTION_KEY));
      if (saved && typeof saved === 'object') return { ...def, ...saved };
    } catch (e) { /* ignore */ }
    return def;
  }
  function logBufferStats() {
    const rows = LG.rows || [];
    const pref = logRetention();
    const cap = Math.max(1, Math.min(10240, Number(pref.size) || 512));
    /* 用已读取日志的实际文本量估算内存缓冲占用，避免伪造百分比 */
    const bytes = rows.reduce((n, r) => n + String(r.message || '').length + String(r.topics || '').length + String(r.time || '').length + 24, 0);
    const kb = Math.min(cap, Math.max(rows.length ? 1 : 0, Math.round(bytes / 1024)));
    return { pct: Math.round(kb / cap * 100), kb, cap };
  }

  /* ---------- 小组件 ---------- */
  function st(kind, text) {
    return `<span class="status"><span class="dot is-${ex(kind)}"></span>${ex(text)}</span>`;
  }
  function kpiCard(o) {
    const head = `<div class="kpi-top">${o.icon ? `<span class="kpi-ico ${o.color || 'blue'}">${ic(o.icon)}</span>` : ''}${ex(o.label)}</div>`;
    const unit = o.unit ? `<span class="u${o.pct ? ' pct' : ''}">${ex(o.unit)}</span>` : '';
    let main = `<div class="kpi-num">${ex(o.num)}${unit}</div>`;
    if (o.state) main += st(o.state.dot || 'muted', o.state.text || '');
    else if (o.spark) main += o.spark;
    const foot = o.footHtml || (o.foot || []).map((x) => `<span>${ex(x)}</span>`).join('');
    const click = o.clickAct ? ` data-act="${ex(o.clickAct)}" role="button" tabindex="0"` : '';
    return `<article class="card kpi${o.span ? ' ' + ex(o.span) : ''}${o.clickAct ? ' kpi-clickable' : ''}"${o.id ? ` id="${ex(o.id)}"` : ''}${click}>${head}<div class="kpi-main">${main}</div><div class="kpi-foot">${foot}</div></article>`;
  }
  function emptyBox(title, sub, btn) {
    return `<div class="pg-empty">${ic('layers')}<b>${ex(title)}</b><div>${ex(sub || '')}</div>${btn || ''}</div>`;
  }
  function fmtTs(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function relTime(ts) {
    if (!ts) return L('尚未同步', 'Not synced');
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 5) return L('刚刚', 'just now');
    if (s < 60) return s + L(' 秒前', 's ago');
    const m = Math.floor(s / 60);
    if (m < 60) return m + L(' 分钟前', 'm ago');
    return Math.floor(m / 60) + L(' 小时前', 'h ago');
  }
  /* 相对时间 + 精确时刻 title（悬停显示），纯展示，不改变相对文本 */
  function relTimeT(ts) {
    if (!ts) return esc(relTime(ts));
    const d = new Date(ts), p = (n) => String(n).padStart(2, '0');
    const abs = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    return '<span class="ui-rt" title="' + esc(abs) + '">' + esc(relTime(ts)) + '</span>';
  }
  /* 局域网 HTTP 下 navigator.clipboard 不可用，回退到 execCommand 复制 */
  function legacyCopy(s) {
    const ta = document.createElement('textarea');
    ta.value = s;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;';
    document.body.appendChild(ta);
    const sel = document.getSelection();
    const saved = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    let ok = false;
    try { ta.focus(); ta.select(); ta.setSelectionRange(0, s.length); ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (saved && sel) { sel.removeAllRanges(); sel.addRange(saved); }
    return ok;
  }
  function copyText(text) {
    const s = String(text == null ? '' : text);
    const done = (ok) => toast(ok ? L('已复制', 'Copied') : L('复制失败', 'Copy failed'), ok ? 'ok' : 'err');
    if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(s).then(() => done(true), () => done(legacyCopy(s)));
      return;
    }
    done(legacyCopy(s));
  }
  function downloadCsv(name, header, rows) {
    const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const csv = '\uFEFF' + [header, ...rows].map((r) => r.map(q).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  function ask(title, msg, danger, okLabel) {
    return new Promise((resolve) => {
      UI.openModal({
        title,
        body: `<p class="pg-confirm-text">${msg}</p>`,
        foot: `<button class="ui-btn" type="button" data-no>${esc(L('取消', 'Cancel'))}</button>
               <button class="ui-btn ${danger ? 'danger' : 'primary'}" type="button" data-yes>${esc(okLabel || L('确认', 'Confirm'))}</button>`,
        onMount(m) {
          m.querySelector('[data-no]').onclick = () => { UI.closeModal(); resolve(false); };
          m.querySelector('[data-yes]').onclick = () => { UI.closeModal(); resolve(true); };
        }
      });
    });
  }
  function initials(name) {
    const s = String(name || '?').trim();
    const parts = s.split(/[\s._-]+/).filter(Boolean);
    return ((parts[0] || '?')[0] + ((parts[1] || '')[0] || '')).toUpperCase();
  }
  function avatarTone(name, group) {
    if (group === 'full') return '';
    if (group === 'read' || group === 'monitor') return 'muted';
    if (group === 'api') return 'violet';
    return 'teal';
  }
  /* RouterOS 用户头像：固定首字母色块，与 WebUI 账户体系完全独立 */
  function avatarHtml(name, group, small) {
    const cls = 'u-avatar ' + avatarTone(name, group) + (small ? ' sm' : '');
    return `<span class="${cls}"><i>${ex(initials(name))}</i></span>`;
  }
  /* WebUI 账户头像：/data/user/avatar/<user>.png，与右上角登录头像同一份；404 回退首字母 */
  function webuiAvatarHtml(name, small) {
    const cls = 'u-avatar ' + (small ? ' sm' : '');
    const url = '/api/user/avatar?user=' + encodeURIComponent(String(name || '')) + '&t=' + (WEBUI.loadedAt || 0);
    return `<span class="${cls} has-photo"><img src="${esc(url)}" alt="" onerror="this.parentNode.classList.remove('has-photo');this.remove();"><i>${ex(initials(name))}</i></span>`;
  }
  function rosPolicies() { return [
    ['read', L('读取', 'Read'), L('读取配置与状态', 'Read configuration and status')],
    ['write', L('写入', 'Write'), L('修改配置', 'Modify configuration')],
    ['policy', L('策略', 'Policy'), L('管理用户与权限', 'Manage users and policies')],
    ['test', L('测试', 'Test'), L('执行 ping / traceroute 等测试', 'Run ping / traceroute')],
    ['ftp', L('FTP', 'FTP'), L('通过 FTP 登录', 'Log in via FTP')],
    ['reboot', L('重启', 'Reboot'), L('重启 / 关闭路由器', 'Reboot / shutdown router')],
    ['winbox', L('WinBox', 'WinBox'), L('通过 WinBox 登录', 'Log in via WinBox')],
    ['password', L('改密码', 'Password'), L('修改自己的密码', 'Change own password')],
    ['sniff', L('抓包', 'Sniff'), L('使用流量抓包', 'Use packet sniffer')],
    ['sensitive', L('敏感信息', 'Sensitive'), L('查看敏感字段', 'View sensitive fields')],
    ['api', L('API', 'API'), L('通过 RouterOS API 登录', 'Log in via RouterOS API')],
    ['local', L('本机', 'Local'), L('本机终端登录', 'Local terminal login')],
    ['ssh', L('SSH', 'SSH'), L('通过 SSH 登录', 'Log in via SSH')],
    ['web', L('Web', 'Web'), L('通过 WebFig 登录', 'Log in via WebFig')]
  ]; }
  function groupEditable(g) {
    const p = String((g && g.policy) || '').toLowerCase();
    return /\bwrite\b/.test(p) || /\bpolicy\b/.test(p) || /\bfull\b/.test(String((g && g.name) || '').toLowerCase());
  }
  function openAvatarUpload(userName) {
    const who = String(userName || US.auth.user || '');
    const isSelf = who === US.auth.user;
    UI.openModal({
      title: L('上传头像', 'Upload avatar'),
      sub: L('保存在本机 /data/user/avatar，作为该 WebUI 账户的登录头像', 'Stored in /data/user/avatar as the sign-in avatar of this WebUI account'),
      body: `<div class="av-up">
        <div class="av-up-head">
          <span class="av-up-preview" id="avPreview">${webuiAvatarHtml(who, false)}</span>
          <div class="av-up-id"><b>${ex(who || '—')}</b>
            <small>${esc(isSelf ? L('当前登录账户，上传后右上角头像立即同步', 'Current signed-in account; the top-right avatar updates right after upload') : L('该 WebUI 账户的登录头像，显示在页面右上角', 'Sign-in avatar of this WebUI account, shown at the top right'))}</small></div>
        </div>
        <label class="av-up-drop" id="avDrop" for="avFile">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0 4 4m-4-4L8 8"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>
          <b>${esc(L('点击选择，或拖拽图片到此处', 'Click to choose, or drop an image here'))}</b>
          <small>${esc(L('PNG / JPG / WebP / GIF · 最大 2 MB · 可拖动与缩放裁剪', 'PNG / JPG / WebP / GIF · up to 2 MB · drag and zoom to crop'))}</small>
          <input id="avFile" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
        </label>
        <div class="av-crop-wrap" id="avCropWrap" hidden>
          <div class="av-mode" id="avMode" hidden>
            <label><input type="radio" name="avMode" value="anim" checked><span>${esc(L('保留原图', 'Keep original'))}</span></label>
            <label><input type="radio" name="avMode" value="still"><span>${esc(L('裁剪为静态图', 'Crop to still'))}</span></label>
          </div>
          <div class="av-anim" id="avAnim" hidden><img id="avAnimImg" alt=""></div>
          <div class="av-crop" id="avCrop">
            <img id="avCropImg" alt="" draggable="false">
          </div>
          <div class="av-crop-tools" id="avCropTools">
            <button class="av-zoom-btn" type="button" data-zoom="-0.1" aria-label="${esc(L('缩小', 'Zoom out'))}">−</button>
            <input id="avZoom" type="range" min="1" max="3" step="0.01" value="1" aria-label="${esc(L('缩放', 'Zoom'))}">
            <button class="av-zoom-btn" type="button" data-zoom="0.1" aria-label="${esc(L('放大', 'Zoom in'))}">+</button>
            <button class="ui-btn tiny" type="button" id="avCropReset">${esc(L('复位', 'Reset'))}</button>
          </div>
          <div class="av-crop-hint" id="avCropHint">${esc(L('拖动调整位置 · 滚轮或滑杆缩放', 'Drag to reposition · scroll or slider to zoom'))}</div>
        </div>
        <div class="av-up-file" id="avFileInfo" hidden>
          <span class="av-up-file-name" id="avFileName"></span>
          <span class="av-up-file-size" id="avFileSize"></span>
          <button class="btn btn-sm" type="button" id="avFileClear">${esc(L('移除', 'Remove'))}</button>
        </div>
      </div>`,
      foot: `<button class="ui-btn" type="button" data-cancel>${esc(L('取消', 'Cancel'))}</button><button class="ui-btn primary" type="button" data-save disabled>${esc(L('上传并应用', 'Upload & apply'))}</button>`,
      onMount(m) {
        const file = m.querySelector('#avFile');
        const drop = m.querySelector('#avDrop');
        const info = m.querySelector('#avFileInfo');
        const save = m.querySelector('[data-save]');
        const cropWrap = m.querySelector('#avCropWrap');
        const crop = m.querySelector('#avCrop');
        const cropImg = m.querySelector('#avCropImg');
        const zoomEl = m.querySelector('#avZoom');
        const avMode = m.querySelector('#avMode');
        const avAnim = m.querySelector('#avAnim');
        const avAnimImg = m.querySelector('#avAnimImg');
        const cropTools = m.querySelector('#avCropTools');
        const cropHint = m.querySelector('#avCropHint');
        let natW = 0, natH = 0, baseScale = 1, zoom = 1, ox = 0, oy = 0, drag = null;
        let rawData = '', animKind = '', animMode = 'still';
        /* 动图识别：GIF 一律按原图保留；WebP 看 ANIM 块；PNG 看 APNG 的 acTL 块 */
        const animKindOf = (type, dataUrl) => {
          try {
            const i = String(dataUrl).indexOf(',');
            const bin = atob(i >= 0 ? String(dataUrl).slice(i + 1) : '');
            if (/^image\/gif$/i.test(type)) return /^GIF8[79]a/.test(bin.slice(0, 6)) ? 'gif' : '';
            if (/^image\/webp$/i.test(type)) return bin.slice(0, 4) === 'RIFF' && bin.slice(8, 12) === 'WEBP' && bin.indexOf('ANIM') >= 0 ? 'webp' : '';
            if (/^image\/png$/i.test(type)) return bin.slice(1, 4) === 'PNG' && bin.indexOf('acTL') >= 0 ? 'apng' : '';
          } catch (e) { /* ignore */ }
          return '';
        };
        const fmtSize = (n) => n > 1024 * 1024 ? (n / 1024 / 1024).toFixed(2) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
        const boxSize = () => crop.clientWidth || 0;
        /* 图片按 cover 比例铺满圆形取景框，偏移量与缩放都在框内约束 */
        const paint = () => {
          const box = boxSize();
          if (!box || !natW) return;
          const s = baseScale * zoom, w = natW * s, h = natH * s;
          const mx = Math.max(0, (w - box) / 2), my = Math.max(0, (h - box) / 2);
          ox = Math.min(mx, Math.max(-mx, ox));
          oy = Math.min(my, Math.max(-my, oy));
          cropImg.style.width = w + 'px';
          cropImg.style.height = h + 'px';
          cropImg.style.left = ((box - w) / 2 + ox) + 'px';
          cropImg.style.top = ((box - h) / 2 + oy) + 'px';
        };
        const fit = () => {
          const box = boxSize();
          if (!box || !natW) return;
          baseScale = Math.max(box / natW, box / natH);
          zoom = 1; ox = 0; oy = 0; zoomEl.value = '1';
          paint();
        };
        const setMode = (mode) => {
          animMode = mode === 'anim' && animKind ? 'anim' : 'still';
          const keep = animMode === 'anim';
          avAnim.hidden = !keep;
          crop.hidden = keep;
          cropTools.hidden = keep;
          cropHint.textContent = keep
            ? L('原图（含动图）会按居中方式填满圆形头像；需要调整构图时切换为“裁剪为静态图”', 'The original image (animation included) is center-filled; switch to “Crop to still” to adjust framing')
            : L('拖动调整位置 · 滚轮或滑杆缩放', 'Drag to reposition · scroll or slider to zoom');
          if (!keep) requestAnimationFrame(fit);
        };
        const setZoom = (v) => {
          const z = Math.min(3, Math.max(1, Number(v) || 1));
          if (Math.abs(z - zoom) < 0.001) return;
          const k = z / zoom;
          ox *= k; oy *= k; zoom = z; zoomEl.value = String(z);
          paint();
        };
        const cropToData = () => {
          const box = boxSize();
          if (!box || !natW) return '';
          const out = 320, s = baseScale * zoom, w = natW * s, h = natH * s;
          const left = (box - w) / 2 + ox, top = (box - h) / 2 + oy;
          const sx = Math.max(0, Math.min(natW - 1, -left / s));
          const sy = Math.max(0, Math.min(natH - 1, -top / s));
          const sw = Math.min(box / s, natW - sx), sh = Math.min(box / s, natH - sy);
          const cv = document.createElement('canvas');
          cv.width = out; cv.height = out;
          const cx = cv.getContext('2d');
          if (!cx) return '';
          cx.imageSmoothingEnabled = true; cx.imageSmoothingQuality = 'high';
          cx.drawImage(cropImg, sx, sy, sw, sh, 0, 0, out, out);
          return cv.toDataURL('image/png');
        };
        const reset = () => {
          natW = 0; natH = 0; rawData = ''; animKind = ''; animMode = 'still'; file.value = '';
          info.hidden = true; save.disabled = true;
          drop.hidden = false; drop.classList.remove('is-over');
          cropWrap.hidden = true; cropImg.removeAttribute('src');
          avMode.hidden = true; avAnim.hidden = true; avAnimImg.removeAttribute('src');
          PageRuntime.patch(m.querySelector('#avPreview'), webuiAvatarHtml(who, false));
        };
        const accept = (f) => {
          if (!f) return;
          if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type)) { toast(L('仅支持 PNG / JPG / WebP / GIF', 'PNG / JPG / WebP / GIF only'), 'err'); return; }
          if (f.size > 2 * 1024 * 1024) { toast(L('图片不能超过 2 MB', 'Image must be under 2 MB'), 'err'); return; }
          const rd = new FileReader();
          rd.onload = () => {
            const src = String(rd.result || '');
            const im = new Image();
            im.onload = () => {
              natW = im.naturalWidth || im.width; natH = im.naturalHeight || im.height;
              if (!natW || !natH) { toast(L('无法读取这张图片', 'Cannot read this image'), 'err'); return; }
              rawData = src;
              animKind = animKindOf(f.type, src);
              animMode = animKind ? 'anim' : 'still';
              cropImg.src = src;
              if (animKind) avAnimImg.src = src; else avAnimImg.removeAttribute('src');
              avMode.hidden = !animKind;
              avMode.querySelectorAll('input[name="avMode"]').forEach((r) => { r.checked = r.value === animMode; });
              drop.hidden = true; cropWrap.hidden = false;
              info.hidden = false; save.disabled = false;
              m.querySelector('#avFileName').textContent = f.name;
              m.querySelector('#avFileSize').textContent = fmtSize(f.size);
              setMode(animMode);
            };
            im.onerror = () => toast(L('图片格式无法解析', 'Unsupported image'), 'err');
            im.src = src;
          };
          rd.onerror = () => toast(L('读取图片失败', 'Failed to read the image'), 'err');
          rd.readAsDataURL(f);
        };
        crop.addEventListener('pointerdown', (e) => {
          if (!natW) return;
          e.preventDefault();
          drag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox, oy };
          crop.classList.add('is-drag');
          try { crop.setPointerCapture(e.pointerId); } catch (x) { /* ignore */ }
        });
        crop.addEventListener('pointermove', (e) => {
          if (!drag || e.pointerId !== drag.id) return;
          ox = drag.ox + e.clientX - drag.x;
          oy = drag.oy + e.clientY - drag.y;
          paint();
        });
        const endDrag = (e) => {
          if (!drag || (e.pointerId != null && e.pointerId !== drag.id)) return;
          drag = null; crop.classList.remove('is-drag');
          try { crop.releasePointerCapture(e.pointerId); } catch (x) { /* ignore */ }
        };
        crop.addEventListener('pointerup', endDrag);
        crop.addEventListener('pointercancel', endDrag);
        crop.addEventListener('wheel', (e) => {
          if (!natW || cropWrap.hidden) return;
          e.preventDefault();
          setZoom(zoom + (e.deltaY < 0 ? 0.1 : -0.1));
        }, { passive: false });
        m.querySelectorAll('[data-zoom]').forEach((b) => { b.onclick = () => setZoom(zoom + Number(b.dataset.zoom)); });
        m.querySelector('#avCropReset').onclick = fit;
        zoomEl.oninput = () => setZoom(zoomEl.value);
        avMode.querySelectorAll('input[name="avMode"]').forEach((r) => { r.onchange = () => { if (r.checked) setMode(r.value); }; });
        file.onchange = () => accept(file.files && file.files[0]);
        ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
        ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('is-over'); }));
        drop.addEventListener('drop', (e) => accept(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]));
        m.querySelector('#avFileClear').onclick = (e) => { e.preventDefault(); reset(); };
        m.querySelector('[data-cancel]').onclick = () => UI.closeModal();
        save.onclick = async () => {
          if (!natW) { toast(L('请先选择图片', 'Choose an image first'), 'err'); return; }
          const keepAnim = !!animKind && animMode === 'anim';
          const data = keepAnim ? rawData : cropToData();
          if (!data) { toast(L('图片数据无效，请重新选择', 'Invalid image data — choose it again'), 'err'); return; }
          const preview = m.querySelector('#avPreview');
          if (preview) PageRuntime.patch(preview, `<span class="u-avatar has-photo"><img src="${data}" alt=""><i></i></span>`);
          save.disabled = true;
          try {
            await api('/api/user/avatar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: data, user: who }) });
            UI.closeModal();
            /* 立即把上传结果推给顶栏，避免等待 GET 回源期间仍显示旧头像；
               带上用户名，只有当前登录账户才更新右上角 */
            window.dispatchEvent(new CustomEvent('ros-avatar-updated', { detail: { user: who, data: data } }));
            toast(L('头像已更新', 'Avatar updated'), 'ok');
            WEBUI.loadedAt = 0; loadWebuiData(true);
          } catch (e) { save.disabled = false; toast((e && e.message) || L('上传失败', 'Upload failed'), 'err'); }
        };
      }
    });
  }
  function openTwoFactorModal() {
    if (!US.auth.enabled) { toast(L('请先设置 WebUI 账户密码', 'Set a WebUI password first'), 'err'); return; }
    const s = US.twofa || {};
    UI.openModal({
      title: L('双因素认证 2FA', 'Two-factor authentication'),
      sub: s.enabled ? L('WebUI 登录需要一次性验证码', 'A one-time code is required to sign in') : L('为 WebUI 登录增加 TOTP 一次性验证码', 'Add TOTP one-time codes to WebUI sign-in'),
      body: `<div class="ui-fields">
        <label class="ui-switch-row"><input type="checkbox" data-f="enabled"${s.enabled ? ' checked' : ''}><span class="sw-rail"></span>
          <span class="sw-txt"><b>${esc(L('启用 2FA', 'Enable 2FA'))}</b><small>${esc(L('兼容 Google Authenticator / 1Password 等 TOTP 应用', 'Works with Google Authenticator / 1Password and other TOTP apps'))}</small></span></label>
        <div class="ui-field full twofa-secret"${s.enabled ? ' hidden' : ''}><span>${esc(L('密钥与二维码', 'Secret & QR code'))}</span>
          <div class="twofa-qr"><canvas data-f="qr" width="220" height="220"></canvas>
            <div class="qr-hint"><b>${esc(L('用验证器扫描二维码', 'Scan with your authenticator'))}</b>${esc(L('也可手动输入下方密钥。若曾扫过旧二维码，请先在验证器中删除旧的 ROS-Center 条目再重新扫描，避免输入过期验证码。', 'Or enter the secret below manually. If you scanned an old QR before, delete the old ROS-Center entry in your authenticator first, then re-scan to avoid stale codes.'))}</div></div>
          <code data-f="secret">—</code>
          <div class="twofa-secret-actions"><button class="ui-btn tiny" type="button" data-copy>${esc(L('复制密钥', 'Copy secret'))}</button><button class="ui-btn tiny" type="button" data-regen>${esc(L('重新获取密钥', 'Regenerate key'))}</button></div></div>
        <label class="ui-field full"><span>${esc(L('6 位验证码', '6-digit code'))}</span><input data-f="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="000000"></label>
      </div>
      <div class="notice blue" style="margin-top:12px">${ic('shield')}<div>${esc(L('开启或关闭都需要输入当前密钥生成的验证码。请将手机时间设为自动同步，并输入验证器中最新刷新的 6 位码（允许 ±60 秒误差）。', 'Both enabling and disabling require a valid code. Set your phone time to auto-sync and enter the latest 6-digit code (±60s tolerance).'))}</div></div>`,
      foot: `<button class="ui-btn" type="button" data-cancel>${esc(L('取消', 'Cancel'))}</button><button class="ui-btn primary" type="button" data-save>${esc(L('应用', 'Apply'))}</button>`,
      onMount(m) {
        const cb = m.querySelector('[data-f="enabled"]');
        const secretBox = m.querySelector('.twofa-secret');
        const secretEl = m.querySelector('[data-f="secret"]');
        let secret = '';
        const show = () => { secretBox.hidden = !!s.enabled; };
        const fetchSecret = async () => {
          try {
            const r = await api('/api/auth/2fa/setup', { method: 'POST' });
            secret = r.secret || '';
            secretEl.textContent = secret || '—';
            const cv = m.querySelector('[data-f="qr"]');
            if (cv && r.otpauth) {
              if (!qrTo(cv, r.otpauth, 220)) { const qr = cv.closest('.twofa-qr'); if (qr) qr.hidden = true; }
            }
          } catch (e) { toast((e && e.message) || L('获取密钥失败', 'Setup failed'), 'err'); }
        };
        show();
        if (!s.enabled) fetchSecret();
        cb.onchange = async () => {
          if (!cb.checked) { show(); return; }
          if (!secret) await fetchSecret();
          show();
        };
        m.querySelector('[data-copy]').onclick = () => copyText(secret || secretEl.textContent);
        const regen = m.querySelector('[data-regen]');
        if (regen) regen.onclick = async () => { await fetchSecret(); toast(L('已生成新密钥，请重新扫描', 'New key generated — re-scan the QR'), 'ok'); };
        m.querySelector('[data-cancel]').onclick = () => UI.closeModal();
        m.querySelector('[data-save]').onclick = async () => {
          const code = m.querySelector('[data-f="code"]').value.trim();
          if (!/^\d{6}$/.test(code)) { toast(L('请输入 6 位验证码', 'Enter the 6-digit code'), 'err'); return; }
          if (!s.enabled && !secret) { toast(L('请先获取密钥', 'Get the secret first'), 'err'); return; }
          try {
            await api('/api/auth/2fa/' + (cb.checked ? 'enable' : 'disable'), {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(cb.checked ? { secret, code } : { code })
            });
            UI.closeModal();
            toast(cb.checked ? L('2FA 已启用', '2FA enabled') : L('2FA 已关闭', '2FA disabled'), 'ok');
            await loadUsersData(true);
            if (state.section === 'webuiSettings') { WEBUI.loadedAt = 0; await loadWebuiData(true); }
          } catch (e) { toast((e && e.message) || L('操作失败', 'Failed'), 'err'); }
        };
      }
    });
  }
  function openGroupForm(g) {
    const isNew = !g;
    const editable = isNew || groupEditable(g);
    const policy = String((g && g.policy) || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
    const rows = rosPolicies().map(([key, zh, desc]) => `<label class="perm-row${editable ? '' : ' is-disabled'}">
      <input type="checkbox" data-p="${key}"${policy.includes(key) ? ' checked' : ''}${editable ? '' : ' disabled'}>
      <span class="perm-name">${esc(zh)}</span><small>${esc(desc)}</small><code>${ex(key)}</code></label>`).join('');
    UI.openModal({
      title: isNew ? L('添加用户组', 'Add group') : (L('编辑用户组', 'Edit group') + ' · ' + ex(g.name)),
      sub: isNew ? L('新建 RouterOS 用户组 /user/group', 'Create a RouterOS group /user/group') : (editable ? L('修改会直接写入 RouterOS /user/group', 'Changes are written to RouterOS /user/group') : L('当前账户权限不足，字段只读', 'Current account has insufficient permission; fields are read-only')),
      body: `${isNew ? `<div class="ui-fields"><label class="ui-field full"><span>${esc(L('组名', 'Group name'))}<em>*</em></span><input data-f="name" autocomplete="off" placeholder="${esc(L('例如 operators', 'e.g. operators'))}"></label></div>` : ''}
        <div class="perm-grid">${rows}</div>
        <div class="ui-fields" style="margin-top:12px">
          <label class="ui-field full"><span>${esc(L('备注', 'Comment'))}</span><input data-f="comment" value="${ex(g && g.comment || '')}"${editable ? '' : ' disabled'}></label>
        </div>`,
      foot: `<button class="ui-btn" type="button" data-cancel>${esc(L('关闭', 'Close'))}</button>${editable ? `<button class="ui-btn primary" type="button" data-save>${esc(isNew ? L('添加', 'Add') : L('保存', 'Save'))}</button>` : ''}`,
      onMount(m) {
        m.querySelector('[data-cancel]').onclick = () => UI.closeModal();
        const save = m.querySelector('[data-save]');
        if (save) save.onclick = async () => {
          const selected = Array.from(m.querySelectorAll('[data-p]')).filter((x) => x.checked).map((x) => x.dataset.p);
          const values = { policy: selected.join(','), comment: m.querySelector('[data-f="comment"]').value.trim() };
          if (isNew) {
            const name = m.querySelector('[data-f="name"]').value.trim();
            if (!name) { toast(L('组名不能为空', 'Group name is required'), 'err'); return; }
            values.name = name;
          }
          try {
            await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(isNew
                ? { section: 'userGroups', action: 'add', values }
                : { section: 'userGroups', action: 'set', ids: [g['.id'] || g.name], values }) });
            UI.closeModal(); toast(isNew ? L('用户组已添加', 'Group added') : L('用户组已更新', 'Group updated'), 'ok');
            await loadUsersData(true); paintUsersPanel();
          } catch (e) { toast((e && e.message) || L('保存失败', 'Save failed'), 'err'); }
        };
      }
    });
  }

  /* ---------- 设备与固件 ---------- */
  const isDemo = (s) => !!(s && (s.mode === 'demo' || s.forceDemo));
  const isLive = (s) => !!(s && (s.connected || s.mode === 'live')) || isDemo(s);
  /* 版本比较：以在线设备的最高固件版本为「最新」基准，逐台判定 正常 / 待更新 / 离线。
     设置仍以左上角主路由切换为准，这里只做只读状态归类（设计稿 devices.html 同款语义）。 */
  function verTuple(v) { return String(v || '').split(/[.\-]/).map((x) => num(x, 0)); }
  function verCmp(a, b) {
    const x = verTuple(a), y = verTuple(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return 0;
  }
  function latestFirmware() {
    let best = '';
    for (const d of (DV.rows || [])) {
      const s = d.status || {};
      if (!isLive(s) || s.enabled === false) continue;
      const v = String(s.version || '').trim();
      if (v && verCmp(v, best) > 0) best = v;
    }
    return best;
  }
  function devStatusCell(d, best) {
    const s = d.status || {};
    if (s.enabled === false) return st('muted', L('已禁用', 'Disabled'));
    if (!isLive(s) && s.mode !== 'connecting') return st('muted', L('离线', 'Offline'));
    if (s.mode === 'connecting' && !s.version) return st('amber', L('连接中', 'Connecting'));
    const v = String(s.version || '').trim();
    if (best && v && verCmp(v, best) < 0) return '<span class="badge reject">' + esc(L('待更新', 'Update available')) + '</span>';
    return st('green', L('正常', 'Online'));
  }
  function curDev() { return (state.devices || []).find((d) => d.id === state.deviceId) || (state.devices || [])[0] || null; }
  /* 备份页汇总所有设备的配置备份；DV.bkFilter 仅作为查看过滤，不再让后点设备顶掉先点设备 */
  function bkDeviceId() { return DV.bkFilter && DV.bkFilter !== 'all' ? DV.bkFilter : (state.deviceId || ((state.devices || [])[0] || {}).id || ''); }
  function bkDevice() { return (state.devices || []).find((d) => d.id === bkDeviceId()) || curDev(); }
  function bkDevices() {
    const all = state.devices || [];
    const on = all.filter((d) => (d.status || {}).enabled !== false);
    return on.length ? on : all;
  }
  async function fetchAllBackupFiles() {
    const errs = [];
    const merged = [];
    await Promise.all(bkDevices().map(async (d) => {
      try {
        const fl = await api('/api/backup/files?device=' + encodeURIComponent(d.id));
        if (fl && fl.error) { errs.push(d.name + ': ' + fl.error); return; }
        for (const f of ((fl && fl.files) || [])) merged.push(Object.assign({}, f, { device: d.id, deviceName: d.name }));
      } catch (e) { errs.push(d.name + ': ' + ((e && e.message) || e)); }
    }));
    merged.sort((a, b) => (num(b.ts) || Date.parse(b.created || 0) || 0) - (num(a.ts) || Date.parse(a.created || 0) || 0));
    return { files: merged, errs };
  }
  function rosVersion() {
    const r = state.latest && state.latest.resource;
    const v = r && r.version ? String(r.version) : '';
    return v ? v.replace(/\s*\(.*?\)\s*$/, '') : '';
  }
  function activeStatus() { const d = curDev(); return (d && d.status) || {}; }
  function dvFiltered() {
    const q = DV.q.trim().toLowerCase();
    return (DV.rows || []).filter((d) => {
      const s = d.status || {};
      const on = isLive(s) && s.enabled !== false;
      if (DV.filter === 'online' && !on) return false;
      if (DV.filter === 'offline' && (on || s.enabled === false)) return false;
      if (DV.filter === 'disabled' && s.enabled !== false) return false;
      if (!q) return true;
      return [d.name, d.host, s.mode, s.error].some((x) => String(x || '').toLowerCase().includes(q));
    });
  }
  function pendingUpdates() {
    const best = latestFirmware();
    if (!best) return 0;
    return (DV.rows || []).filter((d) => {
      const s = d.status || {};
      if (s.enabled === false || !isLive(s)) return false;
      const v = String(s.version || '').trim();
      return v && verCmp(v, best) < 0;
    }).length;
  }
  function devKpis() {
    const rows = DV.rows || [];
    const total = rows.length;
    const online = rows.filter((d) => isLive(d.status) && (d.status || {}).enabled !== false).length;
    const enabled = rows.filter((d) => (d.status || {}).enabled !== false).length;
    const ver = rosVersion() || '—';
    const mismatch = pendingUpdates();
    const hasUp = !!(DV.up && DV.up.status && DV.up.status.ok && DV.up.status.hasUpdate);
    const updates = mismatch + (hasUp ? 1 : 0);
    const bk = DV.backup;
    const bkCount = Array.isArray(DV.files) && DV.files.length ? DV.files.length : (bk ? 1 : 0);
    const bkLatest = (Array.isArray(DV.files) && DV.files[0]) || bk;
    const as = activeStatus();
    return [
      kpiCard({ label: L('设备总数', 'Devices'), icon: 'device', color: 'blue', num: String(total),
        state: { dot: online ? 'green' : 'muted', text: `${online} ${L('在线', 'online')}` },
        foot: [`${enabled} ${L('启用', 'enabled')}`, `${total - enabled} ${L('禁用', 'disabled')}`] }),
      kpiCard({ label: L('系统版本', 'RouterOS'), icon: 'layers', color: 'teal', num: ver,
        state: hasUp ? { dot: 'amber', text: L('可更新', 'Update') } : { dot: 'green', text: L('最新', 'Up to date') },
        foot: [L('路由器固件', 'Router firmware'), as.uptime != null ? fmtUptime(as.uptime) : L('未连接', 'Offline')] }),
      kpiCard({ label: L('可用更新', 'Updates'), icon: 'download', color: 'amber', num: String(updates),
        state: { dot: updates ? 'amber' : 'green', text: updates ? L('待处理', 'Pending') : L('无待处理', 'None') },
        foot: [`${L('固件', 'Firmware')} ${mismatch}`, `${L('控制台', 'Console')} ${hasUp ? 1 : 0}`] }),
      kpiCard({ label: L('配置备份', 'Backups'), icon: 'layers', color: 'violet', num: String(bkCount), unit: bkCount ? L('份', '') : '',
        state: bkCount ? { dot: 'green', text: L('可恢复', 'Restorable') } : { dot: 'muted', text: L('暂无', 'None') },
        foot: [bkLatest ? fmtTs(bkLatest.at || bkLatest.time) : L('尚未备份', 'No backup'), bkLatest ? String(bkLatest.name || '').slice(0, 26) : L('设备菜单 · 配置导出', 'Device menu · Export')] })
    ].join('');
  }
  function devTable() {
    const rows = dvFiltered();
    const best = latestFirmware();
    const activeId = state.deviceId;
    const body = rows.map((d) => {
      const s = d.status || {};
      const dv = String(s.version || (d.id === activeId ? rosVersion() : '') || '').trim();
      return `<tr data-act="row-open" data-row="dev" data-id="${ex(d.id)}" title="${esc(L('点击编辑', 'Click to edit'))}">
        <td data-label="${esc(L('设备', 'Device'))}"><div class="if-name"><span class="if-badge eth">rtr</span><span><b>${ex(d.name)}${d.id === activeId ? ' <span class="active-mark" title="' + esc(L('当前主路由', 'Active router')) + '">●</span>' : ''}</b><small class="mono">${ex(d.host)}:${ex(d.port)}</small></span></div></td>
        <td data-label="${esc(L('类型', 'Type'))}"><span class="chain">${esc(L('路由器', 'Router'))}</span></td>
        <td data-label="${esc(L('IP 地址', 'IP address'))}"><span class="addr">${ex(d.host)}</span></td>
        <td data-label="${esc(L('系统 / 固件', 'System'))}"><span class="pg-verline">${dv ? 'RouterOS <b>' + ex(dv) + '</b>' : '<s>—</s>'}</span></td>
        <td class="r" data-label="${esc(L('在线时长', 'Uptime'))}"><span class="num">${s.uptime != null ? ex(fmtUptime(s.uptime)) : '—'}</span></td>
        <td data-label="${esc(L('状态', 'Status'))}">${devStatusCell(d, best)}</td>
        <td class="row-actions-cell" data-label="${esc(L('操作', 'Actions'))}"><button class="row-more" type="button" data-act="dev-more" data-id="${ex(d.id)}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td>
      </tr>`;
    }).join('');
    const addBtn = can('device:manage') ? `<button class="btn primary" type="button" data-act="dev-add">${ic('plus')}${esc(L('添加设备', 'Add device'))}</button>` : '';
    const empty = `<tr><td colspan="7">${emptyBox(DV.q ? L('没有匹配的设备', 'No matching device') : L('还没有设备', 'No devices yet'), DV.q ? L('试试其它关键词', 'Try another keyword') : L('添加一台 RouterOS 设备开始使用', 'Add a RouterOS device to begin'), addBtn)}</td></tr>`;
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:24%"><col style="width:12%"><col style="width:17%"><col style="width:19%"><col style="width:13%"><col style="width:11%"><col></colgroup>
      <thead><tr><th>${esc(L('设备', 'Device'))}</th><th>${esc(L('类型', 'Type'))}</th><th>${esc(L('IP 地址', 'IP address'))}</th><th>${esc(L('系统 / 固件', 'System / firmware'))}</th><th class="r">${esc(L('在线时长', 'Uptime'))}</th><th>${esc(L('状态', 'Status'))}</th><th></th></tr></thead>
      <tbody>${body || empty}</tbody></table></div>
      <div class="table-foot"><span>${L('显示', 'Showing')} ${rows.length} / ${(DV.rows || []).length} ${L('台', 'devices')} · ${L('ro-center 设备注册表', 'ros-center device registry')}</span><span class="mono">${relTimeT(DV.loadedAt)}</span></div>`;
  }
  function firmwarePanel() {
    /* 设计稿固件 tab：按设备列出固件版本与可更新状态，不罗列软件包。
       以最近一次真实 fwCheck 结果为准；未扫描时回退到在线设备最高版本基准。 */
    const best = latestFirmware();
    const rows = (DV.rows || []).filter((d) => {
      const s = d.status || {};
      return s.enabled !== false && (isLive(s) || String(s.version || ''));
    });
    const items = rows.map((d) => {
      const s = d.status || {};
      const scan = (DV.fwScan || {})[d.id] || null;
      const busy = !!(DV.fwBusy || {})[d.id];
      const installing = !!(DV.fwInstalling || {})[d.id];
      const v = String((scan && scan.installed) || s.version || '').trim() || '—';
      const target = (scan && scan.latest) || best;
      const outdated = scan ? !!scan.available : !!(best && v !== '—' && verCmp(v, best) < 0);
      const canAct = canWrite() && isLive(s) && s.enabled !== false;
      const stateBadge = installing
        ? `<span class="badge info spin-badge">${ic('refresh')}${esc(L('更新中', 'Updating'))}</span>`
        : busy
          ? `<span class="badge info spin-badge">${ic('refresh')}${esc(L('扫描中', 'Scanning'))}</span>`
        : outdated
          ? `<span class="badge reject">${esc(L('待更新', 'Update available'))}</span>`
          : (scan && scan.checking)
            ? `<span class="badge neutral" title="${ex(String(scan.status || '').trim())}">${esc(/error|fail|timeout|could not resolve/i.test(String(scan.status || '')) ? L('检查失败', 'Check failed') : L('检测中', 'Checking'))}</span>`
            : (scan || v !== '—') ? `<span class="badge allow">${esc(L('最新', 'Up to date'))}</span>` : `<span class="badge neutral">${esc(L('未检测', 'Not scanned'))}</span>`;
      return `<div class="update-item${busy ? ' is-scanning' : ''}">
        <span class="update-ico">${ic('download')}</span>
        <div class="update-main"><b>${ex(d.name)}</b><small>${ex(s.board || L('RouterOS', 'RouterOS'))} · ${esc(L('stable 通道', 'stable channel'))}</small></div>
        <span class="update-ver"><i>${ex(v)}</i>${outdated && target && target !== v ? '<span>→</span><b>' + ex(target) + '</b>' : ''}</span>
        ${installing ? `<button class="btn-xs" type="button" disabled>${ic('download')}${esc(L('更新中', 'Updating'))}</button>` : outdated && canAct ? `<button class="btn-xs primary" type="button" data-act="dev-fw-install" data-id="${ex(d.id)}">${ic('download')}${esc(L('更新', 'Update'))}</button>` : ''}
        ${stateBadge}
      </div>`;
    });
    const app = DV.up && DV.up.status;
    const hasUp = !!(app && app.ok && app.hasUpdate);
    if (hasUp) {
      items.push(`<div class="update-item">
        <span class="update-ico">${ic('download')}</span>
        <div class="update-main"><b>ROS Center ${esc(L('控制台', 'console'))}</b><small>${esc(L('WebUI 应用更新', 'WebUI app update'))}</small></div>
        <span class="update-ver"><i>${ex((DV.up.runtime || {}).version || '—')}</i><span>→</span><b>${ex((app.latest || {}).version || '')}</b></span>
        <button class="btn-xs" type="button" data-act="dev-open-updates">${esc(L('查看', 'Open'))}</button>
      </div>`);
    }
    const pending = items.filter((x) => x.indexOf('badge reject') >= 0).length;
    return `<div class="update-list">${items.join('') || '<div class="ui-menu-empty">' + esc(L('暂无设备固件信息', 'No firmware data')) + '</div>'}</div>
      <div class="table-foot"><span>${pending} ${L('台待更新', 'pending updates')} · ${rows.length} ${L('台设备', 'devices')}</span>
        ${canWrite() ? `<button class="link link-btn" type="button" data-act="dev-check">${ic('refresh')}${esc(L('扫描全部固件', 'Scan all firmware'))}</button>` : ''}</div>`;
  }
  function fmtSize(bytes) {
    const n = num(bytes);
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }
  function backupPanel() {
    const all = DV.files || [];
    const filter = DV.bkFilter || 'all';
    const files = filter === 'all' ? all : all.filter((f) => f.device === filter);
    const scopeName = filter === 'all' ? L('全部设备', 'All devices') : (((state.devices || []).find((d) => d.id === filter) || {}).name || L('当前设备', 'Current device'));
    if (DV.filesErr && !all.length) {
      return `<div class="pg-empty">${ic('device')}<b>${esc(L('无法读取备份', 'Cannot read backups'))}</b><div>${ex(DV.filesErr)}</div>
        <button class="btn" type="button" data-act="dev-load-backups">${ic('refresh')}${esc(L('重试', 'Retry'))}</button></div>`;
    }
    if (!files.length) {
      return `<div class="pg-empty">${ic('download')}<b>${esc(all.length ? L('该设备暂无备份', 'No backups for this device') : L('还没有配置备份', 'No config backups yet'))}</b><div>${esc(L('在设备清单的三点菜单中选择「配置导出 · rsc」或「备份 · .backup」，完成后会自动出现在这里。', 'Use “Export config · rsc” or “Backup · .backup” in a device’s menu; finished files appear here automatically.'))}</div></div>
        <div class="table-foot"><span>${ex(scopeName)} · ${L('实时读取路由器 /flash，与 winbox 文件列表一致', 'Live from router /flash, in sync with winbox')}</span><span class="mono">.rsc · .backup</span></div>`;
    }
    const rows = files.map((f) => {
      const ts = f.ts ? fmtTs(f.ts) : (f.created || '—');
      const isSys = f.type === 'system';
      return `<tr>
        <td data-label="${esc(L('备份文件', 'Backup file'))}"><span class="cell"><b>${ex(f.name)}</b><small>${esc(isSys ? L('系统备份', 'System') : L('配置备份', 'Config'))} · ${esc(f.method === 'auto' ? L('自动', 'Auto') : L('手动', 'Manual'))}</small></span></td>
        <td data-label="${esc(L('设备', 'Device'))}"><span class="chain">${ex(f.deviceName || '—')}</span></td>
        <td data-label="${esc(L('时间', 'Time'))}"><span class="num">${ex(ts)}</span></td>
        <td class="r" data-label="${esc(L('大小', 'Size'))}"><span class="num">${ex(fmtSize(f.size))}</span></td>
        <td data-label="${esc(L('方式', 'Type'))}"><span class="badge ${f.method === 'auto' ? 'neutral' : 'info'}">${esc(f.method === 'auto' ? L('自动', 'Auto') : L('手动', 'Manual'))}<span class="bk-kind">${esc(isSys ? L('系统备份', 'System') : L('配置备份', 'Config'))}</span></span></td>
        <td class="row-actions-cell" data-label="${esc(L('操作', 'Actions'))}"><span class="row-actions-inline"><button class="row-more" type="button" data-act="dev-bk-download" data-name="${ex(f.name)}" data-device="${ex(f.device || '')}" title="${esc(L('下载', 'Download'))}">${ic('download')}</button><button class="row-more" type="button" data-act="dev-bk-more" data-name="${ex(f.name)}" data-kind="${ex(f.type)}" data-device="${ex(f.device || '')}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></span></td>
      </tr>`;
    }).join('');
    const total = files.reduce((n, f) => n + num(f.size), 0);
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:30%"><col style="width:14%"><col style="width:18%"><col style="width:12%"><col style="width:16%"><col></colgroup>
      <thead><tr><th>${esc(L('备份文件', 'Backup file'))}</th><th>${esc(L('设备', 'Device'))}</th><th>${esc(L('时间', 'Time'))}</th><th class="r">${esc(L('大小', 'Size'))}</th><th>${esc(L('方式', 'Type'))}</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table></div>
      <div class="table-foot"><span>${ex(scopeName)} · ${L('实时读取 · 共', 'Live ·')} ${files.length} ${L('份', 'files')} · ${L('与 winbox 同步', 'in sync with winbox')}</span><span class="mono">${ex(fmtSize(total))}</span></div>`;
  }
  function devRail() {
    const r = (state.latest && state.latest.resource) || {};
    const cpu = num(r['cpu-load'], 0);
    const totalMem = num(r['total-memory']), freeMem = num(r['free-memory']);
    const totalHdd = num(r['total-hdd-space']), freeHdd = num(r['free-hdd-space']);
    const memPct = totalMem ? Math.round((totalMem - freeMem) / totalMem * 100) : 0;
    const dskPct = totalHdd ? Math.round((totalHdd - freeHdd) / totalHdd * 100) : 0;
    const temp = r.temperature != null && r.temperature !== '' ? num(r.temperature) : null;
    const health = (state.latest && state.latest.resource)
      ? st('green', L('健康', 'Healthy')) : st('muted', L('等待数据', 'Waiting'));
    const dev = curDev();
    const as = activeStatus();
    const up = as.uptime != null ? fmtUptime(as.uptime) : '—';
    const bk = DV.backup;
    const app = DV.up && DV.up.status;
    const hasUp = !!(app && app.ok && app.hasUpdate);
    const ver = rosVersion() || '—';
    const events = [];
    if (bk) events.push({ dot: '', title: L('配置备份成功', 'Configuration backed up'), sub: `${bk.name || ''} · ${fmtTs(bk.at)}` });
    events.push({ dot: 'teal', title: L('当前设备', 'Active device'), sub: `${dev ? dev.name : '—'} · ${isLive(as) ? L('在线', 'online') : L('离线', 'offline')}` });
    events.push({ dot: 'violet', title: L('RouterOS 版本', 'RouterOS version'), sub: ver });
    return `
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('系统状态', 'System status'))}</h2><div class="card-sub">${ex(dev ? dev.name : '—')} · ${esc(L('已运行', 'up'))} ${ex(up)}</div></div>${health}</div>
        <div class="rail-body">
          <div class="health">
            <div class="health-row"><span>CPU</span><span class="bar"><i style="width:${Math.max(2, Math.min(100, cpu))}%"></i></span><b>${cpu}%</b></div>
            <div class="health-row"><span>${esc(L('内存', 'Memory'))}</span><span class="bar"><i style="width:${Math.max(2, Math.min(100, memPct))}%"></i></span><b>${memPct}%</b></div>
            <div class="health-row"><span>${esc(L('存储', 'Disk'))}</span><span class="bar"><i style="width:${Math.max(2, Math.min(100, dskPct))}%"></i></span><b>${dskPct}%</b></div>
          </div>
          <div class="hairline"></div>
          <div class="kv"><span>${esc(L('温度', 'Temperature'))}</span><b>${temp != null ? ex(temp + '°C') : '—'}</b></div>
          <div class="kv"><span>${esc(L('架构', 'Architecture'))}</span><b>${ex(r['architecture-name'] || r['board-name'] || '—')}</b></div>
        </div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('固件通道', 'Firmware channel'))}</h2><div class="card-sub">${esc(L('已安装组件与更新策略', 'Installed components'))}</div></div><span class="badge ${hasUp ? 'reject' : 'allow'}">${esc(hasUp ? L('有更新', 'Update') : 'stable')}</span></div>
        <div class="rail-body">
          <div class="kv"><span>${esc(L('当前版本', 'Current'))}</span><b class="mono">${ex(ver)}</b></div>
          <div class="kv"><span>${esc(L('待更新设备', 'Pending'))}</span><b>${pendingUpdates()}</b></div>
          <div class="kv"><span>${esc(L('控制台版本', 'Console'))}</span><b class="mono">${ex((DV.up && DV.up.runtime && DV.up.runtime.version) || '—')}</b></div>
          <div class="kv"><span>${esc(L('上次检查', 'Checked'))}</span><b>${relTimeT(DV.loadedAt)}</b></div>
          ${hasUp ? `<div class="notice blue">${ic('download')}<div>${L('控制台有新版本，可在「更新」页查看详情。', 'A new console version is available on the Updates page.')}</div></div>
          <a class="link" href="javascript:void 0" data-act="dev-open-updates">${esc(L('查看更新', 'View update'))}${ic('chevron')}</a>`
          : `<div class="notice green">${ic('check')}<div>${esc(L('所有组件均已同步。', 'All components are in sync.'))}</div></div>`}
        </div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('配置历史', 'Configuration history'))}</h2><div class="card-sub">${esc(L('最近变更与备份', 'Recent changes'))}</div></div><span class="status">${esc(L('审计', 'Audit'))}</span></div>
        <div class="rail-body tight"><div class="timeline">
          ${events.map((e) => `<div class="tl-item"><span class="tl-dot"${e.dot ? ` style="background:var(--v2-${e.dot});box-shadow:0 0 0 3px var(--v2-${e.dot}-soft)"` : ''}></span><div><b>${ex(e.title)}</b><small>${ex(e.sub)}</small></div></div>`).join('')}
        </div></div>
      </section>`;
  }
  function devToolbarHtml(tab) {
    if (tab === 'backup') {
      const all = DV.files || [];
      const cur = DV.bkFilter || 'all';
      const ids = ['all'].concat(bkDevices().map((d) => d.id));
      const chips = ids.map((id) => {
        const cnt = id === 'all' ? all.length : all.filter((f) => f.device === id).length;
        const label = id === 'all' ? L('全部', 'All') : (((state.devices || []).find((d) => d.id === id) || {}).name || id);
        return `<button class="chip${cur === id ? ' on' : ''}" type="button" data-act="dev-bk-chip" data-device="${ex(id)}">${esc(label)} <b>${cnt}</b></button>`;
      }).join('');
      const note = (DV.filesErrs && DV.filesErrs.length) ? DV.filesErrs.join('；') : L('配置备份 .rsc · 全部设备实时同步', 'Config backups .rsc · all devices live');
      return `<div class="toolbar"><div class="chips">${chips}</div><span class="spacer"></span><span class="toolbar-note">${esc(note)}</span></div>`;
    }
    if (tab !== 'devices') return '';
    const rows = DV.rows || [];
    const offline = rows.filter((d) => !isLive(d.status) && (d.status || {}).enabled !== false).length;
    return `<div class="toolbar">
          <label class="field">${ic('search')}<input id="pgDevSearch" value="${esc(DV.q)}" placeholder="${esc(L('搜索设备、IP 或固件版本…', 'Search device, IP or firmware…'))}" aria-label="${esc(L('搜索设备', 'Search devices'))}"></label>
          <div class="chips">
            <button class="chip${DV.filter === 'all' ? ' on' : ''}" type="button" data-act="dev-chip" data-filter="all">${esc(L('全部', 'All'))} <b>${rows.length}</b></button>
            <button class="chip${DV.filter === 'online' ? ' on' : ''}" type="button" data-act="dev-chip" data-filter="online">${esc(L('在线', 'Online'))} <b>${rows.filter((d) => isLive(d.status) && (d.status || {}).enabled !== false).length}</b></button>
            <button class="chip${DV.filter === 'offline' ? ' on' : ''}" type="button" data-act="dev-chip" data-filter="offline">${esc(L('离线', 'Offline'))} <b>${offline}</b></button>
            <button class="chip${DV.filter === 'disabled' ? ' on' : ''}" type="button" data-act="dev-chip" data-filter="disabled">${esc(L('已禁用', 'Disabled'))} <b>${rows.filter((d) => (d.status || {}).enabled === false).length}</b></button>
          </div>
          <span class="spacer"></span><span class="toolbar-note">${esc(DV.err ? DV.err : DV.note || L('数据来自 ros-center', 'From ros-center'))}</span>
          ${can('device:manage') ? `<button class="btn primary" type="button" data-act="dev-add">${ic('plus')}${esc(L('添加设备', 'Add device'))}</button>` : ''}
        </div>`;
  }
  function devicesHtml() {
    const rows = DV.rows || [];
    const offline = rows.filter((d) => !isLive(d.status) && (d.status || {}).enabled !== false).length;
    const tab = DV.tab;
    return `<div class="page-head">
      <div><h1>${esc(L('设备与固件', 'Devices & firmware'))}</h1><div class="meta"><span>${esc(L('主路由', 'Primary'))}</span><span class="sep"></span><span id="pgDevMetaCount">${rows.length} ${esc(L('台设备', 'devices'))}</span><span class="sep"></span><span>${esc(L('版本与备份集中管理', 'Versions & backups'))}</span></div></div>
      <div class="actions">
        ${canWrite() ? `<button class="btn ghost" type="button" data-act="dev-check">${ic('refresh')}${esc(L('检查更新', 'Check updates'))}</button>` : ''}
      </div>
    </div>
    <div class="grid align-start">
      <section class="kpis" id="pgDevKpis">${DV.rows ? devKpis() : ''}</section>
      <section class="card span8">
        <div class="card-head"><div><h2 class="card-title">${esc(L('设备清单', 'Device list'))}</h2><div class="card-sub">${esc(L('ros-center 注册设备 · 按当前连接状态', 'Registered devices · live status'))}</div></div>
          <div class="card-head-actions">
            ${DV.rows ? (offline ? st('amber', `${offline} ${L('台离线', 'offline')}`) : st('green', L('全部在线', 'All online'))) : st('muted', L('加载中', 'Loading'))}
          </div></div>
        <div class="panel-tabs">
          <button class="panel-tab${tab === 'devices' ? ' on' : ''}" type="button" data-act="dev-tab" data-tab="devices">${esc(L('设备', 'Devices'))}<span class="pt-count">${rows.length}</span></button>
          <button class="panel-tab${tab === 'firmware' ? ' on' : ''}" type="button" data-act="dev-tab" data-tab="firmware">${esc(L('固件', 'Firmware'))}<span class="pt-count">${pendingUpdates()}</span></button>
          <button class="panel-tab${tab === 'backup' ? ' on' : ''}" type="button" data-act="dev-tab" data-tab="backup">${esc(L('备份', 'Backup'))}<span class="pt-count">${DV.files.length}</span></button>
        </div>
        <div id="pgDevToolbar">${devToolbarHtml(tab)}</div>
        <div id="pgDevPanel">
          ${tab === 'devices' ? `<div class="tab-panel on" data-panel="devices">${devTable()}</div>`
            : tab === 'firmware' ? `<div class="tab-panel on" data-panel="firmware">${firmwarePanel()}</div>`
              : `<div class="tab-panel on" data-panel="backup">${backupPanel()}</div>`}
        </div>
      </section>
      <div class="span4 rail" id="pgDevRail">${devRail()}</div>
    </div>`;
  }

  async function loadDevicesData(quiet) {
    if (DV.loading) return;
    DV.loading = true;
    DV.err = '';
    const hadData = !!DV.rows;
    if (!quiet && !hadData) paintDevices();
    try {
      await loadDevices(true, !!quiet);
      DV.rows = state.devices || [];
      DV.statusAt = Date.now();
      /* 设备状态先上屏，不等更新/备份等辅助接口，新增设备的「连接中 → 在线」不会再被拖住 */
      if (state.section === 'devices') { DV.paintSig = statusSig(DV.rows); DV.paintedAt = Date.now(); paintDevices(); }
      const [up, bk, pk, fl, bc] = await Promise.all([
        loadUpdateStatus().catch(() => null),
        api('/api/backup/status').catch(() => null),
        api('/api/config?section=systemPackage').catch(() => null),
        fetchAllBackupFiles().catch(() => ({ files: [], errs: [] })),
        api('/api/backup/config').catch(() => null)
      ]);
      DV.up = up || null;
      DV.backup = (bk && bk.status) || null;
      DV.pkgs = (pk && pk.rows) || [];
      DV.files = (fl && fl.files) || [];
      DV.filesErrs = (fl && fl.errs) || [];
      DV.filesErr = (!DV.files.length && DV.filesErrs.length) ? DV.filesErrs[0] : '';
      DV.filesAt = Date.now();
      if (bc) DV.bkCfg = { name: bc.name || '' };
      if (pk && pk.error) DV.note = pk.error;
      DV.loadedAt = Date.now();
    } catch (e) {
      DV.err = e.message || String(e);
      if (!DV.rows) DV.rows = state.devices || [];
    } finally {
      DV.loading = false;
      if (state.section === 'devices') paintDevices();
    }
  }
  /* 轻量状态刷新：只拉 /api/devices，不被辅助接口阻塞；连接中/离线切换可近似实时上屏 */
  function statusSig(rows) {
    return (rows || []).map((d) => {
      const s = d.status || {};
      return [d.id, d.name, s.mode, s.enabled === false ? 0 : 1, s.connected ? 1 : 0, s.error || '', s.version || '', s.board || ''].join('|');
    }).join('\n');
  }
  async function refreshDeviceStatus() {
    if (DV.statusLoading) return;
    DV.statusLoading = true;
    try {
      const r = await loadDevices(true);
      if (r) { DV.rows = state.devices || []; DV.statusAt = Date.now(); }
    } finally {
      DV.statusLoading = false;
    }
    if (state.section !== 'devices' || !DV.rows) return;
    const sig = statusSig(DV.rows);
    if (sig !== DV.paintSig || Date.now() - DV.paintedAt > 10000) {
      DV.paintSig = sig;
      DV.paintedAt = Date.now();
      paintDevices();
    }
  }
  function paintDevices() {
    if (state.section !== 'devices') return;
    const k = $('pgDevKpis'); if (k) PageRuntime.patch(k, devKpis());
    const p = $('pgDevPanel');
    if (p) {
      PageRuntime.patch(p, DV.tab === 'devices' ? `<div class="tab-panel on" data-panel="devices">${devTable()}</div>`
        : DV.tab === 'firmware' ? `<div class="tab-panel on" data-panel="firmware">${firmwarePanel()}</div>`
          : `<div class="tab-panel on" data-panel="backup">${backupPanel()}</div>`);
    }
    const rail = $('pgDevRail'); if (rail) PageRuntime.patch(rail, devRail());
    if (DV.tab === 'backup') { const tb = $('pgDevToolbar'); if (tb) PageRuntime.patch(tb, devToolbarHtml('backup')); }
    if (DV.tab === 'devices') {
      const note = document.querySelector('.content.pg-devices .toolbar-note');
      if (note) note.textContent = DV.err || DV.note || L('数据来自 ros-center', 'From ros-center');
    }
    const sel = document.querySelector('.content.pg-devices .kpis');
    if (sel) PageRuntime.patch(sel, devKpis());
    paintDevCounts();
    const headState = document.querySelector('.content.pg-devices .card.span8 .card-head .status');
    const rows = DV.rows || [];
    const offline = rows.filter((d) => !isLive(d.status) && (d.status || {}).enabled !== false).length;
    if (headState) PageRuntime.patchOuter(headState, rows.length ? (offline ? st('amber', `${offline} ${L('台离线', 'offline')}`) : st('green', L('全部在线', 'All online'))) : st('muted', L('加载中', 'Loading')));
  }
  function paintDevCounts() {
    const rows = DV.rows || [];
    const meta = $('pgDevMetaCount');
    if (meta) meta.textContent = `${rows.length} ${L('台设备', 'devices')}`;
    const tabs = document.querySelectorAll('.content.pg-devices .panel-tab');
    const tabCounts = [rows.length, pendingUpdates(), DV.files.length];
    tabs.forEach((b, i) => {
      b.classList.toggle('on', b.dataset.tab === DV.tab);
      const c = b.querySelector('.pt-count'); if (c && tabCounts[i] != null) c.textContent = tabCounts[i];
    });
    const counts = [
      rows.length,
      rows.filter((d) => isLive(d.status) && (d.status || {}).enabled !== false).length,
      rows.filter((d) => !isLive(d.status) && (d.status || {}).enabled !== false).length,
      rows.filter((d) => (d.status || {}).enabled === false).length
    ];
    const chips = document.querySelectorAll('.content.pg-devices .chip[data-act="dev-chip"]');
    chips.forEach((c, i) => {
      c.classList.toggle('on', c.dataset.filter === DV.filter);
      const b = c.querySelector('b'); if (b && counts[i] != null) b.textContent = counts[i];
    });
  }
  function paintDevTableOnly() {
    if (state.section !== 'devices' || DV.tab !== 'devices') return;
    const p = $('pgDevPanel');
    if (p) PageRuntime.patch(p, `<div class="tab-panel on" data-panel="devices">${devTable()}</div>`);
    const note = document.querySelector('.content.pg-devices .toolbar-note');
    if (note) note.textContent = DV.err || DV.note || L('数据来自 router', 'From router');
  }

  function openDeviceMenu(id, anchor) {
    const d = (state.devices || []).find((x) => x.id === id);
    if (!d) return;
    const s = d.status || {};
    const isCur = d.id === state.deviceId;
    const items = [
      { label: L('使用此设备', 'Use this device'), icon: 'i-check', checked: isCur, disabled: isCur,
        action: () => useDevice(d.id) },
      { label: L('复制地址', 'Copy address'), icon: 'i-globe', action: () => copyText(d.host) }
    ];
    const canManage = can('device:manage');
    const canBackup = can('device:backup');
    if (canManage) {
      items.splice(1, 0,
        { label: L('重新连接', 'Reconnect'), icon: 'i-refresh', action: () => devAction(d.id, 'reconnect') },
        s.enabled === false
          ? { label: L('启用设备', 'Enable device'), icon: 'i-play', action: () => devAction(d.id, 'enable') }
          : { label: L('禁用设备', 'Disable device'), icon: 'i-pause', action: () => devAction(d.id, 'disable') });
      items.push({ sep: true }, { label: L('编辑连接', 'Edit connection'), icon: 'i-lock', action: () => openDeviceForm(d.id) });
    }
    const backupItem = { label: L('备份 · .backup', 'Backup · .backup'), icon: 'i-layers', disabled: s.enabled === false, action: () => openBackupModal(d) };
    if (canBackup) {
      if (!canManage) items.push({ sep: true });
      items.push({ label: L('配置导出 · rsc', 'Export config · rsc'), icon: 'i-download', disabled: s.enabled === false, action: () => quickBackupDevice(d) });
      if (!canWrite()) items.push(backupItem);
    }
    if (canWrite()) {
      items.push({ label: L('配置导入 · rsc', 'Import config · rsc'), icon: 'i-upload', disabled: s.enabled === false, action: () => openImportBackupModal(d) });
      if (canBackup) items.push(backupItem);
      items.push(
        { sep: true },
        { label: L('重启路由器', 'Reboot router'), icon: 'i-refresh', action: () => devPower(d.id, 'reboot') },
        { label: L('关闭路由器', 'Shutdown router'), icon: 'i-pause', danger: true, action: () => devPower(d.id, 'shutdown') });
    }
    if (canManage) {
      items.push({ sep: true }, { label: L('删除设备', 'Delete device'), icon: 'i-alert', danger: true, action: () => deleteDevice(d) });
    }
    UI.openMenu(anchor, items);
  }
  async function useDevice(id) {
    try {
      const r = await api('/api/devices/' + encodeURIComponent(id) + '/active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (r && r.devices) { state.devices = r.devices; state.devicePrimary = r.activeId || id; }
      if (id !== state.deviceId) await switchDevice(id, true);
      renderDevicePicker();
    } catch (e) { toast(e.message, 'err'); }
    await loadDevicesData(true);
    toast(L('已切换设备', 'Device switched'), 'ok');
  }
  async function devAction(id, action) {
    if (action === 'disable') {
      const ok = await ask(L('禁用设备', 'Disable device'), esc(L('禁用后将停止连接与采集，可在设备菜单中重新启用。', 'The connection and polling will stop; re-enable later from the menu.')), true, L('禁用', 'Disable'));
      if (!ok) return;
    }
    try {
      const r = await api('/api/devices/' + encodeURIComponent(id) + '/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (r && r.devices) { state.devices = r.devices; state.devicePrimary = r.activeId || state.devicePrimary; renderDevicePicker(); }
      toast(action === 'reconnect' ? L('正在重连…', 'Reconnecting…') : action === 'enable' ? L('已启用', 'Enabled') : L('已禁用', 'Disabled'), 'ok');
    } catch (e) { toast(e.message, 'err'); }
    DV.statusAt = 0; DV.loadedAt = 0;
    await loadDevicesData(true);
  }
  async function devPower(id, action) {
    const d = (state.devices || []).find((x) => x.id === id);
    const isReboot = action === 'reboot';
    const ok = await ask(
      isReboot ? L('重启路由器', 'Reboot router') : L('关闭路由器', 'Shutdown router'),
      `<b>${ex(d ? d.name : id)}</b> ${isReboot
        ? L('将立即重启，连接会短暂中断，约 1–3 分钟后恢复。确认继续？', 'will reboot now. The connection drops briefly and returns in ~1–3 minutes. Continue?')
        : L('将立即关机，设备会离线且需要手动加电才能恢复。确认继续？', 'will shut down now. The device goes offline and needs a manual power-on to return. Continue?')}`,
      true, isReboot ? L('重启', 'Reboot') : L('关机', 'Shutdown'));
    if (!ok) return;
    try {
      await api('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, device: id }) });
      toast(isReboot ? L('已下发重启指令', 'Reboot command sent') : L('已下发关机指令', 'Shutdown command sent'), 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }
  async function scanOneFirmware(id) {
    if (!id) return null;
    DV.fwBusy[id] = true;
    if (state.section === 'devices') paintDevices();
    try {
      const r = await api('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'fwCheck', device: id }) });
      const rec = {
        installed: (r && r.installedVersion) || '',
        latest: (r && r.latestVersion) || '',
        available: !!(r && r.available),
        checking: !!(r && r.checking),
        status: (r && r.status) || '',
        at: Date.now(),
      };
      DV.fwScan[id] = rec;
      return rec;
    } finally {
      delete DV.fwBusy[id];
      if (state.section === 'devices') paintDevices();
    }
  }
  async function devFwInstall(id) {
    if ((DV.fwInstalling || {})[id]) return;
    /* 固件下载可能持续数分钟，成功下发后 3 分钟内禁止重复点击，避免重复下载安装包 */
    if (Date.now() - ((DV.fwInstallAt || {})[id] || 0) < 180000) {
      toast(L('固件更新已在下载/安装中，请等待路由器重启完成', 'Firmware update is in progress; wait for the router to reboot'), 'ok');
      return;
    }
    const d = (state.devices || []).find((x) => x.id === id);
    const ok = await ask(L('更新固件', 'Update firmware'), `<b>${ex(d ? d.name : id)}</b> ${L('将从 RouterOS 官方源下载并安装最新固件，下载可能需要几分钟，完成后路由器会重启、连接短暂中断。确认继续？', 'will download and install the latest firmware from RouterOS. Download may take a few minutes, then the router reboots. Continue?')}`, true, L('更新并重启', 'Update & reboot'));
    if (!ok) return;
    DV.fwInstalling[id] = true;
    if (state.section === 'devices') paintDevices();
    try {
      const r = await api('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'fwInstall', device: id }) });
      DV.fwInstallAt[id] = Date.now();
      if (r && r.alreadyRunning) toast(L('固件更新正在后台进行', 'Firmware update is already running'), 'ok');
      showFwProgress(id);
    } catch (e) { toast(e.message, 'err'); }
    finally {
      delete DV.fwInstalling[id];
      if (state.section === 'devices') paintDevices();
    }
  }
  /* 固件更新实时进度：读共享源 fwProgress，页面/弹窗共用同一份，不各自打 RouterOS */
  function showFwProgress(id) {
    const d = (state.devices || []).find((x) => x.id === id);
    const modal = UI.openModal({
      title: L('固件更新', 'Firmware update'),
      sub: d ? ex(d.name) : ex(id),
      body: '<div id="fwProgBox"></div>',
      actions: [{ label: L('关闭', 'Close') }]
    });
    const box = modal && modal.querySelector ? modal.querySelector('#fwProgBox') : null;
    if (!box) return;
    let peakPct = 0;
    const paint = (r) => {
      const phase = (r && r.phase) || 'starting';
      const known = r && typeof r.pct === 'number' && r.pct >= 0;
      /* RouterOS 分组件下载时百分比会回零（78% → 2%），进度条取单调峰值避免观感倒退 */
      if (known && phase !== 'error') peakPct = Math.max(peakPct, Math.min(100, Math.max(0, r.pct)));
      const pending = phase === 'installing' || phase === 'rebooting';
      /* 安装/重启阶段没有可信百分比，封顶 95%；只有版本号核验通过才给 100% */
      const pct = phase === 'done' ? 100 : pending ? Math.min(95, Math.max(peakPct, 90)) : known ? peakPct : 0;
      const cls = phase === 'error' ? ' is-error' : phase === 'done' ? ' is-done' : pending ? ' is-pending' : '';
      const title = phase === 'downloading' ? L('正在下载固件', 'Downloading firmware')
        : phase === 'installing' ? L('正在安装固件', 'Installing firmware')
        : phase === 'rebooting' ? L('等待设备重启并核验版本', 'Waiting for reboot & version check')
        : phase === 'done' ? (r && r.installedVersion ? L('更新完成 · 版本 ', 'Update complete · ') + r.installedVersion : L('更新完成', 'Update complete'))
        : phase === 'error' ? L('更新失败', 'Update failed')
        : phase === 'idle' ? L('未检测到进行中的更新', 'No active update')
        : L('正在下发更新指令', 'Starting firmware update');
      const pctTxt = phase === 'rebooting' ? L('重启中…', 'Rebooting…')
        : phase === 'installing' ? L('安装中…', 'Installing…')
        : phase === 'done' ? '100%'
        : known ? pct + '%' : (phase === 'downloading' ? L('连接官方源…', 'Connecting…') : '');
      const detail = phase === 'error'
        ? esc((r && r.error) || (r && r.status) || '')
        : phase === 'done' ? esc((r && r.status) || '')
        : (r && r.downloaded ? esc(r.downloaded) : esc((r && r.status) || ''));
      PageRuntime.patch(box, `<div class="ui-scan">
        <div class="ui-scan-head"><b>${esc(title)}</b><span>${esc(pctTxt)}</span></div>
        <div class="ui-fw-bar${cls}"><i style="width:${pct}%"></i></div>
        ${detail ? `<div class="ui-scan-results"><div class="ui-scan-row"><span>${detail}</span></div></div>` : ''}
        ${phase === 'downloading' || phase === 'installing' || phase === 'starting'
          ? `<div class="ui-scan-results"><div class="ui-scan-row"><span>${esc(L('请保持页面打开，下载完成前不要关闭；即使关闭浏览器，后台下载仍会继续。', 'Keep this page open; closing the browser will not stop the background download.'))}</span></div></div>` : ''}
        ${phase === 'rebooting'
          ? `<div class="ui-scan-results"><div class="ui-scan-row"><span>${esc(L('设备重启后会自动核对固件版本，确认安装成功才会显示 100%。', 'The firmware version will be verified after reboot before showing 100%.'))}</span></div></div>` : ''}
      </div>`);
    };
    paint({ active: true, phase: 'starting', pct: -1 });
    const timer = PageRuntime.interval(async () => {
      if (!modal.isConnected) { timer.stop(); return; }
      try {
        const r = await window.loadFwProgress(id, true);
        paint(r);
        if (!r || r.active === false || r.phase === 'done' || r.phase === 'error' || r.phase === 'idle') {
          timer.stop();
          if (r && r.phase === 'error') toast((r.error || L('固件更新失败', 'Firmware update failed')), 'err');
          else if (r && r.phase === 'done') toast(L('固件更新完成，版本已核验', 'Firmware update complete; version verified'), 'ok');
          if (state.section === 'devices') loadDevicesShared(true);
        }
      } catch (_) { /* 重启期间短暂不可达，保留上次进度 */ }
    }, 2000, { source: 'fw-progress' });
  }
  async function deleteDevice(d) {
    const ok = await ask(L('删除设备', 'Delete device'), `${L('将从 ros-center 移除', 'Remove from ros-center')} <b>${ex(d.name)}</b> ${L('及其历史统计，不会修改路由器本身。', 'and its statistics. The router itself is not changed.')}`, true, L('删除', 'Delete'));
    if (!ok) return;
    try {
      await api('/api/devices/' + encodeURIComponent(d.id), { method: 'DELETE' });
      toast(L('设备已删除', 'Device deleted'), 'ok');
    } catch (e) { toast(e.message, 'err'); }
    await loadDevicesData(true);
  }
  function openDeviceForm(id) {
    const d = id ? (state.devices || []).find((x) => x.id === id) : null;
    const s = d ? (d.status || {}) : {};
    const f = (key, label, val, ph, type) => `<label class="ui-field"><span>${esc(label)}</span><input data-f="${key}" type="${type || 'text'}" value="${ex(val == null ? '' : val)}" placeholder="${esc(ph || '')}" autocomplete="off"></label>`;
    UI.openModal({
      title: d ? L('编辑设备', 'Edit device') : L('添加设备', 'Add device'),
      sub: L('连接参数只保存在本机 data 目录，不会上传。', 'Connection settings stay in the local data directory.'),
      body: `<div class="ui-fields">
        ${f('name', L('显示名称', 'Name'), d ? d.name : '', L('主路由', 'Primary router'))}
        ${f('host', L('地址', 'Host'), d ? d.host : '', '10.0.0.1')}
        ${f('port', L('API 端口', 'API port'), d ? d.port : 8728, '8728', 'number')}
        ${f('user', L('账号', 'User'), d ? d.user : '', 'admin')}
        ${d ? `<label class="ui-field"><span>${esc(L('密码', 'Password'))}<em>*</em></span><input data-f="password" type="password" autocomplete="new-password" placeholder="${esc(d.hasPassword ? '•'.repeat(Math.min(Math.max(Number(d.passwordLength) || 8, 1), 64)) : L('未设置', 'Not set'))}"><small>${esc(L('仅用于连接认证，不会修改路由器账户密码', 'Connection credential only; does not change the router account password'))}</small></label>`
          : f('password', L('密码', 'Password'), '', '', 'password')}
        <label class="ui-field"><span>${esc(L('流量采集目标（可选）- 用于洞察分类', 'Traffic collector target (optional) - for insight classification'))}</span><input data-f="dpiDst" type="text" value="${ex(d && d.dpiDst ? d.dpiDst : '')}" placeholder="${esc(L('留空自动 · 外网 ROS 填可达 IPv4', 'Blank = auto · routable IPv4 for remote ROS'))}" autocomplete="off"><small>${esc(L('RouterOS 将 IPFIX/TZSP 发往此 IPv4；留空自动推断，外网 ROS 建议填公网 IP 或 WireGuard 地址。', 'RouterOS sends IPFIX/TZSP to this IPv4; leave blank for auto. For remote ROS, use a public IP or WireGuard address.'))}</small></label>
        <label class="ui-switch-row"><input type="checkbox" data-f="tls"${s.tls ? ' checked' : ''}><span class="sw-rail"></span><span class="sw-txt"><b>TLS / API-SSL</b><small>${esc(L('通常端口 8729', 'Usually port 8729'))}</small></span></label>
        <label class="ui-switch-row"><input type="checkbox" data-f="enabled"${d ? (s.enabled !== false ? ' checked' : '') : ''}><span class="sw-rail"></span><span class="sw-txt"><b>${esc(L('启用设备', 'Enable device'))}</b><small>${esc(L('保存后立即建立连接', 'Connect immediately after saving'))}</small></span></label>
      </div>`,
      foot: `<button class="ui-btn" type="button" data-cancel>${esc(L('取消', 'Cancel'))}</button><button class="ui-btn primary" type="button" data-save>${esc(d ? L('保存', 'Save') : L('添加', 'Add'))}</button>`,
      onMount(m) {
        const val = (k) => { const el = m.querySelector('[data-f="' + k + '"]'); return el ? (el.type === 'checkbox' ? el.checked : el.value.trim()) : ''; };
        m.querySelector('[data-cancel]').onclick = () => UI.closeModal();
        m.querySelector('[data-save]').onclick = async () => {
          const body = { name: val('name'), host: val('host'), port: Number(val('port')), user: val('user'), tls: val('tls'), demo: false, enabled: val('enabled') };
          const pwdEl = m.querySelector('[data-f="password"]');
          const pwd = pwdEl ? pwdEl.value : '';
          if (pwd) body.password = pwd;
          if (!body.name || !body.host || !body.user) { toast(L('名称、地址和账号不能为空', 'Name, host and user are required'), 'err'); return; }
          if (!(body.port >= 1 && body.port <= 65535)) { toast(L('端口不正确', 'Invalid port'), 'err'); return; }
          body.dpiDst = val('dpiDst');
          if (body.dpiDst) {
            const parts = body.dpiDst.split('.').map(Number);
            if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255) || parts[0] === 0 || parts[0] === 127) {
              toast(L('采集目标须为 RouterOS 可达的 IPv4（不支持域名与回环地址）', 'Collector target must be a routable IPv4 (no hostname or loopback)'), 'err');
              return;
            }
          }
          if (d && !pwd) {
            const el = m.querySelector('[data-f="password"]');
            if (el) el.focus();
            toast(L('请输入密码', 'Password is required'), 'err');
            return;
          }
          /* 设备密码只用于连接认证：先验证再保存，避免错误密码覆盖已保存的凭据 */
          if (pwd && !body.demo) {
            const btn = m.querySelector('[data-save]');
            if (btn) btn.disabled = true;
            let probe = null;
            try {
              const ctl = typeof AbortController === 'function' ? new AbortController() : null;
              const timer = ctl ? setTimeout(() => ctl.abort(), 4000) : 0;
              const resp = await fetch('/api/devices/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: body.host, port: body.port, user: body.user, password: pwd, tls: body.tls }), signal: ctl ? ctl.signal : undefined });
              if (timer) clearTimeout(timer);
              probe = await resp.json().catch(() => null);
            } catch (e) { probe = null; }
            if (btn) btn.disabled = false;
            if (probe && probe.ok === false) {
              const msg = String(probe.error || '');
              if (/login failed|invalid user/i.test(msg)) {
                toast(L('密码错误，未保存修改', 'Incorrect password, changes not saved'), 'err');
                return;
              }
              toast(L('设备暂时无法连接，设置已保存，将在后台重试', 'Device unreachable; settings saved and will retry in the background'), 'warn');
            }
          }
          try {
            const url = d ? '/api/devices/' + encodeURIComponent(d.id) + '/edit' : '/api/devices';
            const r = await api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            if (r && r.devices) {
              state.devices = r.devices; state.devicePrimary = r.activeId || state.devicePrimary; renderDevicePicker();
              /* 先用响应直接上屏（新增设备立即出现在清单里），再把完整数据标记为待刷新 */
              DV.rows = state.devices; DV.statusAt = Date.now(); DV.loadedAt = 0;
              if (state.section === 'devices') { DV.paintSig = statusSig(DV.rows); DV.paintedAt = Date.now(); paintDevices(); }
            }
            UI.closeModal();
            toast(d ? L('设备已更新', 'Device updated') : L('设备已添加', 'Device added'), 'ok');
            await loadDevicesData(true);
            /* 普通用户连上 RouterOS 即自动配好流量嗅探；非演示设备才会触发（app.js 全局函数按写权限/地址去重） */
            if (!body.demo && body.enabled !== false && typeof window.autoRouterSetup === 'function') {
              window.autoRouterSetup(true);
            }
          } catch (e) { toast(e.message, 'err'); }
        };
      }
    });
  }
  /* 配置导出文件名 = 设备名-当前日期（YYYY-MM-DD）.rsc */
  function todayStamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function safeFileStem(v, fallback) {
    return String(v || '').replace(/[^\p{L}\p{N}_\-]/gu, '') || fallback;
  }
  function configExportName(dev) {
    return safeFileStem(dev && dev.name, 'router') + '-' + todayStamp();
  }
  function configExportPreview(dev) { return configExportName(dev) + '.rsc'; }
  async function refreshBackupFiles(repaint) {
    try {
      const r = await fetchAllBackupFiles();
      DV.files = r.files;
      DV.filesErrs = r.errs;
      DV.filesErr = (!r.files.length && r.errs.length) ? r.errs[0] : '';
    } catch (e) { DV.filesErr = (e && e.message) || L('读取失败', 'Load failed'); }
    DV.filesAt = Date.now();
    if (state.section !== 'devices') return;
    if (repaint && DV.tab === 'backup') paintDevices();
    else paintDevCounts();
  }
  async function afterBackupCreated() {
    DV.tab = 'backup';
    DV.bkFilter = 'all';
    await refreshBackupFiles(true);
    await loadDevicesData(true);
  }
  async function createConfigExport(dev) {
    if (!dev) { toast(L('没有可用设备', 'No device'), 'err'); return; }
    const name = configExportName(dev);
    toast(L('正在导出配置…', 'Exporting config…'));
    try {
      const r = await api('/api/backup/create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'config', name, device: dev.id }),
      });
      const fname = (r && r.fileName) || (name + '.rsc');
      toast(L('配置导出完成', 'Config exported') + ' · ' + fname, 'ok');
      await afterBackupCreated();
    } catch (e) { toast(e.message, 'err'); }
  }
  async function quickBackupDevice(d) {
    if (!d) return;
    const ok = await ask(L('配置导出 · rsc', 'Export config · rsc'),
      `<b>${ex(d.name)}</b> ${L('将导出当前配置，最终文件名为', 'will export the running config as')} <span class="mono">${ex(configExportPreview(d))}</span>。${L('确认继续？', ' Continue?')}`,
      false, L('导出', 'Export'));
    if (!ok) return;
    await createConfigExport(d);
  }
  function openBackupModal(d) {
    if (!d) return;
    const defaultName = safeFileStem(d.name, 'router') + '-' + todayStamp();
    UI.openModal({
      title: L('备份 · .backup', 'Backup · .backup'),
      sub: d.name + ' · ' + L('RouterOS 二进制系统备份（/system backup save）', 'RouterOS binary system backup (/system backup save)'),
      body: `<div class="ui-fields">
        <label class="ui-field full"><span>${esc(L('备份名称', 'Backup name'))}</span>
          <input type="text" data-f="name" value="${ex(defaultName)}" autocomplete="off" spellcheck="false">
          <small>${esc(L('最终文件', 'Final file'))}: <span class="mono" id="bkNamePreview">${ex(defaultName)}.backup</span></small></label>
        <label class="ui-switch-row full"><input type="checkbox" data-f="noenc"><span class="sw-rail"></span>
          <span class="sw-txt"><b>${esc(L('不加密', "Don't encrypt"))}</b><small>${esc(L('加密关闭后备份可直接还原，请仅在隔离环境使用', 'Unencrypted backups restore without a password; use only in isolated environments'))}</small></span></label>
        <label class="ui-field" data-enc="password"><span>${esc(L('加密密码', 'Password'))}</span>
          <input type="password" data-f="password" autocomplete="new-password" placeholder="${esc(L('还原时需输入', 'Required to restore'))}">
          <small>${esc(L('留空时必须勾选「不加密」', 'Required unless “Don’t encrypt” is on'))}</small></label>
        <label class="ui-field" data-enc="method"><span>${esc(L('加密方式', 'Encryption'))}</span>
          <select data-f="encryption">
            <option value="aes-sha256">AES-SHA256（${esc(L('默认', 'default'))}）</option>
            <option value="">${esc(L('由 RouterOS 决定', 'RouterOS default'))}</option>
          </select>
          <small>${esc(L('对应 /system backup save 的 encryption 参数', 'Maps to the encryption parameter of /system backup save'))}</small></label>
      </div>
      <div class="ui-form-note">${esc(L('备份会保存在路由器 /flash，完成后可在「备份」分页下载或删除。', 'The backup is stored in router /flash and appears in the Backup tab for download or removal.'))}</div>`,
      foot: `<button class="ui-btn" type="button" data-cancel>${esc(L('取消', 'Cancel'))}</button><button class="ui-btn primary" type="button" data-save>${esc(L('开始备份', 'Back up'))}</button>`,
      onMount(m) {
        const nameEl = m.querySelector('[data-f="name"]');
        const noencEl = m.querySelector('[data-f="noenc"]');
        const passEl = m.querySelector('[data-f="password"]');
        const encEl = m.querySelector('[data-f="encryption"]');
        const preview = m.querySelector('#bkNamePreview');
        const encFields = [...m.querySelectorAll('[data-enc]')];
        const syncEnc = () => {
          const off = noencEl.checked;
          passEl.disabled = off; encEl.disabled = off;
          encFields.forEach((el) => el.classList.toggle('is-disabled', off));
        };
        noencEl.onchange = syncEnc;
        nameEl.oninput = () => { preview.textContent = safeFileStem(nameEl.value, 'router') + '.backup'; };
        m.querySelector('[data-cancel]').onclick = () => UI.closeModal();
        m.querySelector('[data-save]').onclick = async () => {
          const name = safeFileStem(nameEl.value, '');
          if (!name) { toast(L('备份名称不能为空', 'Backup name is required'), 'err'); return; }
          const noenc = noencEl.checked;
          const password = passEl.value;
          if (!noenc && !password) { toast(L('请输入加密密码，或勾选「不加密」', 'Enter a password or enable “Don’t encrypt”'), 'err'); passEl.focus(); return; }
          const btn = m.querySelector('[data-save]'); btn.disabled = true;
          try {
            const r = await api('/api/backup/create', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ kind: 'system', name, device: d.id, dontEncrypt: noenc, password: noenc ? '' : password, encryption: noenc ? '' : encEl.value }),
            });
            UI.closeModal();
            toast(L('系统备份已生成', 'System backup created') + ' · ' + ((r && r.fileName) || (name + '.backup')), 'ok');
            await afterBackupCreated();
          } catch (e) { btn.disabled = false; toast((e && e.message) || L('备份失败', 'Backup failed'), 'err'); }
        };
        syncEnc();
      }
    });
  }
  async function openImportBackupModal(d) {
    if (!d) return;
    const modal = UI.openModal({
      title: L('配置导入 · rsc', 'Import config · rsc'),
      sub: d.name + ' · ' + L('仅支持 .rsc 文本配置，.backup 不支持在线导入', 'Only .rsc text config; .backup cannot be imported online'),
      body: `<div class="ui-form-note">${esc(L('从路由器的备份列表中选择 .rsc 文件，导入前会自动生成一份 .backup 回滚点。', 'Pick a .rsc file from the router. A rollback .backup is created before importing.'))}</div>
        <div id="impBkList"><div class="bk-dl-empty">${esc(L('正在读取路由器文件…', 'Reading router files…'))}</div></div>`,
      actions: [{ label: L('关闭', 'Close') }],
    });
    let files = [];
    try {
      const fl = await api('/api/backup/files?device=' + encodeURIComponent(d.id));
      files = (fl && fl.files) || [];
      if (fl && fl.error) throw new Error(fl.error);
    } catch (e) {
      const box = modal.querySelector('#impBkList');
      if (box) PageRuntime.patch(box, `<div class="bk-dl-empty">${ex((e && e.message) || L('读取失败', 'Load failed'))}</div>`);
      return;
    }
    const rsc = files.filter((f) => f.type === 'config' && /\.rsc$/i.test(f.name));
    const box = modal.querySelector('#impBkList');
    if (!box) return;
    if (!rsc.length) { PageRuntime.patch(box, `<div class="bk-dl-empty">${esc(L('路由器上没有 .rsc 备份文件', 'No .rsc backup on the router'))}</div>`); return; }
    PageRuntime.patch(box, `<div class="bk-download-list">${rsc.map((f) => `<div class="bk-dl-item" data-imp="${ex(f.name)}">${ic('file')}<span class="mono">${ex(f.name)}</span><small>${ex(fmtSize(f.size))}</small><button type="button" class="btn-xs primary" data-imp-go="${ex(f.name)}">${esc(L('导入', 'Import'))}</button></div>`).join('')}</div>`);
    box.querySelectorAll('[data-imp-go]').forEach((btn) => {
      btn.onclick = () => importRouterFile(btn.dataset.impGo, d);
    });
  }
  async function importRouterFile(file, d) {
    if (!file || !d) return;
    const ok = await ask(L('导入 RouterOS 配置', 'Import RouterOS config'),
      `<b>${ex(file)}</b> ${L('将逐条执行其中的配置命令，可能覆盖现有配置；导入前会自动生成回滚备份。确认继续？', 'will run its commands and may overwrite configuration. A rollback backup is created first. Continue?')}`,
      true, L('继续导入', 'Import'));
    if (!ok) return;
    try {
      const r = await api('/api/routeros/import-file', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file, device: d.id }) });
      toast(L('导入完成', 'Import complete') + ' · ' + (r && r.file) + (r && r.rollback ? ' · ' + L('回滚', 'Rollback') + ' ' + r.rollback : ''), 'ok');
      UI.closeModal();
      await refreshBackupFiles(true);
    } catch (e) { toast((e && e.message) || L('导入失败', 'Import failed'), 'err'); }
  }
  function downloadBackup(name, deviceId) {
    if (!name) { toast(L('没有可下载的备份', 'No backup to download'), 'err'); return; }
    const url = '/api/backup/download?name=' + encodeURIComponent(name) + '&device=' + encodeURIComponent(deviceId || bkDeviceId());
    const a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    toast(L('已开始下载', 'Download started') + ' · ' + name, 'ok');
  }
  async function deleteBackup(name, deviceId) {
    if (!name) return;
    const ok = await ask(L('删除此备份', 'Delete this backup'), `${L('将从路由器 /flash 永久删除', 'Permanently delete from router /flash')} <b>${ex(name)}</b> ${L('，此操作不可恢复。确认继续？', '. This cannot be undone. Continue?')}`, true, L('删除', 'Delete'));
    if (!ok) return;
    try {
      await api('/api/backup/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, device: deviceId || bkDeviceId() }) });
      toast(L('备份已删除', 'Backup deleted') + ' · ' + name, 'ok');
    } catch (e) {
      toast((e && e.message) || L('删除失败', 'Delete failed'), 'err');
    }
    await refreshBackupFiles(true);
  }
  async function checkUpdates() {
    const all = (state.devices || []).filter((d) => (d.status || {}).enabled !== false);
    const online = all.filter((d) => isLive(d.status));
    const spin = `<span class="scan-spin">${ic('refresh')}</span>`;
    const modal = UI.openModal({
      title: L('检查更新', 'Check updates'), sub: L('设备与固件 · 仅扫描 RouterOS 固件版本', 'Devices & firmware · scan RouterOS firmware only'),
      body: `<div class="ui-scan">
        <div class="ui-scan-head"><b id="fwScanTitle">${esc(L('正在连接更新服务并扫描设备…', 'Connecting to update service and scanning devices…'))}</b><span id="fwScanPct">0 / ${online.length}</span></div>
        <div class="ui-scan-bar" id="fwScanBar"><i></i></div>
        <div class="ui-scan-results" id="fwScanRows">
          ${online.map((d) => `<div class="ui-scan-row is-busy" data-fw-row="${ex(d.id)}"><span class="scan-name">${ex(d.name)}</span><b>${spin}${esc(L('队列中', 'Queued'))}</b></div>`).join('')}
          ${all.filter((d) => !isLive(d.status)).map((d) => `<div class="ui-scan-row" data-fw-row="${ex(d.id)}"><span class="scan-name">${ex(d.name)}</span><b class="scan-off">${esc(L('离线 · 未连接', 'Offline · not connected'))}</b></div>`).join('')}
          ${!all.length ? `<div class="ui-scan-row"><span>${esc(L('没有可检查的设备', 'No devices to check'))}</span></div>` : ''}
        </div>
      </div>`,
      actions: [{ label: L('关闭', 'Close') }]
    });
    const bodyEl = modal.body || modal;
    bodyEl.addEventListener('click', (e) => {
      const b = e.target.closest('[data-fw-up]');
      if (b) { devFwInstall(b.dataset.fwUp); }
    });
    const rowsBox = bodyEl.querySelector('#fwScanRows');
    const titleEl = bodyEl.querySelector('#fwScanTitle');
    const pctEl = bodyEl.querySelector('#fwScanPct');
    const barEl = bodyEl.querySelector('#fwScanBar');
    const setRow = (id, html, busy) => {
      const row = rowsBox && rowsBox.querySelector('[data-fw-row="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
      if (!row) return;
      row.classList.toggle('is-busy', !!busy);
      PageRuntime.patch(row, html);
    };
    let done = 0;
    let okCount = 0;
    for (const d of online) {
      setRow(d.id, `<span class="scan-name">${ex(d.name)}</span><b>${spin}${esc(L('检测中…', 'Checking…'))}</b>`, true);
      try {
        const rec = await scanOneFirmware(d.id);
        done++; okCount++;
        if (pctEl) pctEl.textContent = done + ' / ' + online.length;
        const v = (rec && rec.installed) || String((d.status || {}).version || '') || '—';
        if (rec && rec.available) {
          setRow(d.id, `<span class="scan-name">${ex(d.name)}</span><span class="scan-ver">${ex(v)}<span>→</span><b>${ex(rec.latest || '—')}</b></span><span class="badge reject">${esc(L('可更新', 'Update'))}</span><button class="btn-xs primary" type="button" data-fw-up="${ex(d.id)}">${ic('download')}${esc(L('更新', 'Update'))}</button>`, false);
        } else if (rec && rec.checking) {
          const why = (rec.status || '').trim();
          const label = /error|fail|timeout|could not resolve/i.test(why)
            ? L('检查失败', 'Check failed') : L('检测中', 'Checking');
          setRow(d.id, `<span class="scan-name">${ex(d.name)}</span><span class="scan-ver">${ex(v)}</span><span class="badge neutral" title="${ex(why || '')}">${esc(label)}</span>`, false);
        } else {
          setRow(d.id, `<span class="scan-name">${ex(d.name)}</span><span class="scan-ver">${ex(v)}</span><span class="badge allow">${esc(L('已是最新', 'Up to date'))}</span>`, false);
        }
      } catch (e) {
        done++; setRow(d.id, `<span class="scan-name">${ex(d.name)}</span><span class="scan-ver">—</span><span class="badge neutral">${esc((e && e.message) || L('检测失败', 'Check failed'))}</span>`, false);
      }
    }
    if (barEl) barEl.classList.add('is-done');
    if (rowsBox) {
      if (titleEl) titleEl.textContent = L('扫描完成', 'Scan complete');
      if (pctEl) pctEl.textContent = done + ' / ' + online.length;
    }
    toast(L('固件检查完成', 'Firmware scan complete') + ' · ' + okCount + ' ' + L('台', 'devices'), 'ok');
    await loadDevicesData(true);
  }
  /* ---------- 用户与权限 ---------- */
  function usFiltered() {
    const q = US.q.trim().toLowerCase();
    let list = US.users || [];
    if (US.filter === 'full') list = list.filter((u) => u.group === 'full');
    if (US.filter === 'enabled') list = list.filter((u) => u.disabled !== 'true');
    if (!q) return list;
    return list.filter((u) => [u.name, u.group, u.address, u.comment, u['last-logged-in']].some((x) => String(x || '').toLowerCase().includes(q)));
  }
  function usKpis() {
    const users = US.users || [];
    const enabled = users.filter((u) => u.disabled !== 'true').length;
    const admins = users.filter((u) => u.group === 'full').length;
    const groups = {};
    users.forEach((u) => { groups[u.group || '—'] = (groups[u.group || '—'] || 0) + 1; });
    const groupOrder = ['full', 'write', 'read', 'monitor', 'api'];
    const groupText = (key) => L(({ full: '管理员', write: '运维', read: '只读', api: 'API', monitor: '监控' })[key] || key,
      ({ full: 'Admin', write: 'Operator', read: 'Read-only', api: 'API', monitor: 'Monitor' })[key] || key);
    const groupsTxt = groupOrder.filter((g) => groups[g]).slice(0, 2).map((g) => `${groupText(g)} ${groups[g]}`).join(' · ') || L('暂无账户', 'No accounts');
    const sessions = sessionsRows();
    const sources = new Set(sessions.map((a) => String(a.address || '').split(':')[0]).filter(Boolean));
    const adminNames = users.filter((u) => u.group === 'full').map((u) => u.name).slice(0, 3).join(' · ') || '—';
    const lastLogin = users.filter((u) => u.group === 'full').map(lastLoginOf).find((x) => x && x !== '—') || '—';
    const adminEnabled = users.filter((u) => u.group === 'full' && u.disabled !== 'true').length;
    return [
      kpiCard({ label: L('账户', 'Accounts'), icon: 'users', color: 'blue', num: String(users.length),
        state: { dot: enabled ? 'green' : 'muted', text: `${enabled} ${L('启用', 'enabled')}` },
        foot: [groupsTxt, groupOrder.filter((g) => groups[g]).slice(2, 4).map((g) => `${groupText(g)} ${groups[g]}`).join(' · ') || '—'] }),
      kpiCard({ label: L('管理员', 'Administrators'), icon: 'shield', color: 'violet', num: String(admins),
        state: { dot: adminEnabled ? 'green' : 'amber', text: adminEnabled ? L('全部启用', 'All enabled') : L('存在禁用', 'Disabled') },
        foot: [adminNames, L('最近登录', 'Last') + ' ' + lastLogin] }),
      kpiCard({ label: L('今日登录', 'Logins today'), icon: 'conn', color: 'teal', num: String(sessions.length),
        state: { dot: 'green', text: L('全部成功', 'All succeeded') },
        foot: [`${sources.size} ${L('个来源 IP', 'source IPs')}`, L('失败', 'Failed') + ' 0'] }),
      kpiCard({ label: L('用户组', 'Groups'), icon: 'layers', color: 'green', num: String((US.groups || []).length),
        state: { dot: (US.groups || []).length ? 'green' : 'muted', text: L('角色级访问', 'Role-based') },
        foot: [(US.groups || []).map((g) => String(g.name || '')).filter(Boolean).slice(0, 2).join(' · ') || L('暂无用户组', 'No groups'), L('权限矩阵', 'RBAC matrix')] })
    ].join('');
  }
  function usersTable() {
    const rows = usFiltered();
    const body = rows.map((u) => {
      const disabled = u.disabled === 'true';
      return `<tr data-act="row-open" data-row="usr-user" data-id="${ex(u['.id'] || u.name)}" title="${esc(L('点击编辑', 'Click to edit'))}">
        <td data-label="${esc(L('用户', 'User'))}"><div class="user-cell">${avatarHtml(u.name, u.group)}<span class="cell"><b>${ex(u.name)}</b><small>${ex(u.comment || L('无备注', 'No comment'))}</small></span></div></td>
        <td data-label="${esc(L('角色', 'Role'))}">${usrGroupBadge(u.group)}</td>
        <td data-label="${esc(L('来源', 'Source'))}"><span class="addr">${ex(u.address || L('任意来源', 'Any'))}</span></td>
        <td data-label="${esc(L('最近登录', 'Last login'))}">${lastLoginRelHtml(u)}</td>
        <td data-label="${esc(L('状态', 'Status'))}">${disabled ? st('muted', L('已禁用', 'Disabled')) : st('green', L('启用', 'Enabled'))}</td>
        <td class="row-actions-cell" data-label="${esc(L('操作', 'Actions'))}"><button class="row-more" type="button" data-act="usr-more" data-kind="users" data-id="${ex(u['.id'] || u.name)}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td>
      </tr>`;
    }).join('');
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:26%"><col style="width:16%"><col style="width:22%"><col style="width:20%"><col style="width:10%"><col></colgroup>
      <thead><tr><th>${esc(L('用户', 'User'))}</th><th>${esc(L('角色', 'Role'))}</th><th>${esc(L('来源', 'Source'))}</th><th>${esc(L('最近登录', 'Last login'))}</th><th>${esc(L('状态', 'Status'))}</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="6">${emptyBox(L('没有匹配的用户', 'No matching users'), L('调整搜索关键词', 'Adjust your search'))}</td></tr>`}</tbody></table></div>
      <div class="table-foot"><span>${(US.users || []).length} ${L('个账户', 'accounts')} · ${L('最小权限', 'Least privilege')}</span><span class="mono">${relTimeT(US.loadedAt)}</span></div>`;
  }
  function rolesTable() {
    const groups = US.groups || [];
    const body = groups.map((g) => {
      const members = (US.users || []).filter((u) => u.group === g.name).length;
      return `<tr data-act="row-open" data-row="usr-group" data-id="${ex(g.name)}" title="${esc(L('点击编辑', 'Click to edit'))}">
        <td data-label="${esc(L('用户组', 'Group'))}"><div class="cell"><b>${ex(g.name || '—')}</b><small>${ex(g.comment || L('用户组', 'User group'))}</small></div></td>
        <td data-label="${esc(L('权限策略', 'Policy'))}"><div class="pg-policy">${policyChips(g.policy)}</div></td>
        <td data-label="${esc(L('成员', 'Members'))}"><span class="num">${members}</span></td>
        <td class="row-actions-cell" data-label="${esc(L('操作', 'Actions'))}"><button class="row-more" type="button" data-act="usr-more" data-kind="groups" data-id="${ex(g.name)}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td>
      </tr>`;
    }).join('');
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:22%"><col><col style="width:12%"><col></colgroup>
      <thead><tr><th>${esc(L('用户组', 'Group'))}</th><th>${esc(L('权限策略', 'Policy'))}</th><th class="r">${esc(L('成员', 'Members'))}</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="4">${emptyBox(L('没有用户组数据', 'No groups'), '')}</td></tr>`}</tbody></table></div>
      <div class="table-foot"><span>${groups.length} ${L('个用户组 · 权限策略来自 RouterOS', 'groups · policy from RouterOS')}</span><span class="mono">/user/group</span></div>`;
  }
  function sessionsRows() {
    let list = US.active || [];
    if (!list.length && US.activeDemo) list = demoActive();
    return list;
  }
  function demoActive() {
    const users = US.users || [];
    const hh = String(new Date().getHours()).padStart(2, '0');
    const mm = (i) => String((new Date().getMinutes() + 52 - i * 9 + 60) % 60).padStart(2, '0');
    return users.slice(0, 4).map((u, i) => ({
      name: u.name,
      address: ['10.0.0.101', '10.0.0.120', '10.0.0.23', '10.0.0.104'][i % 4],
      via: i === 2 ? 'api' : 'web-ssl',
      group: u.group || 'full',
      when: `${hh}:${mm(i)}`
    }));
  }
  function lastLoginOf(u) {
    if (u['last-logged-in']) return u['last-logged-in'];
    if (!US.activeDemo) return '—';
    const hit = demoActive().find((a) => a.name === u.name);
    if (!hit) return '—';
    const d = new Date();
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hit.when}`;
  }
  /* 用户最近登录：绝对时间翻相对时间，兼容 demo 的 MM-DD HH:MM 与真实 ISO 串 */
  function lastLoginRelHtml(u) {
    const raw = lastLoginOf(u);
    if (!raw || raw === '—') return '<span class="mono">—</span>';
    const s = String(raw).trim();
    let t = Date.parse(s.replace(' ', 'T'));
    if (!Number.isFinite(t)) {
      const m = s.match(/^(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})/);
      if (m) {
        const now = new Date();
        t = new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4])).getTime();
      }
    }
    if (!Number.isFinite(t)) return `<span class="mono">${ex(s)}</span>`;
    const diff = Date.now() - t;
    let label;
    if (diff < 0 || diff < 60000) label = L('刚刚', 'Just now');
    else if (diff < 3600000) label = Math.floor(diff / 60000) + L(' 分钟前', ' min ago');
    else if (diff < 86400000) label = Math.floor(diff / 3600000) + L(' 小时前', ' h ago');
    else label = Math.floor(diff / 86400000) + L(' 天前', ' d ago');
    const stale = diff > 30 * 86400000;
    return `<span class="usr-login${stale ? ' stale' : ''}" title="${ex(s)}">${esc(label)}</span>`;
  }
  /* RouterOS 用户组徽章：full 管理员 / write 运维 / read 只读 / api 接口 / 自定义中性，
     与 WebUI 本机账户角色体系相互独立，颜色一眼区分权限级别 */
  function usrGroupBadge(group) {
    const g = String(group == null ? '' : group).trim();
    if (!g) return '<span class="mono">—</span>';
    const low = g.toLowerCase();
    let tone = 'custom', zh = L('自定义', 'Custom');
    if (low === 'full') { tone = 'full'; zh = L('管理员', 'Admin'); }
    else if (low === 'write') { tone = 'write'; zh = L('运维', 'Operator'); }
    else if (low === 'read') { tone = 'read'; zh = L('只读', 'Read-only'); }
    else if (low === 'api') { tone = 'api'; zh = L('API', 'API'); }
    return `<span class="usr-role ${tone}" title="${ex(g)}"><i></i>${esc(zh)}<small class="mono">${ex(g)}</small></span>`;
  }
  /* 活跃会话登录方式：RouterOS via 值（web/web-ssl/winbox/ssh/api/ftp/local）→ 分色胶囊 */
  function viaBadge(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return '<span class="mono">—</span>';
    const low = s.toLowerCase();
    let tone = 'gray', label = s;
    if (/^web(-ssl|-webfig)?$|^webfig$/.test(low)) { tone = 'blue'; label = 'WebFig'; }
    else if (/winbox/.test(low)) { tone = 'teal'; label = 'WinBox'; }
    else if (/^api/.test(low)) { tone = 'purple'; label = 'API'; }
    else if (/ssh/.test(low)) { tone = 'amber'; label = 'SSH'; }
    else if (/ftp/.test(low)) { tone = 'violet'; label = 'FTP'; }
    else if (/local|console|terminal/.test(low)) { tone = 'gray'; label = L('本机', 'Local'); }
    return `<span class="usr-via ${tone}" title="${ex(s)}">${esc(label)}</span>`;
  }
  /* 用户组权限策略：按 ROS_POLICIES 语义分色，写/策略/重启等敏感权限更醒目 */
  function policyChips(raw) {
    const parts = String(raw == null ? '' : raw).split(',').map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return '<span>—</span>';
    const TONE = {
      full: 'danger', policy: 'danger', reboot: 'danger', sensitive: 'danger', password: 'danger',
      write: 'warn', write_: 'warn', ftp: 'warn', sniff: 'warn',
      test: 'amber', api: 'amber', winbox: 'amber', web: 'amber', local: 'amber', ssh: 'amber',
      read: 'info',
    };
    return parts.slice(0, 8).map((p) => {
      const low = p.toLowerCase();
      const tone = TONE[low] || 'neutral';
      const meta = rosPolicies().find((m) => m[0] === low);
      const zh = meta ? meta[1] : p;
      return `<span class="usr-pol ${tone}" title="${esc(meta ? meta[2] : p)}">${esc(zh)}</span>`;
    }).join('') + (parts.length > 8 ? `<span class="usr-pol more">+${parts.length - 8}</span>` : '');
  }
  /* 登录时间：完整时间戳翻「X 分钟前」；仅 HH:MM（当天）按今日零点换算 */
  function sessionWhenHtml(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return '<span class="mono">—</span>';
    let t = Date.parse(s.replace(' ', 'T'));
    if (!Number.isFinite(t)) {
      const hm = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (hm) {
        const d = new Date();
        d.setHours(Number(hm[1]) || 0, Number(hm[2]) || 0, Number(hm[3]) || 0, 0);
        t = d.getTime();
      }
    }
    if (!Number.isFinite(t)) return `<span class="mono">${ex(s)}</span>`;
    const diff = Date.now() - t;
    let rel;
    if (diff < 0 || diff < 60000) rel = L('刚刚', 'Just now');
    else if (diff < 3600000) rel = Math.floor(diff / 60000) + L(' 分钟前', ' min ago');
    else if (diff < 86400000) rel = Math.floor(diff / 3600000) + L(' 小时前', ' h ago');
    else rel = Math.floor(diff / 86400000) + L(' 天前', ' d ago');
    return `<span class="usr-when" title="${ex(s)}"><span class="mono">${ex(s)}</span><small>${esc(rel)}</small></span>`;
  }
  function sessionsTable() {
    const list = sessionsRows();
    const body = list.map((a) => `<tr data-act="row-open" data-row="usr-active" data-id="${ex(a.name || '')}">
      <td data-label="${esc(L('用户', 'User'))}"><div class="user-cell"><span class="u-avatar ${avatarTone(a.name, a.group)}">${ex(initials(a.name))}</span><b>${ex(a.name || '—')}</b></div></td>
      <td data-label="${esc(L('来源', 'Address'))}"><span class="addr">${ex(a.address || '—')}</span></td>
      <td data-label="${esc(L('类型', 'Via'))}">${viaBadge(a.via)}</td>
      <td data-label="${esc(L('登录时间', 'When'))}">${sessionWhenHtml(a.when)}</td>
      <td data-label="${esc(L('状态', 'Status'))}">${st('green', L('活跃', 'Active'))}</td>
      <td class="row-actions-cell" data-label="${esc(L('操作', 'Actions'))}"><button class="row-more" type="button" data-act="usr-more" data-kind="active" data-id="${ex(a.name || '')}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td>
    </tr>`).join('');
    return `<div class="table-scroll"><table class="dt">
      <colgroup><col style="width:24%"><col style="width:20%"><col style="width:14%"><col style="width:22%"><col style="width:14%"><col></colgroup>
      <thead><tr><th>${esc(L('用户', 'User'))}</th><th>${esc(L('来源', 'Address'))}</th><th>${esc(L('类型', 'Via'))}</th><th>${esc(L('登录时间', 'When'))}</th><th>${esc(L('状态', 'Status'))}</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="6">${emptyBox(L('暂无活动会话', 'No active sessions'), L('RouterOS 中当前没有已登录用户', 'No one is signed in on RouterOS'))}</td></tr>`}</tbody></table></div>
      <div class="table-foot"><span>${list.length} ${L('个会话', 'sessions')}</span><span class="mono">/user/active</span></div>`;
  }
  function usersRail() {
    const users = US.users || [];
    const groups = {};
    users.forEach((u) => { groups[u.group || '—'] = (groups[u.group || '—'] || 0) + 1; });
    const list = sessionsRows();
    return `
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('最近登录', 'Recent logins'))}</h2><div class="card-sub">${esc(L('会话审计', 'Session audit'))}</div></div></div>
        <div class="rail-body tight">${list.length ? `<div class="timeline">${list.slice(0, 4).map((a, i) => `<div class="tl-item"><span class="tl-dot"${i ? ` style="background:var(--v2-${i % 2 ? 'teal' : 'violet'});box-shadow:0 0 0 3px var(--v2-${i % 2 ? 'teal' : 'violet'}-soft)"` : ''}></span><div><b>${ex(a.name || '—')} ${esc(L('登录', 'signed in'))}</b><small>${ex(a.address || '—')} · ${ex(a.via || '—')} · ${ex(a.when || '—')}</small></div></div>`).join('')}</div>`
            : `<div class="pg-empty" style="padding:18px 0">${ic('clock')}<div>${esc(L('暂无会话审计数据', 'No session data'))}</div></div>`}</div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('账户概览', 'Account overview'))}</h2><div class="card-sub">${users.length} ${esc(L('个账户', 'accounts'))}</div></div><span class="status">${esc(L('启用', 'On'))}</span></div>
        <div class="rail-body">
          ${Object.keys(groups).length ? Object.keys(groups).map((g) => `<div class="kv"><span>${ex(g)}</span><b>${groups[g]}</b></div>`).join('') : '<div class="kv"><span>—</span><b>0</b></div>'}
        </div>
      </section>`;
  }
  function usToolbarHtml(tab) {
    const users = US.users || [];
    if (tab === 'roles') {
      return `<div class="toolbar"><span class="spacer"></span><span class="toolbar-note">${esc(L('遵循最小权限原则 · 只有管理员可修改用户', 'Least privilege · only admins can manage users'))}</span>${canWrite() ? `<button class="btn primary" type="button" data-act="usr-group-add">${ic('plus')}${esc(L('添加用户组', 'Add group'))}</button>` : ''}</div>`;
    }
    if (tab !== 'users') {
      return `<div class="toolbar"><span class="spacer"></span><span class="toolbar-note">${esc(L('空闲 30 分钟后自动注销 · 仅显示最近会话', 'Auto sign-out after 30 minutes of inactivity'))}</span></div>`;
    }
    return `<div class="toolbar">
          <label class="field">${ic('search')}<input id="pgUsrSearch" value="${esc(US.q)}" placeholder="${esc(L('搜索用户、用户组或来源…', 'Search users, groups or source…'))}" aria-label="${esc(L('搜索用户', 'Search users'))}"></label>
          <div class="chips">
            <button class="chip${US.filter ? '' : ' on'}" type="button" data-act="usr-chip" data-filter="">${esc(L('全部', 'All'))} <b>${users.length}</b></button>
            <button class="chip${US.filter === 'full' ? ' on' : ''}" type="button" data-act="usr-chip" data-filter="full">${esc(L('管理员', 'Admins'))} <b>${users.filter((u) => u.group === 'full').length}</b></button>
            <button class="chip${US.filter === 'enabled' ? ' on' : ''}" type="button" data-act="usr-chip" data-filter="enabled">${esc(L('已启用', 'Enabled'))} <b>${users.filter((u) => u.disabled !== 'true').length}</b></button>
          </div>
          <span class="spacer"></span><span class="toolbar-note">${esc(US.err || US.note || L('最后审计 · 会话 30 分钟超时', 'Last audit · 30-minute session timeout'))}</span>
          ${canWrite() ? `<button class="btn primary" type="button" data-act="usr-add">${ic('plus')}${esc(L('添加用户', 'Add user'))}</button>` : ''}
        </div>`;
  }
  function exportUsersAudit() {
    const rows = (US.users || []).map((u) => [u.name || '', u.group || '', u.address || '', u.comment || '', u.disabled === 'true' ? L('已禁用', 'disabled') : L('启用', 'enabled')]);
    if (!rows.length) { toast(L('没有用户可导出', 'No users to export'), 'err'); return; }
    downloadCsv('ros-users-' + new Date().toISOString().slice(0, 10) + '.csv',
      [L('用户名', 'User'), L('用户组', 'Group'), L('允许来源', 'Address'), L('备注', 'Comment'), L('状态', 'Status')], rows);
    toast(L('已导出', 'Exported'), 'ok');
  }
  function openUsersCardMenu(anchor) {
    UI.openMenu(anchor, [
      { label: L('导出当前表格', 'Export current table'), sub: L('CSV · 用户与权限', 'CSV · users & access'), icon: 'i-download', action: exportUsersAudit },
      { sep: true },
      { label: L('回到顶部', 'Back to top'), icon: 'i-up', action: () => { try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); } } },
    ], { head: `<div class="ui-menu-head"><b>${esc(L('表格选项', 'Table options'))}</b><small>${esc(L('用户与权限', 'Users & access'))}</small></div>` });
  }
  function usersHtml() {
    const tab = US.tab;
    const users = US.users || [];
    return `<div class="page-head">
      <div><h1>${esc(L('用户与权限', 'Users & access'))}</h1><div class="meta"><span>${esc(L('主路由', 'Primary'))}</span><span class="sep"></span><span>${users.length} ${esc(L('个账户', 'accounts'))}</span><span class="sep"></span><span>${US.groups.length} ${esc(L('个用户组', 'groups'))}</span></div></div>
      <div class="actions"><span class="live"><span class="dot"></span>${relTimeT(US.loadedAt)}</span></div>
    </div>
    <div class="grid align-start">
      <section class="kpis" id="pgUsrKpis">${US.users ? usKpis() : ''}</section>
      <div class="span8 col-stack">
        <section class="card">
          <div class="card-head"><div><h2 class="card-title">${esc(L('用户与权限', 'Users & access'))}</h2><div class="card-sub">${esc(L('账户 · 角色 · 会话审计', 'Accounts · roles · session audit'))}</div></div><div style="display:flex;align-items:center;gap:10px">${US.auth.enabled ? st('green', L('安全', 'Secure')) : st('amber', L('未设密码', 'No password'))}<button class="btn icon-only" type="button" data-act="usr-menu" title="${esc(L('表格选项', 'Table options'))}" aria-label="${esc(L('表格选项', 'Table options'))}">${ic('more')}</button></div></div>
          <div class="panel-tabs">
            <button class="panel-tab${tab === 'users' ? ' on' : ''}" type="button" data-act="usr-tab" data-tab="users">${esc(L('用户', 'Users'))}<span class="pt-count">${users.length}</span></button>
            <button class="panel-tab${tab === 'roles' ? ' on' : ''}" type="button" data-act="usr-tab" data-tab="roles">${esc(L('用户组', 'Groups'))}<span class="pt-count">${US.groups.length}</span></button>
            <button class="panel-tab${tab === 'sessions' ? ' on' : ''}" type="button" data-act="usr-tab" data-tab="sessions">${esc(L('会话', 'Sessions'))}<span class="pt-count">${sessionsRows().length}</span></button>
          </div>
          <div id="pgUsrToolbar">${usToolbarHtml(tab)}</div>
          <div id="pgUsrPanel">
            ${tab === 'users' ? `<div class="tab-panel on" data-panel="users">${usersTable()}</div>`
              : tab === 'roles' ? `<div class="tab-panel on" data-panel="roles">${rolesTable()}</div>`
                : `<div class="tab-panel on" data-panel="sessions">${sessionsTable()}</div>`}
          </div>
        </section>
      </div>
      <div class="span4 rail" id="pgUsrRail">${usersRail()}</div>
    </div>`;
  }
  async function loadUsersData(quiet) {
    if (US.loading) return;
    US.loading = true;
    US.err = '';
    try {
      const [u, g, a, auth, dev, two] = await Promise.all([
        api('/api/config?section=users').catch((e) => ({ error: e.message, rows: [] })),
        api('/api/config?section=userGroups').catch((e) => ({ error: e.message, rows: [] })),
        api('/api/config?section=activeUsers').catch((e) => ({ error: e.message, rows: [] })),
        api('/api/auth').catch(() => null),
        loadDevicesShared().catch(() => null),
        api('/api/auth/2fa/status').catch(() => null)
      ]);
      US.users = (u && u.rows) || [];
      US.groups = (g && g.rows) || [];
      US.active = (a && a.rows) || [];
      US.demo = !!(u && u.demo);
      US.activeDemo = !!(u && u.demo) && !US.active.length;
      US.err = (u && u.error) || (g && g.error) || '';
      US.note = (a && a.error) ? L('会话接口不可用', 'Session API unavailable') : '';
      if (auth) US.auth = { enabled: !!auth.enabled, user: auth.user || state.authUser || '', users: auth.users || [] };
      if (two) US.twofa = { enabled: !!two.enabled, configured: !!two.configured };
      state.authEnabled = US.auth.enabled; state.authUser = US.auth.user;
      US.webPort = (dev && dev.webPort) || state.webPort || 0;
      US.hostPort = (dev && dev.hostPort) || state.hostPort || 0;
      US.loadedAt = Date.now();
    } catch (e) {
      US.err = e.message || String(e);
    } finally {
      US.loading = false;
      if (state.section === 'usersCenter') paintUsers();
    }
  }
  function paintUsers() {
    if (state.section !== 'usersCenter') return;
    const c = $('content'); if (!c) return;
    const scrollTop = window.scrollY;
    PageRuntime.patch(c, usersHtml());
    window.scrollTo(0, scrollTop);
  }
  function paintUsersPanel() {
    if (state.section !== 'usersCenter') return;
    const p = $('pgUsrPanel'); if (!p) return;
    PageRuntime.patch(p, US.tab === 'users' ? `<div class="tab-panel on" data-panel="users">${usersTable()}</div>`
      : US.tab === 'roles' ? `<div class="tab-panel on" data-panel="roles">${rolesTable()}</div>`
        : `<div class="tab-panel on" data-panel="sessions">${sessionsTable()}</div>`);
    document.querySelectorAll('.content.pg-users .panel-tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === US.tab));
    const rail = $('pgUsrRail'); if (rail) PageRuntime.patch(rail, usersRail());
    const k = $('pgUsrKpis'); if (k) PageRuntime.patch(k, usKpis());
  }

  function openUserForm(id) {
    const u = id ? (US.users || []).find((x) => (x['.id'] || x.name) === id) : null;
    const groups = (US.groups || []).map((g) => `<option value="${ex(g.name)}"${u && u.group === g.name ? ' selected' : ''}>${ex(g.name)}</option>`).join('');
    UI.openModal({
      title: u ? L('编辑用户', 'Edit user') : L('添加用户', 'Add user'),
      sub: L('直接写入 RouterOS /user', 'Written to RouterOS /user'),
      body: `<div class="ui-fields">
        <label class="ui-field"><span>${esc(L('用户名', 'User'))}<em>*</em></span><input data-f="name" value="${ex(u ? u.name : '')}" autocomplete="off"></label>
        <label class="ui-field"><span>${esc(L('用户组', 'Group'))}</span><select data-f="group">${groups || '<option value="read">read</option>'}</select></label>
        <label class="ui-field"><span>${esc(L('允许来源', 'Allowed address'))}</span><input data-f="address" value="${ex(u ? u.address : '')}" placeholder="10.0.0.0/24"></label>
        <label class="ui-field"><span>${esc(L('备注', 'Comment'))}</span><input data-f="comment" value="${ex(u ? u.comment : '')}"></label>
        <label class="ui-field"><span>${esc(u ? L('新密码', 'New password') : L('密码', 'Password'))}</span><input data-f="password" type="password" autocomplete="new-password" placeholder="${esc(L('至少 8 位', 'At least 8 characters'))}"></label>
        <label class="ui-field"><span>${esc(u ? L('确认新密码', 'Confirm new password') : L('确认密码', 'Confirm password'))}</span><input data-f="password2" type="password" autocomplete="new-password" placeholder="${esc(u ? L('再次输入新密码', 'Repeat the new password') : L('再次输入密码', 'Repeat the password'))}"></label>
        ${u ? `<label class="ui-switch-row"><input type="checkbox" data-f="disabled"${u.disabled === 'true' ? ' checked' : ''}><span class="sw-rail"></span><span class="sw-txt"><b>${esc(L('禁用账户', 'Disable account'))}</b><small>${esc(L('禁用后无法登录 RouterOS', 'Cannot sign in to RouterOS'))}</small></span></label>` : ''}
      </div>`,
      foot: `<button class="ui-btn" type="button" data-cancel>${esc(L('取消', 'Cancel'))}</button><button class="ui-btn primary" type="button" data-save>${esc(u ? L('保存', 'Save') : L('添加', 'Add'))}</button>`,
      onMount(m) {
        const v = (k) => { const el = m.querySelector('[data-f="' + k + '"]'); return el ? (el.type === 'checkbox' ? el.checked : el.value.trim()) : ''; };
        m.querySelector('[data-cancel]').onclick = () => UI.closeModal();
        m.querySelector('[data-save]').onclick = async () => {
          const name = v('name'), pwd = v('password'), pwd2 = v('password2');
          if (!name) { toast(L('用户名不能为空', 'User name is required'), 'err'); return; }
          if (!u && pwd.length < 8) { toast(L('密码至少 8 位', 'Password must be at least 8 characters'), 'err'); return; }
          if (pwd && pwd.length < 8) { toast(L('密码至少 8 位', 'Password must be at least 8 characters'), 'err'); return; }
          if (pwd !== pwd2) { toast(L('两次密码不一致', 'Passwords do not match'), 'err'); return; }
          const values = { name, group: v('group') || 'read', address: v('address'), comment: v('comment') };
          if (pwd) values.password = pwd;
          try {
            await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u ? { section: 'users', action: 'set', ids: [u['.id']], values } : { section: 'users', action: 'add', values }) });
            if (u) {
              const wantDisabled = v('disabled');
              const isDisabled = u.disabled === 'true';
              if (wantDisabled !== isDisabled) {
                await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ section: 'users', action: wantDisabled ? 'disable' : 'enable', ids: [u['.id']] }) });
              }
            }
            UI.closeModal();
            toast(u ? L('用户已更新', 'User updated') : L('用户已添加', 'User added'), 'ok');
            await loadUsersData(true);
            paintUsersPanel();
          } catch (e) { toast(e.message, 'err'); }
        };
      }
    });
  }
  async function userAction(u, action) {
    if (action === 'delete') {
      const ok = await ask(L('删除用户', 'Delete user'), `${L('将从 RouterOS 删除账户', 'Delete account from RouterOS')} <b>${ex(u.name)}</b>。`, true, L('删除', 'Delete'));
      if (!ok) return;
    }
    try {
      await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ section: 'users', action, ids: [u['.id']] }) });
      toast(action === 'remove' ? L('用户已删除', 'User deleted') : action === 'enable' ? L('已启用', 'Enabled') : L('已禁用', 'Disabled'), 'ok');
      await loadUsersData(true);
      paintUsersPanel();
    } catch (e) { toast(e.message, 'err'); }
  }
  function userMenu(kind, id, anchor) {
    if (kind === 'groups') {
      const g = (US.groups || []).find((x) => x.name === id);
      if (!g) return;
      const canEdit = groupEditable(g);
      UI.openMenu(anchor, [
        { label: L('编辑用户组', 'Edit group'), icon: 'i-gear', disabled: !canEdit,
          sub: canEdit ? '' : L('当前账户无写入权限', 'No write permission'), action: () => openGroupForm(g) },
        { label: L('查看权限策略', 'View policy'), icon: 'i-shield', action: () => openGroupForm(g) },
        { label: L('复制策略', 'Copy policy'), icon: 'i-download', action: () => copyText(g.policy || '') }
      ]);
      return;
    }
    if (kind === 'active') {
      const a = sessionsRows().find((x) => x.name === id);
      if (!a) return;
      UI.openMenu(anchor, [
        { label: L('复制来源地址', 'Copy address'), icon: 'i-globe', action: () => copyText(a.address || '') },
        { label: L('查看该用户', 'Find this user'), icon: 'i-users', action: () => { US.tab = 'users'; US.filter = ''; US.q = String(a.name || ''); paintUsers(); } }
      ]);
      return;
    }
    const u = (US.users || []).find((x) => (x['.id'] || x.name) === id);
    if (!u) return;
    UI.openMenu(anchor, [
      { label: L('编辑用户', 'Edit user'), icon: 'i-lock', action: () => openUserForm(id) },
      { label: L('复制用户名', 'Copy user name'), icon: 'i-users', action: () => copyText(u.name) },
      u.disabled === 'true'
        ? { label: L('启用账户', 'Enable account'), icon: 'i-play', action: () => userAction(u, 'enable') }
        : { label: L('禁用账户', 'Disable account'), icon: 'i-pause', action: () => userAction(u, 'disable') },
      { sep: true },
      { label: L('删除用户', 'Delete user'), icon: 'i-alert', danger: true, action: () => userAction(u, 'remove') }
    ]);
  }
  function openWebuiPort() {
    UI.openModal({
      title: L('WebUI 端口', 'WebUI port'),
      sub: L('当前监听端口与 Docker 发布端口', 'Listen port and published port'),
      body: `<div class="ui-fields">
        <label class="ui-field full"><span>${esc(L('容器监听端口', 'Container port'))}</span><input data-f="port" type="number" min="1" max="65535" value="${US.webPort || ''}"></label>
      </div>
      <div class="kv"><span>${esc(L('发布端口', 'Published'))}</span><b class="mono">${US.hostPort || '—'}</b></div>
      <div class="notice">${ic('alert')}<div>${L('Docker 部署时，修改监听端口后必须同步调整端口映射并重建容器，例如：', 'In Docker, update the port mapping and recreate the container, e.g.')} <b>-p 10086:${US.webPort || 10086}</b> → <b>-p 10086:&lt;新端口&gt;</b></div></div>`,
      foot: `<button class="ui-btn" type="button" data-cancel>${esc(L('取消', 'Cancel'))}</button><button class="ui-btn primary" type="button" data-save>${esc(L('保存', 'Save'))}</button>`,
      onMount(m) {
        m.querySelector('[data-cancel]').onclick = () => UI.closeModal();
        m.querySelector('[data-save]').onclick = async () => {
          const port = Number(m.querySelector('[data-f="port"]').value);
          if (!(port >= 1 && port <= 65535)) { toast(L('端口不正确', 'Invalid port'), 'err'); return; }
          try {
            const r = await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ webPort: port }) });
            UI.closeModal();
            toast(r && r.restartRequired ? L('已保存，重启容器后生效', 'Saved. Restart the container.') : L('端口已保存', 'Port saved'), r && r.restartRequired ? '' : 'ok');
            await loadUsersData(true);
            paintUsers();
            if (state.section === 'webuiSettings') paintWebuiSettings();
          } catch (e) { toast(e.message, 'err'); }
        };
      }
    });
  }
  async function disableAuth() {
    const ok = await ask(L('关闭登录保护', 'Disable login protection'), esc(L('关闭后，任何能访问此端口的人都可直接打开 WebUI。', 'Anyone who can reach the port can open the WebUI.')), true, L('关闭', 'Disable'));
    if (!ok) return;
    try {
      await api('/api/auth/password', { method: 'DELETE' });
      state.authEnabled = false; state.authUser = '';
      const al = $('authLogoutBtn'); if (al) al.hidden = true;
      toast(L('登录保护已关闭', 'Login protection disabled'), 'ok');
      await loadUsersData(true);
      paintUsers();
      if (state.section === 'webuiSettings') { WEBUI.loadedAt = 0; await loadWebuiData(true); }
    } catch (e) { toast(e.message, 'err'); }
  }

  /* ---------- webUI 设置 ---------- */
  async function loadWebuiData(force) {
    if (WEBUI.loading) return;
    // 场景刚切换过：强制重拉，确保通知 kindDefs 与新场景一致
    if (window.__notifySceneDirty) { force = true; window.__notifySceneDirty = false; }
    if (!force && WEBUI.loadedAt && Date.now() - WEBUI.loadedAt < 8000) { paintWebuiSettings(); return; }
    WEBUI.loading = true;
    try {
      const [u, t, authFallback, dev, gr, audit, tokens, notify] = await Promise.all([
        api('/api/webui/users').catch((e) => ({ error: e.message, users: [] })),
        api('/api/auth/2fa/status').catch(() => null),
        api('/api/auth').catch(() => null),
        loadDevicesShared().catch(() => null),
        api('/api/groups').catch((e) => ({ error: e.message })),
        loadAuditData(force).catch(() => null),
        api('/api/api-tokens').catch(() => null),
        api('/api/notify').catch(() => null)
      ]);
      WEBUI.users = (u && u.users && u.users.length) ? u.users : ((authFallback && authFallback.users) || []);
      WEBUI.groups = (gr && Array.isArray(gr.groups)) ? gr.groups : [];
      WEBUI.caps = (gr && Array.isArray(gr.capabilities)) ? gr.capabilities : WEBUI.caps;
      WEBUI.audit = (audit && Array.isArray(audit.events)) ? audit.events : WEBUI.audit;
      WEBUI.tokens = (tokens && Array.isArray(tokens.tokens)) ? tokens.tokens : WEBUI.tokens;
      if (notify && !notify.error) WEBUI.notify = { channels: notify.channels || [], rules: notify.rules || null, kinds: notify.kinds || [], kindDefs: notify.kindDefs || [], allKindDefs: notify.allKindDefs || notify.kindDefs || [], sent: notify.sent || 0 };
      WEBUI.auditAt = WEBUI.tokensAt = Date.now();
      WEBUI.err = (gr && gr.error) ? gr.error : ((u && u.error) || '');
      US.webPort = (dev && dev.webPort) || US.webPort || state.webPort || 0;
      US.hostPort = (dev && dev.hostPort) || US.hostPort || state.hostPort || 0;
      if (t) US.twofa = { enabled: !!t.enabled, configured: !!t.configured };
      if (authFallback) {
        US.auth = { enabled: !!authFallback.enabled, user: authFallback.user || state.authUser || '', users: authFallback.users || [] };
        state.authEnabled = US.auth.enabled; state.authUser = US.auth.user;
      }
      WEBUI.loadedAt = Date.now();
    } catch (e) { WEBUI.err = (e && e.message) || '加载失败'; }
    WEBUI.loading = false;
    if (state.section === 'webuiSettings') paintWebuiSettings();
  }
  async function reloadWebui() { WEBUI.loadedAt = 0; await loadWebuiData(true); }
  function wgName(g) { return String((g && (g.Name || g.name)) || ''); }
  function wgDesc(g) { return String((g && (g.Description || g.description)) || ''); }
  function wgCaps(g) { return (g && Array.isArray(g.Capabilities)) ? g.Capabilities : ((g && Array.isArray(g.capabilities)) ? g.capabilities : []); }
  function wgSystem(g) { return !!(g && (g.IsSystem || g.isSystem)); }
  function wgBy(name) { return (WEBUI.groups || []).find((g) => wgName(g) === name) || null; }
  function wuGroups(u) { return Array.isArray(u && u.groups) ? u.groups.filter(Boolean) : []; }
  function wgCapLabel(key) {
    const c = (WEBUI.caps || []).find((x) => x.key === key);
    return c ? c.desc : key;
  }
  function wuRoleBadge(u) {
    const role = u && u.role;
    if (role === 'admin') return `<span class="badge allow">${esc(L('管理员', 'Admin'))}</span>`;
    if (role === 'write') return `<span class="badge info">${esc(L('运维', 'Operator'))}</span>`;
    return `<span class="badge neutral">${esc(L('只读', 'Read-only'))}</span>`;
  }
  function webuiFilteredUsers() {
    const q = WEBUI.q.trim().toLowerCase();
    return (WEBUI.users || []).filter((u) => {
      if (WEBUI.chip === 'admin' && u.role !== 'admin') return false;
      if (WEBUI.chip === 'read' && u.role !== 'read') return false;
      if (!q) return true;
      return [u.user, u.source, u.role].concat(wuGroups(u)).some((v) => String(v || '').toLowerCase().indexOf(q) >= 0);
    });
  }
  function webuiToolbarHtml(tab) {
    if (tab === 'groups') {
      return `<div class="toolbar"><span class="spacer"></span><span class="toolbar-note">${esc(WEBUI.err || L('用户组决定可见页面与可执行操作 · users:manage 为超级权限', 'Groups gate pages and actions · users:manage is a super capability'))}</span>${can('users:manage') ? `<button class="btn primary" type="button" data-act="webui-group-add">${ic('plus')}${esc(L('添加用户组', 'Add group'))}</button>` : ''}</div>`;
    }
    const all = WEBUI.users || [];
    const admins = all.filter((u) => u.role === 'admin').length;
    const readonly = all.filter((u) => u.role === 'read').length;
    return `<div class="toolbar">
          <label class="field">${ic('search')}<input id="pgWebuiSearch" value="${esc(WEBUI.q)}" placeholder="${esc(L('搜索账户、用户组或来源…', 'Search accounts, groups or source…'))}" aria-label="${esc(L('搜索账户', 'Search accounts'))}"></label>
          <div class="chips">
            <button class="chip${WEBUI.chip ? '' : ' on'}" type="button" data-act="webui-chip" data-filter="">${esc(L('全部', 'All'))} <b>${all.length}</b></button>
            <button class="chip${WEBUI.chip === 'admin' ? ' on' : ''}" type="button" data-act="webui-chip" data-filter="admin">${esc(L('管理员', 'Admins'))} <b>${admins}</b></button>
            <button class="chip${WEBUI.chip === 'read' ? ' on' : ''}" type="button" data-act="webui-chip" data-filter="read">${esc(L('只读', 'Read-only'))} <b>${readonly}</b></button>
          </div>
          <span class="spacer"></span><span class="toolbar-note">${esc(WEBUI.err || L('本机账户 · 与 RouterOS 用户相互独立', 'Local accounts · independent from RouterOS users'))}</span>
          ${can('users:manage') ? `<button class="btn primary" type="button" data-act="webui-user-add">${ic('plus')}${esc(L('添加用户', 'Add user'))}</button>` : ''}
        </div>`;
  }
  function webuiUsersTable() {
    const all = WEBUI.users || [];
    const rows = webuiFilteredUsers();
    const cur = (US.auth || {}).user || state.authUser || '';
    const body = rows.map((u) => {
      const gs = wuGroups(u);
      const chips = gs.length
        ? gs.slice(0, 4).map((n) => `<span title="${esc(n)}">${ex(n)}</span>`).join('') + (gs.length > 4 ? `<span>+${gs.length - 4}</span>` : '')
        : '<span>—</span>';
      return `<tr data-act="row-open" data-row="webui-user" data-id="${ex(u.user)}" title="${esc(L('点击编辑', 'Click to edit'))}">
        <td data-label="${esc(L('用户', 'User'))}"><div class="user-cell">${webuiAvatarHtml(u.user)}<span class="cell"><b>${ex(u.user)}${u.user === cur ? ' <span class="active-mark">●</span>' : ''}</b><small>${esc(u.source === 'env' ? L('环境变量', 'Environment') : L('本机账户', 'Local account'))}</small></span></div></td>
        <td data-label="${esc(L('用户组', 'Groups'))}"><div class="pg-policy">${chips}</div></td>
        <td data-label="${esc(L('角色', 'Role'))}">${wuRoleBadge(u)}</td>
        <td data-label="${esc(L('来源', 'Source'))}"><span class="chain">${esc(u.source === 'env' ? 'ENV' : 'SQLite')}</span></td>
        <td data-label="${esc(L('创建时间', 'Created'))}"><span class="num">${esc(u.createdAt ? fmtTs(u.createdAt) : '—')}</span></td>
        <td class="row-actions-cell" data-label="${esc(L('操作', 'Actions'))}">${can('users:manage') ? `<button class="row-more" type="button" data-act="webui-user-more" data-id="${ex(u.user)}" title="${esc(L('更多', 'More'))}">${ic('more')}</button>` : ''}</td>
      </tr>`;
    }).join('');
    return `<div class="table-scroll"><table class="dt"><colgroup><col style="width:24%"><col style="width:24%"><col style="width:12%"><col style="width:12%"><col style="width:20%"><col></colgroup>
      <thead><tr><th>${esc(L('用户', 'User'))}</th><th>${esc(L('用户组', 'Groups'))}</th><th>${esc(L('角色', 'Role'))}</th><th>${esc(L('来源', 'Source'))}</th><th>${esc(L('创建时间', 'Created'))}</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="6">${emptyBox(all.length ? L('没有匹配的账户', 'No matching accounts') : L('暂无 WebUI 账户', 'No WebUI account'), all.length ? L('调整搜索关键词或筛选', 'Adjust the search or filter') : L('当前为免登录模式', 'Authentication is off'))}</td></tr>`}</tbody></table></div>
      <div class="table-foot"><span>${all.length} ${L('个账户 · 与 RouterOS 用户相互独立', 'accounts · independent from RouterOS users')}</span><span class="mono">${relTimeT(WEBUI.loadedAt)}</span></div>`;
  }
  function webuiGroupsTable() {
    const groups = WEBUI.groups || [];
    const body = groups.map((g) => {
      const name = wgName(g);
      const caps = wgCaps(g);
      const members = (WEBUI.users || []).filter((u) => wuGroups(u).indexOf(name) >= 0).length;
      const locked = wgSystem(g) && name === 'admin';
      const more = can('users:manage')
        ? `<button class="row-more" type="button" data-act="webui-group-more" data-id="${ex(name)}" title="${esc(locked ? L('查看权限', 'View capabilities') : L('更多', 'More'))}">${ic('more')}</button>`
        : '';
      return `<tr data-act="row-open" data-row="webui-group" data-id="${ex(name)}" title="${esc(L('点击编辑', 'Click to edit'))}">
        <td data-label="${esc(L('用户组', 'Group'))}"><div class="cell"><b>${ex(name || '—')}</b><small>${ex(wgDesc(g) || L('自定义用户组', 'Custom group'))}</small></div></td>
        <td data-label="${esc(L('权限能力', 'Capabilities'))}"><div class="pg-policy">${caps.slice(0, 8).map((c) => `<span title="${esc(wgCapLabel(c))}">${ex(c)}</span>`).join('')}${caps.length > 8 ? `<span>+${caps.length - 8}</span>` : ''}${caps.length ? '' : '<span>—</span>'}</div></td>
        <td class="r" data-label="${esc(L('成员', 'Members'))}"><span class="num">${members}</span></td>
        <td data-label="${esc(L('类型', 'Type'))}"><span class="badge ${wgSystem(g) ? 'neutral' : 'info'}">${esc(wgSystem(g) ? L('内置', 'Built-in') : L('自定义', 'Custom'))}</span></td>
        <td class="row-actions-cell" data-label="${esc(L('操作', 'Actions'))}">${more}</td>
      </tr>`;
    }).join('');
    const sys = groups.filter(wgSystem).length;
    return `<div class="table-scroll"><table class="dt"><colgroup><col style="width:22%"><col><col style="width:10%"><col style="width:12%"><col></colgroup>
      <thead><tr><th>${esc(L('用户组', 'Group'))}</th><th>${esc(L('权限能力', 'Capabilities'))}</th><th class="r">${esc(L('成员', 'Members'))}</th><th>${esc(L('类型', 'Type'))}</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="5">${emptyBox(L('没有用户组数据', 'No groups'), L('点击右上角添加用户组', 'Add a group with the button above'))}</td></tr>`}</tbody></table></div>
      <div class="table-foot"><span>${groups.length} ${L('个用户组', 'groups')} · ${sys} ${L('个内置', 'built-in')} · ${L('权限即时生效', 'changes apply immediately')}</span><span class="mono">/api/groups</span></div>`;
  }
  function webuiUserCardHtml() {
    const tab = WEBUI.tab === 'groups' ? 'groups' : 'users';
    const users = WEBUI.users || [];
    const groups = WEBUI.groups || [];
    const auth = US.auth || {};
    return `<section class="card pg-webui-userbig">
          <div class="card-head"><div><h2 class="card-title">${esc(L('UI 用户与权限', 'UI users & access'))}</h2><div class="card-sub">${esc(L('账户 · 用户组 · 权限能力', 'Accounts · groups · capabilities'))}</div></div>
            <div style="display:flex;align-items:center;gap:10px">${auth.enabled ? st('green', L('登录保护已启用', 'Protected')) : st('amber', L('未启用登录保护', 'Open'))}</div></div>
          <div class="panel-tabs">
            <button class="panel-tab${tab === 'users' ? ' on' : ''}" type="button" data-act="webui-tab" data-tab="users">${esc(L('用户', 'Users'))}<span class="pt-count">${users.length}</span></button>
            <button class="panel-tab${tab === 'groups' ? ' on' : ''}" type="button" data-act="webui-tab" data-tab="groups">${esc(L('用户组', 'Groups'))}<span class="pt-count">${groups.length}</span></button>
          </div>
          <div id="pgWebuiToolbar">${webuiToolbarHtml(tab)}</div>
          <div id="pgWebuiPanel">${tab === 'groups' ? `<div class="tab-panel on" data-panel="groups">${webuiGroupsTable()}</div>` : `<div class="tab-panel on" data-panel="users">${webuiUsersTable()}</div>`}</div>
        </section>`;
  }
  function paintWebuiTableOnly() {
    if (state.section !== 'webuiSettings') return;
    const p = $('pgWebuiPanel');
    if (p) PageRuntime.patch(p, WEBUI.tab === 'groups' ? `<div class="tab-panel on" data-panel="groups">${webuiGroupsTable()}</div>` : `<div class="tab-panel on" data-panel="users">${webuiUsersTable()}</div>`);
  }
  function paintWebuiPanel() {
    if (state.section !== 'webuiSettings') return;
    const tb = $('pgWebuiToolbar'); if (tb) PageRuntime.patch(tb, webuiToolbarHtml(WEBUI.tab));
    const p = $('pgWebuiPanel');
    if (p) PageRuntime.patch(p, WEBUI.tab === 'groups' ? `<div class="tab-panel on" data-panel="groups">${webuiGroupsTable()}</div>` : `<div class="tab-panel on" data-panel="users">${webuiUsersTable()}</div>`);
    document.querySelectorAll('.content.pg-webui .panel-tab[data-act="webui-tab"]').forEach((b) => b.classList.toggle('on', b.dataset.tab === WEBUI.tab));
  }
  function webuiUserMenu(name, anchor) {
    const u = (WEBUI.users || []).find((x) => x.user === name);
    if (!u) return;
    UI.openMenu(anchor, [
      { label: L('编辑账户与用户组', 'Edit account & groups'), sub: L('用户名、密码、所属用户组', 'User name, password, groups'), icon: 'i-lock',
        disabled: u.source === 'env', action: () => openWebuiUserEdit(u) },
      { label: L('上传头像', 'Upload avatar'), sub: L('页面右上角的登录头像', 'The sign-in avatar at the top right'), icon: 'i-upload', action: () => openAvatarUpload(u.user) },
      { sep: true },
      { label: L('复制用户名', 'Copy user name'), icon: 'i-users', action: () => copyText(u.user) }
    ]);
  }
  function webuiGroupMenu(name, anchor) {
    const g = wgBy(name);
    if (!g) return;
    const locked = wgSystem(g) && name === 'admin';
    const items = [
      { label: locked ? L('查看权限能力', 'View capabilities') : L('编辑权限能力', 'Edit capabilities'), sub: wgCaps(g).length + L(' 项能力', ' capabilities'), icon: 'i-shield',
        action: () => openWebuiGroupEdit(g) },
    ];
    if (!wgSystem(g)) {
      items.push({ sep: true }, { label: L('删除用户组', 'Delete group'), icon: 'i-trash', danger: true, action: () => deleteWebuiGroup(g) });
    }
    UI.openMenu(anchor, items);
  }
  function capSwitchRows(selected, locked) {
    const caps = WEBUI.caps || [];
    return caps.map((c) => `<label class="ui-switch-row"><input type="checkbox" data-cap="${ex(c.key)}" ${selected.has(c.key) ? 'checked' : ''} ${locked ? 'disabled' : ''}><span class="sw-rail"></span><span class="sw-txt"><b>${ex(c.key)}</b><small>${ex(c.desc)}</small></span></label>`).join('');
  }
  function groupSwitchRows(selected, oneCol) {
    const groups = WEBUI.groups || [];
    const rows = groups.map((g) => {
      const name = wgName(g);
      return `<label class="ui-switch-row"><input type="checkbox" data-group="${ex(name)}" ${selected.indexOf(name) >= 0 ? 'checked' : ''}><span class="sw-rail"></span><span class="sw-txt"><b>${ex(name)}</b><small>${ex(wgDesc(g) || (wgSystem(g) ? L('内置用户组', 'Built-in group') : L('自定义用户组', 'Custom group')))}</small></span></label>`;
    }).join('');
    return `<div class="ui-cap-grid${oneCol ? ' one' : ''}">${rows || `<div class="notice">${esc(L('用户组目录加载失败', 'Failed to load groups'))}</div>`}</div>`;
  }
  function openWebuiUserAdd() {
    const selected = ['viewer'];
    UI.openModal({
      title: L('添加 WebUI 账户', 'Add WebUI account'),
      sub: L('仅作用于本机登录账户，与 RouterOS 用户无关', 'Local sign-in account only; unrelated to RouterOS users'),
      body: `<div class="ui-fields">
        <label class="ui-field full"><span>${esc(L('用户名', 'User name'))}<em>*</em></span><input data-f="user" autocomplete="off" maxlength="32" placeholder="operator"></label>
        <label class="ui-field"><span>${esc(L('密码', 'Password'))}<em>*</em></span><input data-f="pass" type="password" autocomplete="new-password" placeholder="${esc(L('至少 8 位', 'At least 8 characters'))}"></label>
        <label class="ui-field"><span>${esc(L('确认密码', 'Confirm password'))}<em>*</em></span><input data-f="pass2" type="password" autocomplete="new-password" placeholder="${esc(L('再次输入密码', 'Repeat the password'))}"></label>
      </div>
      <div class="ui-subhead">${esc(L('用户组（决定可见页面与可执行操作）', 'Groups (gate pages and actions)'))}</div>
      ${groupSwitchRows(selected)}
      <div class="notice blue" style="margin-top:12px">${ic('shield')}<div>${esc(L('用户组可多选；权限变更对已登录会话立即生效。', 'Select one or more groups; capability changes apply to live sessions immediately.'))}</div></div>`,
      foot: `<button class="ui-btn" type="button" data-cancel>${esc(L('取消', 'Cancel'))}</button><button class="ui-btn primary" type="button" data-save>${esc(L('创建', 'Create'))}</button>`,
      onMount(m) {
        m.querySelector('[data-cancel]').onclick = () => UI.closeModal();
        m.querySelector('[data-save]').onclick = async () => {
          const user = m.querySelector('[data-f="user"]').value.trim();
          const p1 = m.querySelector('[data-f="pass"]').value;
          const p2 = m.querySelector('[data-f="pass2"]').value;
          const groups = [...m.querySelectorAll('[data-group]:checked')].map((x) => x.dataset.group);
          if (!/^[A-Za-z0-9_.\-]{1,32}$/.test(user)) { toast(L('用户名需为 1-32 位字母/数字/_/./-', 'User name: 1-32 chars of letters/digits/_/./-'), 'err'); return; }
          if (p1.length < 8) { toast(L('密码至少 8 位', 'Password must be at least 8 characters'), 'err'); return; }
          if (p1 !== p2) { toast(L('两次密码不一致', 'Passwords do not match'), 'err'); return; }
          if (!groups.length) { toast(L('请至少选择一个用户组', 'Select at least one group'), 'err'); return; }
          const btn = m.querySelector('[data-save]'); btn.disabled = true;
          try {
            await api('/api/webui/users', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ user, password: p1, groups }) });
            UI.closeModal();
            toast(L('账户已创建', 'Account created'), 'ok');
            await reloadWebui();
          } catch (e) { btn.disabled = false; toast((e && e.message) || L('创建失败', 'Create failed'), 'err'); }
        };
      }
    });
  }
  function openWebuiUserEdit(u) {
    const isSelf = u.user === ((US.auth || {}).user || state.authUser);
    const selected = wuGroups(u);
    if (!selected.length) selected.push('viewer');
    UI.openModal({
      title: L('编辑 WebUI 账户', 'Edit WebUI account'),
      sub: L('仅作用于本机登录账户，与 RouterOS 用户无关', 'Local sign-in account only; unrelated to RouterOS users'),
      body: `<div class="ui-fields">
        <label class="ui-field full"><span>${esc(L('用户名', 'User name'))}<em>*</em></span><input data-f="user" value="${ex(u.user)}" autocomplete="off" maxlength="32"></label>
        <label class="ui-field"><span>${esc(L('新密码', 'New password'))}</span><input data-f="pass" type="password" autocomplete="new-password" placeholder="${esc(L('至少 8 位', 'At least 8 characters'))}"></label>
        <label class="ui-field"><span>${esc(L('确认新密码', 'Confirm password'))}</span><input data-f="pass2" type="password" autocomplete="new-password" placeholder="${esc(L('再次输入新密码', 'Repeat the new password'))}"></label>
      </div>
      <div class="ui-subhead">${esc(L('用户组（决定可见页面与可执行操作）', 'Groups (gate pages and actions)'))}</div>
      ${groupSwitchRows(selected)}
      <div class="notice blue" style="margin-top:12px">${ic('shield')}<div>${esc(isSelf ? L('修改的是当前登录账户：保存后立即按新权限刷新界面，会话自动延续。', 'This is the signed-in account: the UI refreshes to the new capabilities immediately, session continues.') : L('用户组变更会让该账户的其它会话立即失效。', 'Group changes revoke the account’s other sessions.'))}</div></div>`,
      foot: `<button class="ui-btn" type="button" data-cancel>${esc(L('取消', 'Cancel'))}</button><button class="ui-btn primary" type="button" data-save>${esc(L('保存', 'Save'))}</button>`,
      onMount(m) {
        m.querySelector('[data-cancel]').onclick = () => UI.closeModal();
        m.querySelector('[data-save]').onclick = async () => {
          const newName = m.querySelector('[data-f="user"]').value.trim();
          const p1 = m.querySelector('[data-f="pass"]').value;
          const p2 = m.querySelector('[data-f="pass2"]').value;
          const groups = [...m.querySelectorAll('[data-group]:checked')].map((x) => x.dataset.group);
          if (!/^[A-Za-z0-9_.\-]{1,32}$/.test(newName)) { toast(L('用户名需为 1-32 位字母/数字/_/./-', 'User name: 1-32 chars of letters/digits/_/./-'), 'err'); return; }
          if (p1 && p1.length < 8) { toast(L('密码至少 8 位', 'Password must be at least 8 characters'), 'err'); return; }
          if (p1 !== p2) { toast(L('两次密码不一致', 'Passwords do not match'), 'err'); return; }
          if (!groups.length) { toast(L('请至少选择一个用户组', 'Select at least one group'), 'err'); return; }
          if (isSelf && !groups.some((n) => { const g = wgBy(n); return g && wgCaps(g).indexOf('users:manage') >= 0; })) {
            toast(L('不能移除自己的用户管理权限', 'You cannot remove your own users:manage capability'), 'err');
            return;
          }
          if (newName === u.user && !p1 && groups.slice().sort().join() === wuGroups(u).slice().sort().join()) {
            toast(L('没有需要保存的修改', 'Nothing to save'), 'err');
            return;
          }
          const btn = m.querySelector('[data-save]'); btn.disabled = true;
          try {
            const r = await api('/api/webui/users/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ user: u.user, newName, password: p1 || undefined, groups }) });
            UI.closeModal();
            toast(L('账户已更新', 'Account updated'), 'ok');
            if (isSelf && r.user) { state.authUser = r.user; window.dispatchEvent(new Event('ros-auth-updated')); }
            await reloadWebui();
            if (isSelf && typeof refreshAccess === 'function') await refreshAccess();
          } catch (e) { btn.disabled = false; toast((e && e.message) || L('保存失败', 'Save failed'), 'err'); }
        };
      }
    });
  }
  function openWebuiGroupEdit(g) {
    const isNew = !g;
    const name = isNew ? '' : wgName(g);
    const sys = isNew ? false : wgSystem(g);
    const locked = sys && name === 'admin';
    const selected = new Set(isNew ? ['view'] : wgCaps(g));
    UI.openModal({
      title: isNew ? L('新建用户组', 'New user group') : (locked ? L('内置管理员组权限', 'Built-in admin capabilities') : L('编辑用户组权限', 'Edit group capabilities')),
      sub: isNew ? L('用户组决定可见页面与可执行操作', 'Groups gate visible pages and actions') : (name + ' · ' + (sys ? L('内置组', 'Built-in group') : L('自定义组', 'Custom group'))),
      body: `<div class="ui-fields">
        <label class="ui-field full"><span>${esc(L('组名', 'Group name'))}<em>*</em></span><input data-f="name" value="${ex(name)}" ${isNew ? '' : 'readonly'} maxlength="32" placeholder="viewer-lite" autocomplete="off"></label>
        <label class="ui-field full"><span>${esc(L('说明', 'Description'))}</span><input data-f="desc" value="${ex(isNew ? '' : wgDesc(g))}" ${isNew ? '' : 'readonly'} maxlength="80" placeholder="${esc(L('例如：只读访客', 'e.g. read-only guest'))}"></label>
      </div>
      <div class="ui-subhead">${esc(L('权限能力', 'Capabilities'))}</div>
      <div class="ui-cap-grid">${capSwitchRows(selected, locked)}</div>
      ${locked
        ? `<div class="notice amber" style="margin-top:12px">${ic('shield')}<div>${esc(L('内置管理员组拥有全部能力且不可修改，避免误操作导致无人可管理。', 'The built-in admin group always has every capability and cannot be changed, so nobody gets locked out.'))}</div></div>`
        : `<div class="notice blue" style="margin-top:12px">${ic('shield')}<div>${esc(L('users:manage 为超级能力：同时可管理用户、查看 UI 设置并绕过其余能力校验。保存后对已登录会话立即生效。', 'users:manage is a super capability: it also manages users, opens UI settings and bypasses other checks. Changes apply to live sessions immediately.'))}</div></div>`}`,
      foot: locked
        ? `<button class="ui-btn" type="button" data-cancel>${esc(L('关闭', 'Close'))}</button>`
        : `<button class="ui-btn" type="button" data-cancel>${esc(L('取消', 'Cancel'))}</button><button class="ui-btn primary" type="button" data-save>${esc(L('保存', 'Save'))}</button>`,
      onMount(m) {
        const cancel = m.querySelector('[data-cancel]');
        if (cancel) cancel.onclick = () => UI.closeModal();
        const save = m.querySelector('[data-save]');
        if (!save) return;
        save.onclick = async () => {
          const gname = isNew ? m.querySelector('[data-f="name"]').value.trim() : name;
          const desc = isNew ? m.querySelector('[data-f="desc"]').value.trim() : wgDesc(g);
          const caps = [...m.querySelectorAll('[data-cap]:checked')].map((x) => x.dataset.cap);
          if (!/^[A-Za-z0-9_.\-]{1,32}$/.test(gname)) { toast(L('组名需为 1-32 位字母/数字/_/./-', 'Group name: 1-32 chars of letters/digits/_/./-'), 'err'); return; }
          if (!caps.length) { toast(L('请至少选择一项能力', 'Select at least one capability'), 'err'); return; }
          save.disabled = true;
          try {
            if (isNew) await api('/api/groups', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: gname, description: desc, caps, scope: 'all' }) });
            else await api('/api/groups/caps', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: gname, caps }) });
            UI.closeModal();
            toast(isNew ? L('用户组已创建', 'Group created') : L('权限已更新', 'Capabilities updated'), 'ok');
            await reloadWebui();
            if (typeof refreshAccess === 'function' && wuGroups((WEBUI.users || []).find((x) => x.user === ((US.auth || {}).user || state.authUser)) || {}).indexOf(gname) >= 0) {
              await refreshAccess();
            }
          } catch (e) { save.disabled = false; toast((e && e.message) || L('保存失败', 'Save failed'), 'err'); }
        };
      }
    });
  }
  async function deleteWebuiGroup(g) {
    const name = wgName(g);
    const ok = await ask(L('删除用户组', 'Delete group'), `<b>${ex(name)}</b> ${L('将被删除，组内成员会失去该组授予的能力。确认继续？', 'will be deleted; members lose the capabilities it granted. Continue?')}`, true, L('删除', 'Delete'));
    if (!ok) return;
    try {
      await api('/api/groups/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      toast(L('用户组已删除', 'Group deleted'), 'ok');
      await reloadWebui();
      if (typeof refreshAccess === 'function') await refreshAccess();
    } catch (e) { toast((e && e.message) || L('删除失败', 'Delete failed'), 'err'); }
  }
  function webuiScore() {
    const auth = US.auth || {};
    const count = (WEBUI.users || []).length;
    let s = 55;
    if (auth.enabled) s += 20;
    if ((US.twofa || {}).enabled) s += 10;
    if (count) s += 8;
    if (count <= 1) s += 7;
    return Math.max(0, Math.min(100, s));
  }
  function webuiSecurityCardHtml() {
    const auth = US.auth || {};
    return `<section class="card span3 pg-webui-tall" id="pgSecurityCard">
          <div class="card-head"><div><h2 class="card-title">${esc(L('安全摘要', 'Security summary'))}</h2><div class="card-sub">${esc(L('账户 · 登录保护 · 端口', 'Accounts · protection · port'))}</div></div>${auth.enabled ? '<span class="badge allow">AUTH</span>' : '<span class="badge neutral">OPEN</span>'}</div>
          <div class="rail-body pg-webui-vals">
            <div class="kv"><span>${esc(L('登录保护', 'Login protection'))}</span><b>${auth.enabled ? esc(L('已启用', 'On')) : esc(L('未启用', 'Off'))}</b></div>
            <div class="kv"><span>${esc(L('双因素认证', 'Two-factor'))}</span><b>${(US.twofa || {}).enabled ? esc(L('已启用 · TOTP', 'Enabled · TOTP')) : esc(L('未启用', 'Off'))}</b></div>
            <div class="kv"><span>${esc(L('容器端口', 'Container port'))}</span><b class="mono">${US.webPort || '—'}</b></div>
            <div class="kv"><span>${esc(L('安全评分', 'Security score'))}</span><b>${webuiScore()} / 100</b></div>
            <div class="bar-line"><i style="width:${webuiScore()}%;background:${webuiScore() >= 80 ? 'var(--v2-green)' : 'var(--v2-amber)'}"></i></div>
            <div class="pg-btn-row pg-webui-sec-actions">
              <button class="btn" type="button" data-act="webui-port">${ic('layers')}${esc(L('端口', 'Port'))}</button>
              <button class="btn primary" type="button" data-act="webui-2fa">${ic('shield')}${esc((US.twofa || {}).enabled ? L('管理 2FA', 'Manage 2FA') : L('启用 2FA', 'Enable 2FA'))}</button>
            </div>
            <div class="pg-webui-sec-foot">
              <button class="pg-webui-sec-pill" type="button" data-act="webui-security-detail">${esc(L('详细设置', 'Detailed settings'))}</button>
            </div>
          </div>
        </section>`;
  }
  /* 安全摘要详情：不走卡片内折叠，改由弹窗承载，默认卡片只留摘要与常用操作 */
  function openWebuiSecurityDetail() {
    const auth = US.auth || {};
    const body = `<div class="pg-webui-sec-detail">
      <div class="kv"><span>${esc(L('当前账户', 'Signed in'))}</span><b class="mono">${ex(auth.user || '—')}</b></div>
      <div class="kv"><span>${esc(L('发布端口', 'Published port'))}</span><b class="mono">${US.hostPort || '—'}</b></div>
      <div class="kv"><span>${esc(L('WebUI 账户', 'WebUI accounts'))}</span><b>${(WEBUI.users || []).length}</b></div>
      <div class="kv"><span>${esc(L('验证方式', 'Method'))}</span><b>TOTP · 30s</b></div>
      <div class="kv"><span>${esc(L('会话有效期', 'Session lifetime'))}</span><b>7d</b></div>
      <div class="notice ${(US.twofa || {}).enabled ? 'green' : 'blue'}">${ic('shield')}<div>${esc((US.twofa || {}).enabled ? L('登录时需输入验证器中的 6 位动态码。若提示验证码不正确，请将手机时间设为自动同步，并使用最新刷新的验证码。', 'Enter the 6-digit code from your authenticator to sign in. If a code is rejected, set your phone time to auto-sync and use the latest code.') : L('建议启用 2FA，避免仅凭密码即可访问管理界面。支持 Microsoft / Google Authenticator、1Password 等 TOTP 应用。', 'Enable 2FA so a password alone cannot open the management UI. Works with Microsoft / Google Authenticator, 1Password and other TOTP apps.'))}</div></div>
    </div>`;
    const foot = `${auth.enabled ? '<button class="btn danger" id="pgSecDisable" type="button">' + esc(L('关闭登录保护', 'Disable protection')) + '</button>' : ''}<button class="btn" data-close type="button">${esc(L('关闭', 'Close'))}</button>`;
    if (window.UI && window.UI.openModal) {
      window.UI.openModal({
        title: L('详细设置', 'Detailed settings'),
        sub: L('安全摘要 · 账户与登录保护', 'Security summary · accounts & login protection'),
        body, foot,
        onMount: () => {
          const btn = document.getElementById('pgSecDisable');
          if (btn) btn.onclick = () => { window.UI.closeModal && window.UI.closeModal(); disableAuth(); };
        },
      });
    }
  }
  /* 商业授权状态卡：登录后展示机器码/套餐/到期，便于离线续期。
     数据一次拉取（会话内不会变），卡片结构固定，仅用 PageRuntime.patch 替换内容区。 */
  const LIC = { at: 0, data: null };
  function licenseCardInner() {
    const d = LIC.data || {};
    const tierName = { standard: L('标准版', 'Standard'), pro: L('专业版', 'Pro'), enterprise: L('企业版', 'Enterprise') }[d.tier] || (d.tier || '—');
    const licensed = d.licensed === true;
    const badge = licensed
      ? `<span class="status ok">${ic('check')}${esc(L('已授权', 'Activated'))}</span>`
      : `<span class="status">${esc(L('未授权', 'Not activated'))}</span>`;
    return `<div class="card-head"><div><h2 class="card-title">${esc(L('授权许可', 'License'))}</h2>
        <div class="card-sub">${esc(L('离线许可证 · 机器码绑定', 'Offline license · machine-bound'))}</div></div>${badge}</div>
      <div style="padding:0 18px 18px">
        <div style="font-size:11px;color:var(--v2-faint);margin-bottom:5px">${esc(L('机器码', 'Machine ID'))}</div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:14px">
          <code style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px">${esc(d.machineId || '—')}</code>
          <button class="btn sm" type="button" data-act="lic-copy">${esc(L('复制', 'Copy'))}</button>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:12px;padding:6px 0;border-top:1px solid var(--v2-line)"><span style="color:var(--v2-faint)">${esc(L('套餐', 'Tier'))}</span><b>${esc(tierName)}</b></div>
        <div style="display:flex;justify-content:space-between;font-size:12px;padding:6px 0"><span style="color:var(--v2-faint)">${esc(L('到期', 'Expires'))}</span><b>${esc(d.expire || '—')}</b></div>
        ${d.note ? `<div style="display:flex;justify-content:space-between;font-size:12px;padding:6px 0"><span style="color:var(--v2-faint)">${esc(L('备注', 'Note'))}</span><b>${esc(d.note)}</b></div>` : ''}
        <p style="font-size:11px;color:var(--v2-faint);line-height:1.6;margin:10px 0 0">${esc(L('续期时把机器码发给管理员，拿到新许可证后在登录页导入即可。', 'For renewal, send the machine ID to your administrator and import the new license on the sign-in page.'))}</p>
      </div>`;
  }
  function licenseCardShell() {
    return `<section class="card" id="pgLicenseCard"><div id="pgLicenseInner"></div></section>`;
  }
  function loadLicenseCard() {
    api('/api/license/status').then((d) => {
      LIC.data = d || {}; LIC.at = Date.now();
      const inner = $('pgLicenseInner');
      if (inner && state.section === 'webuiSettings') PageRuntime.patch(inner, licenseCardInner());
      const copy = document.querySelector('#pgLicenseCard [data-act="lic-copy"]');
      const mid = (LIC.data && LIC.data.machineId) || '';
      if (copy) copy.onclick = () => {
        const ta = document.createElement('textarea'); ta.value = mid;
        ta.style.cssText = 'position:fixed;left:-9999px;opacity:0'; document.body.appendChild(ta);
        ta.focus(); ta.select(); try { document.execCommand('copy'); } catch (e) {} ta.remove();
        UI.toast(L('机器码已复制', 'Machine ID copied'), 'success');
      };
    }).catch(() => {});
  }
  function webuiSettingsHtml() {
    const head = window.webuiHubHead ? window.webuiHubHead('webuiSettings', {
      meta: '',
      actions: `<button class="btn primary" type="button" data-act="webui-backup">${ic('download')}${esc(L('备份', 'Backup'))}</button>
        <button class="btn" type="button" data-act="webui-import">${ic('upload')}${esc(L('备份导入', 'Restore'))}</button>`,
    }) : '';
    return `${head}
    ${WEBUI.err ? `<div class="notice" style="color:var(--v2-red)">${ex(WEBUI.err)}</div>` : ''}
    <div class="grid align-start pg-webui-grid">
      ${webuiUsersKpiHtml()}
      ${webuiGroupsKpiHtml()}
      ${webuiTokenKpiHtml()}
      ${dataUsageCardHtml()}
      <div class="span8 pg-webui-main">
        ${webuiUserCardHtml()}
        <div id="pgNotifyBody" class="pg-webui-flat">${notifyCardHtml()}</div>
        <div id="pgDpBody" class="pg-webui-flat">${dataPolicyCardsHtml('')}</div>
        ${auditStreamCardHtml()}
      </div>
      <div class="span4 rail pg-webui-rail">
        ${licenseCardShell()}
        ${webuiSecurityCardHtml()}
      </div>
    </div>`;
  }
  function paintWebuiSettings() {
    if (state.section !== 'webuiSettings') return;
    const c = $('content'); if (!c) return;
    /* pg-updates 复用检查更新卡的既有样式 */
    c.className = 'content dash pg-webui pg-updates';
    PageRuntime.patch(c, webuiSettingsHtml());
    bindNotifyInline();
    loadLicenseCard();
  }
  function bindNotifyInline() {
    const card = $('pgNotifyBody') || document.querySelector('.pg-notify-card');
    if (card) {
      bindNotifyBellTable(card);           // 通知中心分类：类别开关表格
    }
  }
  function paintNotifyCardOnly() {
    const box = $('pgNotifyBody');
    if (!box) return;
    PageRuntime.patch(box, notifyCardHtml());
    bindNotifyInline();
  }
  /* ---- webUI 审计日志 / API Token 详情面板 ---- */
  async function openAuditPanel() {
    if (!window.UI || !UI.openModal) return;
    const d = await api('/api/audit').catch(() => null);
    if (d && Array.isArray(d.events)) WEBUI.audit = d.events;
    const rows = WEBUI.audit || [];
    const body = rows.length
      ? `<div class="table-scroll"><table class="dt"><colgroup><col style="width:88px"><col style="width:88px"><col style="width:110px"><col style="width:120px"><col></colgroup>
          <thead><tr><th>${esc(L('时间', 'Time'))}</th><th>${esc(L('事件', 'Event'))}</th><th>${esc(L('用户', 'User'))}</th><th>${esc(L('来源 IP', 'Source IP'))}</th><th>${esc(L('详情', 'Detail'))}</th></tr></thead>
          <tbody>${rows.slice(0, 200).map((e) => `<tr>
            <td class="mono">${ex(fmtTs(e.ts))}</td><td class="mono">${ex(e.event)}</td>
            <td>${ex(e.username || '—')}</td><td class="mono">${ex(e.ip || '—')}</td>
            <td class="mono">${ex(e.detail && typeof e.detail === 'object' ? JSON.stringify(e.detail) : (e.detail || ''))}</td></tr>`).join('')}</tbody></table></div>`
      : emptyBox(L('暂无审计事件', 'No audit events'), L('登录、账户变更与配置写入会记录在这里', 'Sign-ins, account changes and config writes appear here'));
    UI.openModal({ title: L('审计日志', 'Audit log'), sub: L('webUI 自身操作记录 · 最近 200 条', 'webUI activity · last 200 events'), wide: true,
      body, actions: [{ label: L('关闭', 'Close') }] });
  }
  function tokenRowsHtml() {
    const rows = WEBUI.tokens || [];
    if (!rows.length) return emptyBox(L('暂无令牌', 'No tokens'), L('创建一个 Bearer 令牌供外部脚本调用本 webUI', 'Create a Bearer token for external API calls'));
    return `<div class="table-scroll"><table class="dt"><colgroup><col style="width:190px"><col style="width:130px"><col style="width:120px"><col style="width:120px"><col style="width:64px"></colgroup>
      <thead><tr><th>${esc(L('前缀 / 名称', 'Prefix / name'))}</th><th>${esc(L('权限范围', 'Scopes'))}</th><th>${esc(L('创建', 'Created'))}</th><th>${esc(L('到期', 'Expires'))}</th><th></th></tr></thead>
      <tbody>${rows.map((t) => {
        const expired = t.expiresAt && t.expiresAt < Date.now();
        const scopes = Array.isArray(t.scopes) ? t.scopes : [];
        const scopeHtml = scopes.length ? scopes.map((s) => `<span class="scope-pill">${ex(s)}</span>`).join('') : '—';
        return `<tr><td><span class="cell tok-cell"><b class="mono">${ex(t.prefix || '—')}</b><small>${ex(t.name || '—')}</small></span></td>
          <td>${scopeHtml}</td>
          <td class="mono">${ex(fmtTs(t.createdAt))}</td>
          <td class="mono">${t.revoked ? ex(L('已撤销', 'Revoked')) : expired ? ex(L('已过期', 'Expired')) : (t.expiresAt ? ex(fmtTs(t.expiresAt)) : ex(L('永不过期', 'Never')))}</td>
          <td>${t.revoked ? '' : `<button class="btn danger sm" type="button" data-tok-revoke="${ex(t.prefix)}">${esc(L('撤销', 'Revoke'))}</button>`}</td></tr>`;
      }).join('')}</tbody></table></div>`;
  }
  async function refreshTokenPanel(modal) {
    const d = await api('/api/api-tokens').catch(() => null);
    if (d && Array.isArray(d.tokens)) WEBUI.tokens = d.tokens;
    const box = modal && modal.querySelector('#pgTokenList');
    if (box) PageRuntime.patch(box, tokenRowsHtml());
    const kpi = $('pgTokenCard'); if (kpi) PageRuntime.patchOuter(kpi, webuiTokenKpiHtml());
  }
  function openTokenPanel() {
    if (!window.UI || !UI.openModal) return;
    UI.openModal({
      title: L('API 令牌', 'API tokens'), sub: L('Bearer 令牌 · 供外部脚本调用本 webUI 的 API', 'Bearer tokens for external API access'), wide: true,
      body: `<div id="pgTokenList">${tokenRowsHtml()}</div>
        <div class="ui-hint" style="margin-top:12px">${esc(L('令牌仅在创建时显示一次，请立即复制保存；撤销后即刻失效。', 'The token is shown only once at creation — copy it immediately. Revocation takes effect at once.'))}</div>`,
      actions: [
        { label: L('关闭', 'Close') },
        { label: L('创建令牌', 'Create token'), cls: 'primary', onClick: () => openTokenCreate(null) },
      ],
      onMount(m) {
        m.addEventListener('click', async (e) => {
          const btn = e.target.closest('[data-tok-revoke]'); if (!btn) return;
          const prefix = btn.dataset.tokRevoke;
          UI.openConfirm({ title: L('撤销令牌', 'Revoke token'), danger: true, confirmLabel: L('撤销', 'Revoke'),
            message: L('确定撤销前缀为 ' + prefix + ' 的令牌？此操作不可恢复。', 'Revoke token ' + prefix + '? This cannot be undone.'),
            onConfirm: async () => {
              const r = await api('/api/api-tokens/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix }) }).catch((e) => ({ error: e.message }));
              if (r && r.error) toast(r.error, 'err');
              else { toast(L('已撤销', 'Revoked'), 'ok'); await refreshTokenPanel(m); }
            } });
        });
      }
    });
  }
  function openTokenCreate(parentModal) {
    if (!window.UI || !UI.openForm) return;
    UI.openForm({
      title: L('创建 API 令牌', 'Create API token'), sub: L('用于 Authorization: Bearer 调用', 'Use with Authorization: Bearer'),
      note: L('权限范围留空表示继承当前用户的全部能力。到期时间用 Go 时长格式，如 720h（30 天）、8760h（1 年），留空表示永不过期。', 'Leave scopes empty to inherit all capabilities of the current user. Expiry uses Go duration, e.g. 720h (30 days) or 8760h (1 year); empty means never.'),
      fields: [
        { key: 'name', label: L('名称', 'Name'), type: 'text', value: '', placeholder: L('例如：备份脚本', 'e.g. backup script'), required: true },
        { key: 'scopes', label: L('权限范围', 'Scopes'), type: 'text', value: '', placeholder: 'view,config:write', hint: L('逗号分隔，留空=当前用户全部权限', 'Comma-separated, empty = all of current user') },
        { key: 'expiresIn', label: L('有效期', 'Expires in'), type: 'text', value: '720h', placeholder: '720h', hint: L('Go 时长格式，留空=永不过期', 'Go duration, empty = never') },
      ],
      submitLabel: L('创建', 'Create'),
      async onSubmit(v) {
        const body = { name: String(v.name || '').trim(), scopes: String(v.scopes || '').split(',').map((s) => s.trim()).filter(Boolean), expiresIn: String(v.expiresIn || '').trim() };
        if (!body.name) { toast(L('请填写名称', 'Name required'), 'err'); return false; }
        const r = await api('/api/api-tokens', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch((e) => ({ error: e.message }));
        if (r && r.error) { toast(r.error, 'err'); return false; }
        toast(L('令牌已创建，请立即复制', 'Token created — copy it now'), 'ok');
        /* openForm 在 onSubmit 返回后会调用 closeModal()；延后一拍再开新弹窗，避免被一起关掉 */
        setTimeout(() => {
          UI.openModal({ title: L('新令牌', 'New token'), sub: L('仅显示这一次', 'Shown only once'),
            body: `<div class="ui-hint">${esc(L('请复制并妥善保存，关闭后无法再次查看完整令牌。', 'Copy and store it safely — the full token cannot be shown again.'))}</div>
              <div class="token-show mono" id="pgNewToken">${ex(r.token)}</div>`,
            actions: [{ label: L('复制', 'Copy'), cls: 'primary', keepOpen: true, onClick: async () => { try { await navigator.clipboard.writeText(r.token); } catch (e) { legacyCopy(r.token); } toast(L('已复制', 'Copied'), 'ok'); } },
                      { label: L('完成', 'Done') }] });
        }, 0);
        await refreshTokenPanel(parentModal);
        return true;
      }
    });
  }
  function downloadText(text, name, mime) {
    const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  function pickBackupFile(accept) {
    return new Promise((resolve) => {
      let inp = $('pgBackupFile');
      if (!inp) {
        inp = document.createElement('input');
        inp.type = 'file'; inp.id = 'pgBackupFile'; inp.hidden = true;
        document.body.appendChild(inp);
      }
      inp.value = ''; inp.accept = accept;
      inp.onchange = () => { const f = inp.files && inp.files[0]; resolve(f ? f.text() : null); };
      inp.click();
    });
  }
  function webuiStamp() { return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-'); }
  async function doWebuiBackup() {    try {
      const r = await api('/api/webui/backup');
      const local = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i); if (k && k.indexOf('ros-') === 0) local[k] = localStorage.getItem(k);
      }
      r.localStorage = local;
      downloadText(JSON.stringify(r, null, 2), 'ros-center-backup-' + webuiStamp() + '.json', 'application/json');
      toast(L('完整备份已下载', 'Full backup downloaded'), 'ok');
    } catch (e) { toast((e && e.message) || L('备份失败', 'Backup failed'), 'err'); }
  }
  async function doWebuiRestore() {
    const ok = await ask(L('导入 WebUI 备份', 'Restore WebUI backup'),
      esc(L('将覆盖当前所有 WebUI 设置（设备、拓扑、头像、账户与 2FA 等），导入前会自动留存当前配置副本。确定继续？', 'This overwrites all WebUI settings (devices, topology, avatars, accounts and 2FA). A safety copy is saved first. Continue?')), true, L('继续导入', 'Restore'));
    if (!ok) return;
    try {
      const text = await pickBackupFile('.json,application/json'); if (!text) return;
      const b = JSON.parse(text);
      if (b.format !== 'ros-center-backup' || !b.files) throw new Error(L('备份文件格式不正确', 'Invalid backup file'));
      const r = await api('/api/webui/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
      if (b.localStorage && typeof b.localStorage === 'object') {
        for (const [k, v] of Object.entries(b.localStorage)) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
      }
      toast(L('导入完成', 'Restore complete') + ' · ' + (r.written || 0) + ' files · ' + (r.icons || 0) + ' icons · ' + (r.avatars || 0) + ' avatars', 'ok');
      setTimeout(() => location.reload(), 1200);
    } catch (e) { toast((e && e.message) || L('导入失败', 'Restore failed'), 'err'); }
  }
  /* ---------- 日志中心 ---------- */
  const TOPIC_META = {
    system: { zh: '系统', en: 'System', cls: 't-system' },
    firewall: { zh: '防火墙', en: 'Firewall', cls: 't-firewall' },
    dhcp: { zh: 'DHCP', en: 'DHCP', cls: 't-dhcp' },
    pppoe: { zh: 'PPPoE', en: 'PPPoE', cls: 't-pppoe' },
    ppp: { zh: 'PPP', en: 'PPP', cls: 't-pppoe' },
    wireguard: { zh: 'WireGuard', en: 'WireGuard', cls: 't-wg' },
    wg: { zh: 'WireGuard', en: 'WireGuard', cls: 't-wg' },
    wifi: { zh: '无线', en: 'WiFi', cls: 't-wifi' },
    wireless: { zh: '无线', en: 'Wireless', cls: 't-wifi' },
    ip: { zh: 'IP', en: 'IP', cls: 't-ip' },
    interface: { zh: '接口', en: 'Interface', cls: 't-other' },
    ntp: { zh: '时间', en: 'NTP', cls: 't-ntp' },
    user: { zh: '用户', en: 'User', cls: 't-user' },
    account: { zh: '账户', en: 'Account', cls: 't-user' },
    warning: { zh: '警告', en: 'Warning', cls: 't-warning' },
    error: { zh: '错误', en: 'Error', cls: 't-error' },
    critical: { zh: '严重', en: 'Critical', cls: 't-error' }
  };
  /* RouterOS 日志 topic 别名归一到设计稿的几种事件种类：
     即使某类当前 0 条，筛选按钮也固定显示（例如路由器未开启 firewall 日志时）。 */
  const PRIMARY_TOPICS = ['system', 'firewall', 'dhcp', 'pppoe', 'wireguard'];
  const TOPIC_ALIAS = {
    info: 'system', warning: 'system', error: 'system', debug: 'system', critical: 'system',
    kernel: 'system', license: 'system', install: 'system', watchdog: 'system', clock: 'system', health: 'system',
    filter: 'firewall', nat: 'firewall', mangle: 'firewall', raw: 'firewall', security: 'firewall', addresslist: 'firewall',
    'dhcp-server': 'dhcp', 'dhcp-client': 'dhcp', lease: 'dhcp',
    ppp: 'pppoe', l2tp: 'pppoe', sstp: 'pppoe', ovpn: 'pppoe', openvpn: 'pppoe',
    wg: 'wireguard', wireless: 'wifi', capsman: 'wifi',
    dns: 'ip', route: 'ip', arp: 'ip', neighbor: 'ip', ipv6: 'ip',
    bridge: 'interface', vlan: 'interface', ether: 'interface', ethernet: 'interface', bonding: 'interface',
    time: 'ntp', account: 'user', ssh: 'user', api: 'user', web: 'user', webfig: 'user', winbox: 'user',
  };
  const LEVEL_META = {
    error: { zh: '严重', en: 'Critical', cls: 'error' },
    warning: { zh: '提醒', en: 'Warning', cls: 'warning' },
    info: { zh: '正常', en: 'Normal', cls: 'info' },
    recovered: { zh: '恢复', en: 'Recovered', cls: 'recovered' },
    debug: { zh: '调试', en: 'Debug', cls: 'info' }
  };
  function logTopic(row) {
    const parts = String(row.topics || '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const t = parts.find((p) => !['info', 'warning', 'error', 'debug', 'critical'].includes(p));
    if (!t) return 'system';
    return TOPIC_ALIAS[t] || t;
  }
  /* 固定展示设计稿的 5 类 + 数据中实际出现的其他种类（最多 3 类），firewall 不再因 0 条而消失 */
  function logChips() {
    const counts = topicCounts();
    const byTopic = new Map(counts.map((x) => [x.topic, x.n]));
    const extras = counts.filter((x) => PRIMARY_TOPICS.indexOf(x.topic) < 0).slice(0, 3).map((x) => x.topic);
    return PRIMARY_TOPICS.concat(extras).map((topic) => ({ topic, n: byTopic.get(topic) || 0 }));
  }
  /* 通知分类规则命中：关键词按逗号分隔，整句包含即命中；与「通知分类规则」卡片同源 */
  function notifRuleHit(row, k) {
    const r = (notifRules()[k] || {});
    if (r.enabled === false) return false;
    const text = [row.message, row.topics, logTopic(row)].map((x) => String(x == null ? '' : x)).join(' ').toLowerCase();
    return String(r.keywords || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      .some((kw) => text.includes(kw));
  }
  /* 事件流级别 = 铃铛通知口径：严重红 / 提醒黄 / 正常蓝 / 恢复绿。
     RouterOS 自带的 error/warning 话题优先，其余按可编辑规则归类。 */
  function logLevel(row) {
    const t = String(row.topics || '').toLowerCase();
    const msg = String(row.message || '');
    if (/\b(error|critical|fatal)\b/.test(t) || /(error|failed|failure|denied|timeout|中断)/i.test(msg)) return 'error';
    if (/\bwarning\b/.test(t) || /(dropped|down|exceeded)/i.test(msg)) return 'warning';
    if (notifRuleHit(row, 'red')) return 'error';
    if (notifRuleHit(row, 'amber')) return 'warning';
    if (notifRuleHit(row, 'green')) return 'recovered';
    if (notifRuleHit(row, 'blue')) return 'info';
    if (/\bdebug\b/.test(t)) return 'debug';
    return 'info';
  }
  window.__notifLevelOf = logLevel;
  function logTs(row) {
    const m = String(row.time || '').match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return null;
    const d = new Date();
    d.setHours(num(m[1]), num(m[2]), num(m[3]), 0);
    return d.getTime();
  }
  /* 搜索同时覆盖：级别（错误/警告/信息/调试，中英文）、话题（原始 topics + 归一分类）、内容、时间。
     级别既可搜索，也可用下方 level 胶囊直接筛选，便于一键定位严重/警告。 */
  function logSearchText(r) {
    const lv = logLevel(r), lm = LEVEL_META[lv] || {};
    return [r.message, r.topics, logTopic(r), TOPIC_META[logTopic(r)] && TOPIC_META[logTopic(r)].zh,
      lm.zh, lm.en, lv, r.time].map((x) => String(x == null ? '' : x)).join(' ').toLowerCase();
  }
  function logFiltered() {
    const q = LG.q.trim().toLowerCase();
    return (LG.rows || []).filter((r) => {
      if (LG.topic !== 'all' && logTopic(r) !== LG.topic) return false;
      if (LG.level !== 'all' && logLevel(r) !== LG.level) return false;
      if (!q) return true;
      return logSearchText(r).includes(q);
    });
  }
  function logLevelChips() {
    const rows = LG.rows || [];
    const counts = { all: rows.length, error: 0, warning: 0, info: 0, recovered: 0, debug: 0 };
    rows.forEach((r) => { const lv = logLevel(r); if (counts[lv] != null) counts[lv]++; });
    const defs = [['all', L('全部级别', 'All levels')], ['error', L('严重 / 错误', 'Errors')],
      ['warning', L('提醒 / 警告', 'Warnings')], ['info', L('正常', 'Normal')],
      ['recovered', L('恢复', 'Recovered')], ['debug', L('调试', 'Debug')]];
    return defs.map(([lv, label]) => `<button class="chip chip-level${LG.level === lv ? ' on' : ''}${lv === 'error' ? ' chip-danger' : ''}${lv === 'warning' ? ' chip-warning' : ''}${lv === 'recovered' ? ' chip-recovered' : ''}${lv === 'info' ? ' chip-info' : ''}" type="button" data-act="log-level" data-level="${lv}">${esc(label)} <b>${counts[lv]}</b></button>`).join('');
  }
  function logMessageHtml(msg) {
    let s = ex(msg);
    s = s.replace(/(\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b)/g, '<span class="mono">$1</span>');
    s = s.replace(/\b([0-9A-F]{2}:){5}[0-9A-F]{2}\b/gi, '<span class="mono">$&</span>');
    return s;
  }
  function topicCounts() {
    const map = {};
    (LG.rows || []).forEach((r) => { const t = logTopic(r); map[t] = (map[t] || 0) + 1; });
    return Object.keys(map).sort((a, b) => map[b] - map[a]).map((t) => ({ topic: t, n: map[t] }));
  }
  function logKpis() {
    const rows = LG.rows || [];
    const buf = logBufferStats();
    const now = Date.now();
    const lastHour = rows.filter((r) => { const ts = logTs(r); return ts == null || now - ts <= 3600000; });
    const mins = {};
    lastHour.forEach((r) => { const ts = logTs(r); if (ts == null) return; const k = Math.floor(ts / 60000); mins[k] = (mins[k] || 0) + 1; });
    const peak = Object.keys(mins).reduce((m, k) => Math.max(m, mins[k]), 0);
    const errors = rows.filter((r) => logLevel(r) === 'error');
    const warnings = rows.filter((r) => logLevel(r) === 'warning');
    const newest = rows[0];
    const t = (r) => `${(TOPIC_META[logTopic(r)] || {}).zh || logTopic(r)}`;
    const errTopics = Object.keys(errors.reduce((m, r) => { const k = t(r); m[k] = 1; return m; }, {})).slice(0, 2).join(' · ') || '—';
    const warnTopics = Object.keys(warnings.reduce((m, r) => { const k = t(r); m[k] = 1; return m; }, {})).slice(0, 2).join(' · ') || '—';
    return [
      kpiCard({ label: L('近 1 小时', 'Last hour'), icon: 'log', color: 'blue', num: lastHour.length.toLocaleString('en-US'),
        spark: logSpark(), foot: [`${Math.round(lastHour.length / 60)} ${L('条 / 分', 'per min')}`, `${L('峰值', 'Peak')} ${peak}`] }),
      kpiCard({ label: L('错误', 'Errors'), icon: 'alert', color: 'red', num: String(errors.length),
        state: errors.length ? { dot: 'red', text: L('需要关注', 'Attention') } : { dot: 'green', text: L('无错误', 'None') },
        foot: [newest ? `${L('最近', 'Latest')} ${ex(newest.time || '—')}` : '—', errTopics] }),
      kpiCard({ label: L('警告', 'Warnings'), icon: 'alert', color: 'amber', num: String(warnings.length),
        state: warnings.length ? { dot: 'amber', text: L('已记录', 'Logged') } : { dot: 'green', text: L('无警告', 'None') },
        foot: [warnTopics, newest ? `${L('最近', 'Latest')} ${ex(newest.time || '—')}` : '—'] }),
      kpiCard({ label: L('缓冲区', 'Buffer'), icon: 'device', color: 'violet', num: String(buf.pct), unit: '%', pct: true,
        footHtml: `<span>${buf.kb} KB / ${buf.cap} KB</span><span class="mini-bar" style="max-width:104px"><i style="background:var(--v2-violet);width:${Math.max(2, buf.pct)}%"></i></span>` })
    ].join('');
  }
  function logSpark() {
    const counts = minuteBuckets();
    const max = Math.max.apply(null, counts.concat([1]));
    const pts = counts.map((v, i) => 'L' + (3 + i * 90 / Math.max(1, counts.length - 1)).toFixed(1) + ' ' + (31 - (v / max) * 26).toFixed(1)).join(' ');
    return `<svg class="spark" viewBox="0 0 96 34" preserveAspectRatio="none"><path d="${pts.replace(/^L/, 'M')}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  }
  function minuteBuckets() {
    const now = Date.now();
    const start = Math.floor((now - 30 * 60000) / 60000);
    const counts = new Array(30).fill(0);
    (LG.rows || []).forEach((r) => {
      const ts = logTs(r); if (ts == null) return;
      const idx = Math.floor(ts / 60000) - start;
      if (idx >= 0 && idx < 30) counts[idx]++;
    });
    return counts;
  }
  function logRateChart() {
    const counts = minuteBuckets();
    const max = Math.max.apply(null, counts.concat([1]));
    const X = (i) => (i * 280 / 29);
    const Y = (v) => 88 - (v / max) * 76;
    const line = counts.map((v, i) => (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1)).join(' ');
    const lastI = counts.length - 1;
    return `<div class="rate-chart"><svg viewBox="0 0 280 96" preserveAspectRatio="none" aria-label="${esc(L('日志速率', 'Log rate'))}">
      <line class="grid-line" x1="0" y1="22" x2="280" y2="22"/>
      <line class="grid-line" x1="0" y1="50" x2="280" y2="50"/>
      <line class="grid-line" x1="0" y1="78" x2="280" y2="78"/>
      <path d="${line} L280 96 L0 96 Z" style="fill:var(--v2-accent);opacity:.07"/>
      <path d="${line}" fill="none" style="stroke:var(--v2-accent)" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${X(lastI).toFixed(1)}" cy="${Y(counts[lastI]).toFixed(1)}" r="3" style="fill:var(--v2-accent);stroke:var(--v2-surface)" stroke-width="2"/>
      <text x="0" y="94">-30${L('分', 'm')}</text><text x="140" y="94" text-anchor="middle">-15${L('分', 'm')}</text><text x="280" y="94" text-anchor="end">${esc(L('现在', 'Now'))}</text>
    </svg></div>`;
  }
  function logRowsHtml() {
    const list = logFiltered().slice(0, LG.limit);
    LG.view = list;
    const body = list.map((r, i) => {
      const lvl = logLevel(r);
      const lm = LEVEL_META[lvl] || LEVEL_META.info;
      const topic = logTopic(r);
      const tm = TOPIC_META[topic] || { zh: topic, en: topic, cls: 't-other' };
      return `<tr class="pg-log-row">
        <td><span class="log-time">${ex(r.time || '—')}</span></td>
        <td><span class="level ${lm.cls}"><span class="dot"></span>${esc(L(lm.zh, lm.en))}</span></td>
        <td><span class="topic ${tm.cls}">${ex(topic)}</span></td>
        <td><span class="rf-expand log-msg pg-log-msg"><span class="rf-expand-text">${logMessageHtml(r.message || '')}</span><span class="rf-expand-more" data-rf-expand data-more="${esc(L('展开', 'More'))}" data-less="${esc(L('收起', 'Less'))}">${esc(L('展开', 'More'))}</span></span></td>
        <td><button class="row-more" type="button" data-act="log-more" data-idx="${i}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td>
      </tr>`;
    }).join('');
    return `<div class="table-scroll"><table class="dt dense log-table pg-log-table">
      <colgroup><col style="width:11%"><col style="width:12%"><col style="width:13%"><col><col style="width:34px"></colgroup>
      <thead><tr><th>${esc(L('时间', 'Time'))}</th><th>${esc(L('级别', 'Level'))}</th><th>${esc(L('话题', 'Topic'))}</th><th>${esc(L('消息', 'Message'))}</th><th></th></tr></thead>
      <tbody>${body || `<tr><td colspan="5">${emptyBox(LG.err ? L('日志读取失败', 'Failed to load logs') : L('没有匹配的日志', 'No matching logs'), LG.err || L('调整关键词或话题筛选', 'Adjust keyword or topic'))}</td></tr>`}</tbody>
    </table></div>`;
  }
  /* 表尾：不显示「正在实时滚动」，只保留条数与「加载更早」（每页 12 条） */
  function logFootHtml() {
    const shown = LG.view.length, total = logFiltered().length;
    return `<span>${esc(L('最近', 'Latest'))} ${shown} / ${total} ${esc(L('条', 'entries'))}</span>
      <button class="link" type="button" data-act="log-earlier"${total > shown ? '' : ' disabled'}>${esc(L('加载更早', 'Load earlier'))}${ic('chevron')}</button>`;
  }
  /* 通知分类规则：定义哪些日志显示为红/黄/绿/蓝。
     通知展示在右上角铃铛；此卡片只负责定义与设置规则。 */
  const NOTIF_RULE_KEY = 'rosCenter.notifRules';
  const DEFAULT_NOTIF_RULES = {
    red: { label: '严重', keywords: 'error, failed', enabled: true },
    amber: { label: '提醒', keywords: 'upgrade, firmware update, dns changed, static dns, warning', enabled: true },
    blue: { label: '正常', keywords: 'logged in, login, api login, user authenticated', enabled: true },
    green: { label: '恢复', keywords: 'wireguard, wg, handshake, restored, connected', enabled: true },
  };
  let notifRulesCache = null, notifRulesRaw = null;
  function notifRules() {
    let raw = '';
    try { raw = localStorage.getItem(NOTIF_RULE_KEY) || ''; } catch (e) { /* ignore */ }
    if (notifRulesCache && raw === notifRulesRaw) return notifRulesCache;
    let result = null;
    try {
      const r = JSON.parse(raw || 'null');
      if (r && typeof r === 'object') {
        const merged = Object.assign({}, DEFAULT_NOTIF_RULES, r);
        // 旧口径是 green=正常 / blue=恢复，升级到 blue=正常 / green=恢复 时交换关键词。
        const oldGreen = String((r.green && r.green.keywords) || '');
        const oldBlue = String((r.blue && r.blue.keywords) || '');
        if (/login|logged in|authenticated/i.test(oldGreen) && /wireguard|\bwg\b|handshake/i.test(oldBlue)) {
          merged.blue = Object.assign({}, merged.blue, { keywords: oldGreen });
          merged.green = Object.assign({}, merged.green, { keywords: oldBlue });
        }
        result = merged;
      }
    } catch (e) { /* ignore */ }
    if (!result) result = JSON.parse(JSON.stringify(DEFAULT_NOTIF_RULES));
    // 名称统一由当前版本定义，避免旧浏览器缓存继续显示旧分类名。
    Object.keys(DEFAULT_NOTIF_RULES).forEach((k) => {
      result[k] = Object.assign({}, result[k], { label: DEFAULT_NOTIF_RULES[k].label });
    });
    notifRulesCache = result; notifRulesRaw = raw;
    return result;
  }
  function logRail() {
    const rows = LG.rows || [];
    const counts = minuteBuckets();
    const total = counts.reduce((a, b) => a + b, 0);
    const peak = Math.max.apply(null, counts.concat([0]));
    const peakI = counts.indexOf(peak);
    const peakTime = peakI >= 0 ? new Date(Date.now() - (29 - peakI) * 60000) : null;
    const avg = Math.round(total / 30);
    const topics = topicCounts().slice(0, 6);
    const maxTopic = topics.length ? topics[0].n : 1;
    const colors = ['var(--v2-red)', 'var(--v2-teal)', 'var(--v2-faint)', 'var(--v2-amber)', 'var(--v2-violet)', 'var(--v2-accent)'];
    const oldest = rows.length ? rows[rows.length - 1] : null;
    const age = LG.at ? Math.max(0, Math.floor((Date.now() - LG.at) / 1000)) : null;
    const buf = logBufferStats(), pref = logRetention();
    return `
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('日志速率', 'Log rate'))}</h2><div class="card-sub">${esc(L('过去 30 分钟', 'Last 30 minutes'))}</div></div>
          ${LG.live ? `<span class="status"><span class="dot is-green"></span>${avg} / ${esc(L('分', 'min'))}</span>` : `<span class="status"><span class="dot is-muted"></span>${esc(L('已暂停', 'Paused'))}</span>`}</div>
        <div class="rail-body">
          ${logRateChart()}
          <div class="kv" style="margin-top:8px"><span>${esc(L('30 分钟均值', '30m average'))}</span><b>${avg} ${esc(L('条 / 分', 'per min'))}</b></div>
          <div class="kv"><span>${esc(L('峰值', 'Peak'))}</span><b>${peak}${peakTime ? ' · ' + String(peakTime.getHours()).padStart(2, '0') + ':' + String(peakTime.getMinutes()).padStart(2, '0') : ''}</b></div>
          <div class="kv"><span>${esc(L('最近更新', 'Updated'))}</span><b>${age == null ? '—' : age + L(' 秒前', 's ago')}</b></div>
        </div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('话题分布', 'Topic distribution'))}</h2><div class="card-sub">${rows.length} ${esc(L('条日志', 'entries'))}</div></div></div>
        <div class="rail-body tight">
          <div class="rank">${topics.map((t, i) => {
            const tm = TOPIC_META[t.topic] || { zh: t.topic, en: t.topic };
            return `<div class="rank-row"><span class="lbl">${esc(L(tm.zh, tm.en))}</span><span class="val">${t.n}</span><span class="bar"><i style="width:${Math.max(4, Math.round(t.n / maxTopic * 100))}%;background:${colors[i % colors.length]}"></i></span></div>`;
          }).join('') || `<div class="pg-empty" style="padding:12px 0">${esc(L('暂无话题数据', 'No topics'))}</div>`}</div>
        </div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">${esc(L('存储与保留', 'Storage & retention'))}</h2><div class="card-sub">${esc(L('内存环形缓冲', 'Memory ring buffer'))}</div></div></div>
        <div class="rail-body">
          <div class="usage-summary"><b>${buf.pct}%</b><span>${esc(L('已使用', 'used'))}</span></div>
          <div class="bar-line"><i style="width:${buf.pct}%"></i></div>
          <div class="sub-note">${buf.kb} KB / ${buf.cap} KB</div>
          <div style="height:8px"></div>
          <div class="kv"><span>${esc(L('保留策略', 'Retention'))}</span><b>${esc(pref.days + ' ' + L('天', 'days'))}</b></div>
          <div class="kv"><span>${esc(L('最早记录', 'Oldest'))}</span><b>${oldest ? ex(oldest.time || '—') : '—'}</b></div>
          <button class="link" type="button" data-act="log-retention"${canEditNow() ? '' : ' hidden'}>${esc(L('调整保留策略', 'Adjust retention'))}${ic('chevron')}</button>
        </div>
      </section>`;
  }
  function logsHtml() {
    const age = LG.at ? Math.max(0, Math.floor((Date.now() - LG.at) / 1000)) : null;
    const chips = logChips();
    return `<div class="page-head">
      <div><h1>${esc(L('日志中心', 'Log center'))}</h1><div class="meta"><span>${esc(L('主路由', 'Primary'))}</span><span class="sep"></span><span class="hide-sm">${esc(L('来自 RouterOS /log', 'From RouterOS /log'))}</span><span class="sep"></span><span class="hide-sm">${esc(L('实时缓冲', 'Live buffer'))}</span></div></div>
      <div class="actions">
        <span class="live"><span class="dot"></span><span data-log-age>${age == null ? esc(L('等待数据', 'Waiting')) : esc(L('更新于', 'Updated') + ' ' + age + L(' 秒前', 's ago'))}</span></span>
      </div>
    </div>
    <div class="grid align-start">
      <section class="kpis" id="pgLogKpis">${logKpis()}</section>
      <section class="card span8">
        <div class="card-head"><div><h2 class="card-title">${esc(L('事件流', 'Event stream'))}</h2><div class="card-sub">${esc(L('实时写入 · 内存缓冲 · RouterOS 日志', 'Live · RouterOS buffer'))}</div></div>
          <button class="btn icon-only" type="button" data-act="log-menu" title="${esc(L('表格选项', 'Table options'))}" aria-label="${esc(L('表格选项', 'Table options'))}">${ic('more')}</button></div>
        <div class="toolbar" style="padding-top:14px">
          <label class="field">${ic('search')}<input id="pgLogSearch" value="${esc(LG.q)}" placeholder="${esc(L('搜索级别、话题或内容…', 'Search level, topic or message…'))}" aria-label="${esc(L('搜索日志', 'Search logs'))}"></label>
        </div>
        <div class="toolbar log-level-bar">
          <span class="toolbar-note">${esc(L('级别', 'Level'))}</span>
          <div class="chips">${logLevelChips()}</div>
        </div>
        <div class="toolbar log-topic-bar">
          <span class="toolbar-note">${esc(L('话题', 'Topic'))}</span>
          <div class="chips">
            <button class="chip${LG.topic === 'all' ? ' on' : ''}" type="button" data-act="log-topic" data-topic="all">${esc(L('全部', 'All'))} <b>${(LG.rows || []).length}</b></button>
            ${chips.map((t) => {
              const tm = TOPIC_META[t.topic] || { zh: t.topic, en: t.topic };
              return `<button class="chip${LG.topic === t.topic ? ' on' : ''}" type="button" data-act="log-topic" data-topic="${ex(t.topic)}">${esc(L(tm.zh, tm.en))} <b>${t.n}</b></button>`;
            }).join('')}
          </div>
        </div>
        <div id="pgLogTable">${logRowsHtml()}</div>
        <div class="table-foot" id="pgLogFoot">${logFootHtml()}</div>
      </section>
      <div class="span4 rail" id="pgLogRail">${logRail()}</div>
    </div>`;
  }
  async function loadLogs(quiet) {
    if (LG.loading) return;
    LG.loading = true;
    try {
      const r = await loadLogsData();
      const rows = (r && r.rows) || [];
      rows.sort((a, b) => (logTs(b) || 0) - (logTs(a) || 0));
      const sig = rows.length + ':' + (rows[0] ? (rows[0]['id'] || rows[0].message || '') : '') + ':' + (rows[rows.length - 1] ? (rows[rows.length - 1]['id'] || rows[rows.length - 1].message || '') : '');
      LG.rows = rows;
      LG.demo = !!(r && r.demo);
      LG.err = '';
      LG.at = Date.now();
      if (sig !== LG.sig) {
        LG.sig = sig;
        const typing = document.activeElement && document.activeElement.id === 'pgLogSearch';
        if (typing) paintLogTableOnly(); else paintLogs();
      } else paintLogAge();
    } catch (e) {
      LG.err = e.message || String(e);
      if (!LG.rows.length) paintLogs();
    } finally {
      LG.loading = false;
      if (state.section === 'logsCenter') paintLogAge();
    }
  }
  function paintLogAge() {
    const el = document.querySelector('[data-log-age]');
    if (!el || state.section !== 'logsCenter') return;
    if (!LG.at) { el.textContent = L('等待数据', 'Waiting'); return; }
    const age = Math.max(0, Math.floor((Date.now() - LG.at) / 1000));
    el.textContent = LG.err ? L('读取失败', 'Load failed') : L('更新于', 'Updated') + ' ' + age + L(' 秒前', 's ago');
  }
  function paintLogs() {
    if (state.section !== 'logsCenter') return;
    const c = $('content'); if (!c) return;
    const scrollTop = window.scrollY;
    PageRuntime.patch(c, logsHtml());
    window.scrollTo(0, scrollTop);
  }
  function paintLogTableOnly() {
    if (state.section !== 'logsCenter') return;
    const t = $('pgLogTable'); if (t) PageRuntime.patch(t, logRowsHtml());
    const k = $('pgLogKpis'); if (k) PageRuntime.patch(k, logKpis());
    const rail = $('pgLogRail'); if (rail) PageRuntime.patch(rail, logRail());
    const foot = $('pgLogFoot');
    if (foot) PageRuntime.patch(foot, logFootHtml());
  }
  function exportLogs() {
    const rows = logFiltered().map((r) => [r.time || '', logLevel(r), r.topics || '', r.message || '']);
    if (!rows.length) { toast(L('没有可导出的日志', 'No logs to export'), 'err'); return; }
    downloadCsv('ros-logs-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv',
      [L('时间', 'Time'), L('级别', 'Level'), L('话题', 'Topics'), L('消息', 'Message')], rows);
    toast(L('已导出', 'Exported'), 'ok');
  }
  function openLogRetention() {
    const pref = logRetention();
    const days = ['1', '7', '14', '30', '90'];
    const fields = [
      { key: 'days', label: L('保留天数', 'Retention days'), type: 'select', value: pref.days,
        options: days.map((d) => ({ value: d, label: d + ' ' + L('天', 'days') })) },
      { key: 'archive', label: L('归档旧日志', 'Archive old logs'), type: 'switch', value: !!pref.archive,
        hint: L('归档动作仅在本页生成本地预览', 'Archive produces a local preview on this page') },
      { key: 'size', label: L('缓冲区上限（KB）', 'Buffer limit (KB)'), type: 'number', value: pref.size, required: true },
      { key: 'rotate', label: L('轮转方式', 'Rotation'), type: 'select', value: pref.rotate,
        options: [L('按天', 'Daily'), L('按文件大小', 'By size'), L('手动', 'Manual')] }
    ];
    if (!window.UI || !UI.openForm) return;
    UI.openForm({
      title: L('日志保留策略', 'Log retention policy'),
      sub: L('日志中心 · 本地浏览器设置', 'Log center · browser settings'),
      note: L('保留策略只影响本页面的展示与估算，不会写入 RouterOS。', 'This policy only affects this page and is not written to RouterOS.'),
      fields, submitLabel: L('应用策略', 'Apply policy'),
      onSubmit(values) {
        const size = Number(values.size);
        if (!Number.isFinite(size) || size < 1 || size > 10240) {
          toast(L('缓冲区上限需为 1–10240 KB', 'Buffer limit must be 1–10240 KB'), 'err');
          return;
        }
        const next = { days: values.days, archive: !!values.archive, size: String(Math.round(size)), rotate: values.rotate };
        try { localStorage.setItem(RETENTION_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
        UI.closeModal();
        paintLogs();
        toast(L('日志保留策略已更新', 'Log retention policy updated'), 'ok');
      }
    });
  }
  async function clearLogs() {
    const ok = await ask(L('清空日志', 'Clear logs'), esc(L('将清空路由器上的日志缓冲，操作不可恢复。', 'Clears the router log buffer. This cannot be undone.')), true, L('清空', 'Clear'));
    if (!ok) return;
    try {
      await api('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'log-clear' }) });
      toast(L('日志已清空', 'Logs cleared'), 'ok');
      LG.limit = LOG_PAGE;
      await loadLogs(true);
      paintLogs();
    } catch (e) { toast(e.message, 'err'); }
  }
  function openLogMenu(anchor) {
    const items = [
      { label: L('导出当前表格', 'Export current table'), sub: L('CSV · 当前筛选结果', 'CSV · current filter'), icon: 'i-download', action: exportLogs },
    ];
    items.push({ sep: true }, { label: L('回到顶部', 'Back to top'), icon: 'i-up', action: () => { try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); } } });
    if (canEditNow()) items.push({ sep: true }, { label: L('清空日志', 'Clear logs'), icon: 'i-alert', danger: true, action: clearLogs });
    UI.openMenu(anchor, items);
  }
  function logRowMenu(idx, anchor) {
    const r = (LG.view || [])[idx] || logFiltered()[idx];
    if (!r) return;
    const topic = logTopic(r);
    UI.openMenu(anchor, [
      { label: L('复制消息', 'Copy message'), icon: 'i-download', action: () => copyText(r.message || '') },
      { label: L('按此话题筛选', 'Filter by topic'), icon: 'i-filter', action: () => { LG.topic = topic; LG.limit = LOG_PAGE; paintLogs(); } }
    ]);
  }

  /* ---------- 事件 ---------- */
  function onClick(e) {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    if (!act) return;
    if (!CUSTOM.has(state.section)) return;
    /* 点击表格行：有编辑能力则直开编辑表单，否则弹出该行的更多菜单。
       行内按钮自带 data-act，closest 会优先命中按钮，故不会误触发。 */
    if (act === 'row-open') {
      const row = el.dataset.row, id = el.dataset.id || '';
      if (row === 'dev') { if (can('device:manage')) openDeviceForm(id); else openDeviceMenu(id, el); }
      else if (row === 'usr-user') openUserForm(id);
      else if (row === 'usr-group') {
        const g = (US.groups || []).find((x) => x.name === id);
        if (g && groupEditable(g)) openGroupForm(g); else userMenu('groups', id, el);
      }
      else if (row === 'usr-active') userMenu('active', id, el);
      else if (row === 'webui-user') {
        const u = (WEBUI.users || []).find((x) => x.user === id);
        if (u && u.source !== 'env' && can('users:manage')) openWebuiUserEdit(u); else webuiUserMenu(id, el);
      }
      else if (row === 'webui-group') {
        const g = wgBy(id);
        if (g) openWebuiGroupEdit(g);
      }
      else if (row === 'notify') openNotifyForm(id);
      else if (row === 'audit') { const e = auditFiltered()[num(el.dataset.idx, 0)]; if (e) openAuditEvent(e); }
      return;
    }
    if (act === 'dp-policy') {
      openDataPolicyForm();
      return;
    }
    if (act === 'dp-cleanup-setup') {
      cleanupOwnRouterSetup();
      return;
    }
    if (act.startsWith('notify-')) {
      if (act === 'notify-add') openNotifyForm(null);
      else if (act === 'notify-toggle') toggleNotifyChannel(el.dataset.id);
      else if (act === 'notify-more') openNotifyMenu(el.dataset.id, el);
      else if (act === 'notify-del') notifyDel(el.dataset.id);
      else if (act === 'notify-tab') { WEBUI.notifyTab = el.dataset.tab; paintNotifyCardOnly(); }
      else if (act === 'notify-push-sub') { WEBUI.notifySub = el.dataset.sub; paintNotifyCardOnly(); }
      return;
    }
    if (act === 'bell-group-open') { openBellGroupModal(el.dataset.group); return; }
    if (act === 'rule-group-open') { openRuleGroupModal(el.dataset.group); return; }
    if (act === 'dp-dev-more') {
      const id = el.dataset.id || '';
      const s = (Array.isArray(DP.data && DP.data.stats) ? DP.data.stats : []).find((x) => x.id === id);
      const name = (s && s.name) || id;
      UI.openMenu(el, [
        { label: L('删除采集数据', 'Delete samples'), icon: 'i-trash', danger: true, action: () => clearDeviceSamples(id, name) },
      ]);
      return;
    }
    if (act.startsWith('dev-')) {
      if (act === 'dev-tab') {
        DV.tab = el.dataset.tab || 'devices';
        const tb = $('pgDevToolbar'); if (tb) PageRuntime.patch(tb, devToolbarHtml(DV.tab));
        paintDevices();
        /* 切到备份页实时拉取全部设备文件列表，确保与 winbox 删除操作同步 */
        if (DV.tab === 'backup') refreshBackupFiles(true);
      }
      else if (act === 'dev-bk-chip') {
        DV.bkFilter = el.dataset.device || 'all';
        const tb = $('pgDevToolbar'); if (tb) PageRuntime.patch(tb, devToolbarHtml('backup'));
        paintDevices();
      }
      else if (act === 'dev-chip') {
        DV.filter = el.dataset.filter || 'all';
        paintDevCounts();
        paintDevTableOnly();
        const note = document.querySelector('.content.pg-devices .toolbar-note');
        if (note) note.textContent = DV.err || DV.note || L('数据来自 ros-center', 'From ros-center');
      }
      else if (act === 'dev-more') openDeviceMenu(el.dataset.id, el);
      else if (act === 'dev-bk-download') downloadBackup(el.dataset.name, el.dataset.device);
      else if (act === 'dev-bk-more') {
        const bdev = (state.devices || []).find((d) => d.id === el.dataset.device) || bkDevice();
        const items = [{ label: L('下载此备份', 'Download backup'), icon: 'i-download', action: () => downloadBackup(el.dataset.name, el.dataset.device) }];
        if (el.dataset.kind === 'config' && canWrite()) items.push({ label: L('配置导入 · rsc', 'Import config · rsc'), icon: 'i-upload', action: () => importRouterFile(el.dataset.name, bdev) });
        if (can('device:backup')) items.push({ sep: true }, { label: L('删除此备份', 'Delete backup'), icon: 'i-trash', danger: true, action: () => deleteBackup(el.dataset.name, el.dataset.device) });
        UI.openMenu(el, items);
      }
      else if (act === 'dev-load-backups') loadDevicesData(true);
      else if (act === 'dev-add') openDeviceForm(null);
      else if (act === 'dev-check') checkUpdates();
      else if (act === 'dev-fw-install') devFwInstall(el.dataset.id);
      else if (act === 'dev-open-updates') navigate('updates');
      return;
    }
    if (act.startsWith('usr-')) {
      if (act === 'usr-tab') {
        US.tab = el.dataset.tab || 'users';
        const tb = $('pgUsrToolbar'); if (tb) PageRuntime.patch(tb, usToolbarHtml(US.tab));
        paintUsersPanel();
      }
      else if (act === 'usr-chip') {
        US.filter = el.dataset.filter || '';
        const input = $('pgUsrSearch'); if (input) US.q = input.value;
        paintUsers();
      }
      else if (act === 'usr-more') userMenu(el.dataset.kind, el.dataset.id, el);
      else if (act === 'usr-add') openUserForm(null);
      else if (act === 'usr-group-add') openGroupForm(null);
      else if (act === 'usr-menu') openUsersCardMenu(el);
      return;
    }
    if (act.startsWith('webui-')) {
      if (act === 'webui-user-more') webuiUserMenu(el.dataset.id, el);
      else if (act === 'webui-group-more') webuiGroupMenu(el.dataset.id, el);
      else if (act === 'webui-tab') { WEBUI.tab = el.dataset.tab === 'groups' ? 'groups' : 'users'; paintWebuiPanel(); }
      else if (act === 'webui-chip') { WEBUI.chip = el.dataset.filter || ''; const s = $('pgWebuiSearch'); if (s) WEBUI.q = s.value; paintWebuiPanel(); }
      else if (act === 'webui-user-add') openWebuiUserAdd();
      else if (act === 'webui-group-add') openWebuiGroupEdit(null);
      else if (act === 'webui-port') openWebuiPort();
      else if (act === 'webui-security-detail') openWebuiSecurityDetail();
      else if (act === 'webui-disable') disableAuth();
      else if (act === 'webui-2fa') openTwoFactorModal();
      else if (act === 'webui-backup') doWebuiBackup();
      else if (act === 'webui-import') doWebuiRestore();
      else if (act === 'webui-audit') openAuditPanel();
      else if (act === 'webui-audit-page') { WEBUI.auditPage = num(el.dataset.page, 1); paintAuditCardOnly(); }
      else if (act === 'webui-audit-level') { WEBUI.auditLevel = el.dataset.level || 'all'; WEBUI.auditPage = 1; paintAuditCardOnly(); }
      else if (act === 'webui-audit-event') { WEBUI.auditEvent = el.dataset.event || 'all'; WEBUI.auditPage = 1; paintAuditCardOnly(); }
      else if (act === 'webui-tokens') openTokenPanel();
      return;
    }
    if (act.startsWith('log-')) {
      if (act === 'log-menu') openLogMenu(el);
      else if (act === 'log-topic') { LG.topic = el.dataset.topic || 'all'; LG.limit = LOG_PAGE; paintLogs(); }
      else if (act === 'log-level') { LG.level = el.dataset.level || 'all'; LG.limit = LOG_PAGE; paintLogs(); }
      else if (act === 'log-earlier') { LG.limit += LOG_PAGE; paintLogTableOnly(); }
      else if (act === 'log-more') { e.stopPropagation(); logRowMenu(Number(el.dataset.idx), el); }
      else if (act === 'log-retention') openLogRetention();
      return;
    }
  }
  function onInput(e) {
    const t = e.target;
    if (t.id === 'pgDevSearch') { DV.q = t.value; paintDevTableOnly(); return; }
    if (t.id === 'pgUsrSearch') { US.q = t.value; paintUsersPanel(); return; }
    if (t.id === 'pgWebuiSearch') { WEBUI.q = t.value; paintWebuiTableOnly(); return; }
    if (t.id === 'pgAuditSearch') { WEBUI.auditQ = t.value; WEBUI.auditPage = 1; paintAuditCardOnly(); return; }
    if (t.id === 'pgLogSearch') { LG.q = t.value; LG.limit = LOG_PAGE; paintLogTableOnly(); }
  }

  /* ---------- 页面装配 ---------- */
  function customClass(section) {
    if (section === 'usersCenter') return 'users';
    if (section === 'logsCenter') return 'logs';
    if (section === 'webuiSettings') return 'webui';
    return 'devices';
  }
  function renderCustomPage() {
    const c = $('content'); if (!c) return;
    c.className = 'content dash pg-' + customClass(state.section);
    if (state.section === 'devices') {
      PageRuntime.patch(c, devicesHtml());
      if (!DV.rows || Date.now() - DV.loadedAt > 15000) loadDevicesData();
      else paintDevices();
      return;
    }
    if (state.section === 'usersCenter') {
      PageRuntime.patch(c, usersHtml());
      if (!US.users || Date.now() - US.loadedAt > 15000) loadUsersData();
      else paintUsers();
      return;
    }
    if (state.section === 'webuiSettings') {
      paintWebuiSettings();
      loadWebuiData();
      loadDataPolicy();
      return;
    }
    PageRuntime.patch(c, logsHtml());
    if (!LG.rows.length || Date.now() - LG.at > 15000) loadLogs();
    return;
  }

  function install() {
    if (window.__pagesV3Installed) return;
    window.__pagesV3Installed = true;
    const content = $('content');
    if (content) {
      content.addEventListener('click', onClick);
      content.addEventListener('input', onInput);
    }
    if (typeof window.renderPage === 'function') {
      const orig = window.renderPage;
      window.renderPage = function () {
        const r = orig.apply(this, arguments);
        if (CUSTOM.has(state.section)) renderCustomPage();
        return r;
      };
    }
    LG.live = true;
    /* 共享源事件：通知铃/路由页拉到日志后，日志中心页同步刷新（命中缓存，不再发请求） */
    window.addEventListener('logs-data', () => {
      if (state.section === 'logsCenter' && LG.rows.length) loadLogs();
    });
    if (CUSTOM.has(state.section) && $('content') && !$('content').classList.contains('pg-' + customClass(state.section))) {
      renderCustomPage();
    }
    window.PageRuntime.register({
      id: 'pagesV3Global',
      live: { interval: 1000, run: () => paintLogAge() },
      poll: { interval: 2000, run: () => tick() }
    });
  }
  function tick() {
    /* 设备状态独立轻量刷新：新增设备后「连接中」会在后台轮询器连上后几秒内自动变为在线 */
    if (state.section === 'devices' && !DV.loading && Date.now() - DV.statusAt > 2500) refreshDeviceStatus();
    if (state.section === 'devices' && !DV.loading && DV.rows && Date.now() - DV.loadedAt > 15000) loadDevicesData(true);
    if (state.section === 'devices' && DV.tab === 'backup' && !DV.loading && Date.now() - DV.filesAt > 3000) refreshBackupFiles(true);
    if (state.section === 'usersCenter' && !US.loading && US.users && Date.now() - US.loadedAt > 15000) loadUsersData(true);
    if (state.section === 'logsCenter' && LG.live && !LG.loading && Date.now() - LG.at > 4500) loadLogs(true);
  }

  if (document.readyState === 'loading') {
    install();
    document.addEventListener('DOMContentLoaded', function () {
      if (CUSTOM.has(state.section) && !$('content').classList.contains('pg-devices') && !$('content').classList.contains('pg-users') && !$('content').classList.contains('pg-logs') && !$('content').classList.contains('pg-webui')) renderCustomPage();
    });
  } else {
    install();
  }
})();