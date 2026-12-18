'use strict';
/* ============================================================
   系统管理 v3 · DHCP & DNS 租约/解析卡片风格
   - 覆盖 section：identity / clock / ntp / cloud / schedulers /
     scripts / services / systemPackage
   - 数据全部来自 /api/config?section=<id>，写入 /api/config（POST）
   - 结构：page-head + 4 KPI + span8 主卡片（tab/toolbar/dt/table-foot）
           + span4 rail（时钟 / NTP / 云服务 / 软件包）
   ============================================================ */
(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ex = esc;
  const ic = (id) => `<svg class="i" aria-hidden="true"><use href="#i-${id}"/></svg>`;
  const boolOn = (v) => v === true || v === 'true' || v === 'yes' || v === 1 || v === '1';
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d == null ? 0 : d); };

  const SECTIONS = ['identity', 'clock', 'ntp', 'cloud', 'schedulers', 'scripts', 'services', 'systemPackage'];
  const SINGLETON = new Set(['identity', 'clock', 'ntp', 'cloud']);
  const TABS = [
    ['identity', '设备标识', 'Identity'],
    ['clock', '系统时钟', 'Clock'],
    ['ntp', 'NTP 客户端', 'NTP client'],
    ['cloud', '云服务 / DDNS', 'Cloud / DDNS'],
    ['schedulers', '计划任务', 'Schedules'],
    ['scripts', '脚本', 'Scripts'],
    ['services', '系统服务', 'Services'],
    ['systemPackage', '软件包', 'Packages'],
  ];
  const FALLBACK = {
    identity: ['设备标识', 'Identity'], clock: ['系统时钟', 'Clock'],
    ntp: ['NTP 客户端', 'NTP client'], cloud: ['云服务 / DDNS', 'Cloud / DDNS'],
    schedulers: ['计划任务', 'Schedules'], scripts: ['脚本', 'Scripts'],
    services: ['系统服务', 'Services'], systemPackage: ['软件包', 'Packages'],
  };
  const PAGE_SIZE = 12;

  const R = { section: 'identity', q: '', chip: 'all', page: 1, data: {}, err: {}, loadedAt: 0, loading: false, interfaces: [] };

  /* ---------- 基础工具 ---------- */
  function sectionDef(sec) { return ((state.schema && state.schema.sections) || []).find((s) => s.id === sec) || null; }
  function fieldsOf(sec) { const d = sectionDef(sec); return (d && Array.isArray(d.fields)) ? d.fields : []; }
  function secTitle(sec) {
    const d = sectionDef(sec), f = FALLBACK[sec] || [sec, sec];
    return d && d.title ? L(d.title.zh, d.title.en) : L(f[0], f[1]);
  }
  function secPath(sec) { const d = sectionDef(sec); return d && d.path || ''; }
  function canWrite(sec) { const d = sectionDef(sec); return !!d && d.writable !== false && !d.readonly; }
  function canToggle(sec) { return canWrite(sec) && fieldsOf(sec).some((f) => f.key === 'disabled'); }
  function rows(sec) { return R.data[sec] || []; }
  function findRow(sec, id) { return rows(sec).find((r) => String(r['.id']) === String(id)) || null; }
  function isOn(r) { return !boolOn(r && r.disabled); }
  function tabLabel(sec) { const t = TABS.find((x) => x[0] === sec); return t ? L(t[1], t[2]) : secTitle(sec); }
  function relTime(ts) {
    if (!ts) return '—';
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 2) return L('刚刚', 'just now');
    if (s < 60) return s + L(' 秒前', 's ago');
    return Math.round(s / 60) + L(' 分钟前', 'min ago');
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
  /* NTP 服务器地址：NTP 小标 + 地址胶囊 + 状态灯（主服务器按同步状态，备用按是否配置） */
  function ntpSrvPill(addr, tone, tip) {
    const a = String(addr == null ? '' : addr).trim();
    if (!a) return '<span class="mono">—</span>';
    return `<span class="sy-ntpsrv" title="${esc(tip)}"><i>NTP</i><b>${ex(a)}</b><span class="dot ${tone}"></span></span>`;
  }
  /* 同步频率中文化：daily/weekly/hourly/… → 每天/每周/每小时…（保留原值悬停） */
  function ntpFreqPill(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return '<span class="mono">—</span>';
    const map = { hourly: '每小时', daily: '每天', weekly: '每周', monthly: '每月', yearly: '每年', once: '仅一次' };
    const low = s.toLowerCase();
    const zh = L(map[low] || s, map[low] ? low.charAt(0).toUpperCase() + low.slice(1) : s);
    return `<span class="sy-freq" title="${esc(s)}">${esc(zh)}</span>`;
  }
  /* 时区友好名：Asia/Shanghai → 中国标准时间 UTC+8（保留原值悬停） */
  function tzPill(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return '<span class="mono">—</span>';
    const map = {
      'Asia/Shanghai': [L('中国标准时间 UTC+8', 'China Standard Time UTC+8'), 'UTC+8'],
      'Asia/Hong_Kong': [L('中国香港时间 UTC+8', 'Hong Kong Time UTC+8'), 'UTC+8'],
      'Asia/Tokyo': [L('日本时间 UTC+9', 'Japan Time UTC+9'), 'UTC+9'],
      'Europe/London': [L('伦敦时间', 'London Time'), 'UTC+0'],
      'UTC': [L('协调世界时 UTC', 'Coordinated Universal Time'), 'UTC+0']
    };
    const hit = map[s];
    return hit
      ? `<span class="sy-tz" title="${esc(s)}"><b>${esc(hit[0])}</b><i>${esc(hit[1])}</i></span>`
      : `<span class="sy-tz" title="${esc(s)}"><b>${esc(s)}</b></span>`;
  }
  function miniCard(title, sub, body, badge) {
    return `<section class="card"><div class="card-head"><div><h2 class="card-title">${esc(title)}</h2><div class="card-sub">${esc(sub)}</div></div>${badge || ''}</div><div class="rail-body">${body}</div></section>`;
  }
  function deviceLabel() {
    const id = rows('identity')[0];
    return String((id && id.name) || (state.deviceName || '主路由')).replace(/\s*\(.*$/, '');
  }

  /* ---------- 真实数据读取 ---------- */
  async function loadAll(force) {
    if (R.loading) return;
    if (!force && R.loadedAt && Date.now() - R.loadedAt < 8000) { safePaint(); return; }
    R.loading = true;
    const results = await Promise.all(SECTIONS.map((s) => api('/api/config?section=' + encodeURIComponent(s)).then((d) => {
      const list = (d && d.rows) || [];
      const err = (d && d.offline && !list.length) ? L('路由器未连接，未读取到真实配置', 'Router offline - no live configuration') : '';
      return { rows: list, err, ok: true };
    }).catch((e) => ({ rows: null, err: (e && e.message) || L('加载失败', 'Load failed'), ok: false }))));
    SECTIONS.forEach((s, i) => {
      const res = results[i];
      if (res && res.rows) R.data[s] = res.rows;
      if (res && res.err) R.err[s] = res.err; else delete R.err[s];
    });
    R.loadedAt = Date.now();
    R.loading = false;
    if (SECTIONS.indexOf(state.section) >= 0) safePaint();
  }
  function safePaint() {
    const ae = document.activeElement, c = $('content');
    if (ae && c && c.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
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
      else if (f.type === 'number') type = 'number';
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
      if (adding && type === 'select' && !field.value && options && options.length) field.value = options[0];
      return field;
    });
  }
  function submitValues(sec, values) {
    const out = {};
    editableFields(sec).forEach((f) => {
      if (!(f.key in values)) return;
      const v = values[f.key];
      if (f.type === 'bool') out[f.key] = v ? 'true' : 'false';
      else if (f.type === 'bool-invert') out[f.key] = !!v;
      else if (typeof v === 'string') out[f.key] = v.trim();
      else out[f.key] = v;
    });
    return out;
  }

  /* ---------- 弹窗操作 ---------- */
  function detailRows(sec, r) {
    return fieldsOf(sec).filter((f) => f.key !== '.id').map((f) => [L(f.label && f.label.zh || f.key, f.label && f.label.en || f.key), displayValue(f, r ? r[f.key] : '')]);
  }
  function rowLabel(sec, r) {
    if (!r) return secTitle(sec);
    return String(r.comment || r.name || r['.id'] || secTitle(sec));
  }
  function openView(sec, id) {
    const r = findRow(sec, id);
    const u = window.UI; if (!u || !u.openModal) return;
    const actions = [];
    if (canWrite(sec)) {
      actions.push({ label: L('编辑', 'Edit'), cls: 'primary', onClick: () => openEdit(sec, id) });
      if (canToggle(sec) && r) actions.push({ label: isOn(r) ? L('禁用', 'Disable') : L('启用', 'Enable'), onClick: () => toggleRow(sec, id, !isOn(r)) });
      actions.push({ label: L('删除', 'Delete'), cls: 'danger', onClick: () => openDelete(sec, id) });
    }
    if (sectionDef(sec) && sectionDef(sec).runPath) actions.push({ label: L('运行', 'Run'), onClick: () => runRow(sec, id) });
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
    u.openForm({
      title: L('编辑', 'Edit') + ' · ' + rowLabel(sec, r), sub: secTitle(sec) + ' · ' + secPath(sec),
      fields: formFields(sec, r, false),
      onSubmit: async (v) => {
        try { await write(sec, 'set', id ? [id] : [], submitValues(sec, v)); say(L('已保存', 'Saved'), 'ok'); loadAll(true); }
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
  function runRow(sec, id) {
    write(sec, 'run', [id]).then(() => { say(L('脚本已运行', 'Script started'), 'ok'); loadAll(true); })
      .catch((e) => say((e && e.message) || L('运行失败', 'Run failed'), 'err'));
  }
  function rowMenu(sec, id, anchor) {
    const r = findRow(sec, id);
    if (!r) return;
    const items = [{ label: L('查看', 'View'), action: () => openView(sec, id) }];
    if (canWrite(sec)) {
      items.push({ label: L('编辑', 'Edit'), action: () => openEdit(sec, id) });
      if (canToggle(sec)) items.push({ label: isOn(r) ? L('禁用', 'Disable') : L('启用', 'Enable'), action: () => toggleRow(sec, id, !isOn(r)) });
      if (sectionDef(sec) && sectionDef(sec).runPath) items.push({ label: L('运行脚本', 'Run script'), action: () => runRow(sec, id) });
      items.push({ sep: true }, { label: L('删除', 'Delete'), danger: true, action: () => openDelete(sec, id) });
    }
    const u = window.UI;
    if (!u || !u.openMenu) return;
    u.openMenu(anchor, items, { head: `<div class="ui-menu-head"><b>${esc(rowLabel(sec, r))}</b><small>${esc(secTitle(sec))}</small></div>` });
  }

  /* ---------- 表格列与单元格 ---------- */
  const COLUMNS = {
    schedulers: [
      ['name', 'host', '名称', 'Name'], ['start-date', 'plain', '开始日期', 'Start date'],
      ['start-time', 'plain', '开始时间', 'Start time'], ['interval', 'plain', '间隔', 'Interval'],
      ['comment', 'plain', '备注', 'Comment'], ['disabled', 'enabled', '启用', 'Enabled'],
    ],
    scripts: [
      ['name', 'host', '名称', 'Name'], ['owner', 'plain', '所有者', 'Owner'],
      ['run-count', 'num', '运行次数', 'Runs'], ['last-started', 'plain', '上次运行', 'Last started'],
      ['policy', 'plain', '权限策略', 'Policy'], ['comment', 'plain', '备注', 'Comment'],
    ],
    services: [
      ['name', 'host', '服务', 'Service'], ['port', 'num', '端口', 'Port'],
      ['protocol', 'plain', '协议', 'Protocol'], ['available-from', 'plain', '允许来源', 'Available from'],
      ['disabled', 'enabled', '启用', 'Enabled'],
    ],
    systemPackage: [
      ['name', 'host', '软件包', 'Package'], ['version', 'plain', '版本', 'Version'],
      ['enabled', 'bool', '启用', 'Enabled'], ['scheduled', 'bool', '计划', 'Scheduled'],
    ],
  };
  const COL_WIDTHS = {
    schedulers: ['20%', '14%', '12%', '12%', '26%', '16%'],
    scripts: ['20%', '12%', '11%', '18%', '22%', '17%'],
    services: ['18%', '12%', '10%', '34%', '26%'],
    systemPackage: ['34%', '22%', '22%', '22%'],
  };
  function colLabel(sec, key, zh, en) {
    const f = fieldsOf(sec).find((x) => x.key === key);
    return f && f.label ? L(f.label.zh, f.label.en) : L(zh, en);
  }
  function columnsFor(sec) {
    return (COLUMNS[sec] || []).map(([k, render, zh, en]) => ({
      k, render, l: k === 'disabled' ? L('状态', 'Status') : colLabel(sec, k, zh, en),
    }));
  }
  /* 相对时间：把绝对时间翻成"22 分钟前 / 31 天前"，无法解析则原样返回 */
  function relTime(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return '—';
    const t = Date.parse(s.replace(' ', 'T'));
    if (!Number.isFinite(t)) return s;
    const diff = Date.now() - t;
    if (diff < 0) return s;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return L('刚刚', 'Just now');
    if (mins < 60) return mins + L(' 分钟前', ' min ago');
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + L(' 小时前', ' h ago');
    const days = Math.floor(hours / 24);
    return days + L(' 天前', ' days ago');
  }
  /* 计划任务：RouterOS interval（1d / 00:05:00 / 5m30s）翻中文 */
  function intervalSec(s) {
    const t = String(s || '').trim();
    if (!t) return 0;
    const clock = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (clock) return (Number(clock[1]) || 0) * 3600 + (Number(clock[2]) || 0) * 60 + (Number(clock[3]) || 0);
    let sec = 0, hit = false;
    const re = /(\d+(?:\.\d+)?)\s*(w|d|h|m|s)/gi; let m;
    while ((m = re.exec(t))) {
      hit = true;
      const n = Number(m[1]) || 0;
      const u = m[2].toLowerCase();
      sec += n * (u === 'w' ? 604800 : u === 'd' ? 86400 : u === 'h' ? 3600 : u === 'm' ? 60 : 1);
    }
    return hit ? sec : 0;
  }
  function intervalText(s) {
    const t = String(s || '').trim();
    if (!t) return '';
    const sec = intervalSec(t);
    if (!sec) return t;
    if (sec % 604800 === 0) return L('每 ', 'Every ') + (sec / 604800) + L(' 周', ' w');
    if (sec % 86400 === 0) return L('每 ', 'Every ') + (sec / 86400) + L(' 天', ' d');
    if (sec % 3600 === 0) return L('每 ', 'Every ') + (sec / 3600) + L(' 小时', ' h');
    if (sec % 60 === 0) return L('每 ', 'Every ') + (sec / 60) + L(' 分钟', ' min');
    return L('每 ', 'Every ') + Math.round(sec) + L(' 秒', ' s');
  }
  function nextRunText(start, iv) {
    const sm = String(start || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    const period = intervalSec(iv);
    if (!sm || !period) return '';
    const base = new Date();
    base.setHours(Number(sm[1]) || 0, Number(sm[2]) || 0, Number(sm[3]) || 0, 0);
    let next = base.getTime();
    if (next <= Date.now()) next += Math.floor((Date.now() - next) / (period * 1000) + 1) * period * 1000;
    const mins = Math.floor((next - Date.now()) / 60000);
    const txt = mins < 1 ? L('即将执行', 'Due soon')
      : mins < 60 ? mins + L(' 分钟后', ' min')
      : mins < 1440 ? Math.floor(mins / 60) + L(' 小时后', ' h')
      : Math.floor(mins / 1440) + L(' 天后', ' d');
    return `<span class="sy-nextrun">${esc(L('下次 ', 'Next ') + txt)}</span>`;
  }
  function hostVersion() {
    const p = rows('systemPackage').find((x) => String(x.name || '') === 'routeros') || {};
    return String(p.version || '');
  }
  function cellHtml(sec, c, r) {
    const v = r[c.k];
    const empty = v == null || v === '' ? '—' : v;
    if (c.render === 'host') {
      const sub = r.comment || r.protocol || secTitle(sec);
      let subHtml = `<small>${ex(sub)}</small>`;
      /* 脚本 / 计划任务：名称下方追加命令预览（source / on-event），等宽截断，完整命令放 title，静态不展开 */
      const cmd = sec === 'scripts' ? String(r.source || '').trim() : sec === 'schedulers' ? String(r['on-event'] || '').trim() : '';
      if (cmd) {
        const short = cmd.length > 46 ? cmd.slice(0, 46) + '…' : cmd;
        subHtml += `<small class="sy-cmd" title="${ex(cmd)}">${ex(short)}</small>`;
      }
      return `<div class="cell"><b>${ex(empty === '—' ? (r['.id'] || '—') : empty)}</b>${subHtml}</div>`;
    }
    /* 脚本所有者：owner 为空 = 系统内置脚本，否则显示创建者（admin 等）胶囊 */
    if (sec === 'scripts' && c.k === 'owner') {
      const s = String(v == null ? '' : v).trim();
      if (!s || s === '*0') return `<span class="sy-owner sys" title="${esc(L('系统内置脚本', 'Built-in system script'))}">${esc(L('系统', 'System'))}</span>`;
      const admin = s.toLowerCase() === 'admin';
      return `<span class="sy-owner${admin ? ' admin' : ''}" title="${esc(L('脚本所有者', 'Script owner'))}">${ex(s)}</span>`;
    }
    /* 脚本：最近运行翻相对时间，久未运行（>30 天）标琥珀 */
    if (sec === 'scripts' && c.k === 'last-started') {
      const s = String(v == null ? '' : v).trim();
      let stale = false;
      const t = s ? Date.parse(s.replace(' ', 'T')) : NaN;
      if (Number.isFinite(t) && Date.now() - t > 30 * 86400000) stale = true;
      return `<span class="sy-rel${stale ? ' stale' : ''}" title="${esc(s || '')}">${esc(relTime(v))}</span>`;
    }
    if (sec === 'scripts' && c.k === 'run-count') {
      const n = Number(String(v == null ? '' : v).trim());
      if (!Number.isFinite(n) || String(v == null ? '' : v).trim() === '') return `<span class="sy-runcount">—</span>`;
      const tone = n >= 100 ? 'hot' : n >= 10 ? 'mid' : 'low';
      const tag = tone === 'hot' ? L('高频', 'Frequent') : tone === 'mid' ? L('常用', 'Regular') : L('偶发', 'Rare');
      return `<span class="sy-runcount ${tone}" title="${esc(tag)}">${ex(v)}</span>`;
    }
    /* 计划任务：开始日期翻「今天 / 明天 / 昨天 / M月D日」，原日期放 title；
       RouterOS start-date 形如 2026-01-01，长期计划（纯度日期）不做相对时间 */
    if (sec === 'schedulers' && c.k === 'start-date') {
      const s = String(v == null ? '' : v).trim();
      const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!m) return `<span class="sy-sdate">${ex(s || '—')}</span>`;
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      const now = new Date(); const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const days = Math.round((d.getTime() - today.getTime()) / 86400000);
      const label = days === 0 ? L('今天', 'Today') : days === 1 ? L('明天', 'Tomorrow')
        : days === -1 ? L('昨天', 'Yesterday') : L(Number(m[2]) + ' 月 ' + Number(m[3]) + ' 日', Number(m[2]) + '/' + Number(m[3]));
      return `<span class="sy-sdate${days < 0 ? ' past' : ''}" title="${ex(s)}">${esc(label)}</span>`;
    }
    /* 计划任务：start-time/interval 翻中文，并按 start-time + interval 推算下次执行倒计时 */
    if (sec === 'schedulers' && (c.k === 'start-time' || c.k === 'interval')) {
      const start = String(r['start-time'] == null ? '' : r['start-time']).trim();
      const iv = String(r.interval == null ? '' : r.interval).trim();
      if (c.k === 'start-time') {
        const next = nextRunText(start, iv);
        return `<div class="cell"><b class="mono">${ex(start || '—')}</b>${next ? `<small>${next}</small>` : ''}</div>`;
      }
      return `<span class="sy-interval" title="${ex(iv)}">${esc(intervalText(iv) || '—')}</span>`;
    }
    /* 系统服务端口：RouterOS 支持多端口（80,443,8291），拆成等宽胶囊 */
    if (sec === 'services' && c.k === 'port') {
      const parts = String(v == null ? '' : v).split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
      if (!parts.length) return `<span class="mono">—</span>`;
      return `<span class="sy-ports">${parts.map((p) => `<span class="sy-port">${ex(p)}</span>`).join('')}</span>`;
    }
    /* 系统服务：允许来源为空 = 全网可达，红色警示；有白名单显示受限范围 */
    if (sec === 'services' && c.k === 'protocol') {
      const s = String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, '');
      if (!s) return `<span class="mono">—</span>`;
      const both = /udp/.test(s) && /tcp/.test(s);
      const label = both ? 'TCP+UDP' : s.replace(/tcp/gi, 'TCP').replace(/udp/gi, 'UDP');
      return `<span class="sy-proto ${both ? 'both' : /udp/.test(s) ? 'udp' : 'tcp'}">${esc(label)}</span>`;
    }
    if (sec === 'services' && c.k === 'available-from') {
      const src = String(v == null ? '' : v).trim();
      if (!src || /^(0\.0\.0\.0\/0|::\/0|any|all)$/i.test(src))
        return `<span class="sy-open" title="${esc(L('任意来源均可访问本服务', 'Reachable from any source'))}">${esc(L('全网开放', 'Open to all'))}</span>`;
      return `<span class="sy-scope">${ex(src)}</span>`;
    }
    /* 脚本权限策略：policy 拆胶囊，write/sensitive 标琥珀；免权限校验单列标记 */
    if (sec === 'scripts' && c.k === 'policy') {
      const parts = String(v == null ? '' : v).split(',').map((x) => x.trim()).filter(Boolean);
      const chips = parts.length
        ? parts.map((p) => {
            const low = p.toLowerCase();
            const hot = /write|sensitive|ftp|ssh|local|reboot|shutdown/.test(low);
            return `<span class="sy-policy${hot ? ' hot' : ''}">${ex(p)}</span>`;
          }).join('')
        : `<span class="sy-policy">${esc(L('无', 'none'))}</span>`;
      const noPerm = boolOn(r['dont-require-permissions']);
      const perm = `<span class="sy-perm ${noPerm ? 'free' : 'need'}" title="${esc(L('免权限校验', 'Skip permission check'))}">${esc(noPerm ? L('免权限', 'No perm') : L('需权限', 'Perm'))}</span>`;
      return `<span class="sy-policies">${chips}${perm}</span>`;
    }
    /* 系统包：版本与主机（routeros）不一致标琥珀提醒升级 */
    if (sec === 'systemPackage' && c.k === 'version') {
      const ver = String(v == null ? '' : v).trim();
      const host = hostVersion();
      const mismatch = host && ver && ver !== host;
      return `<span class="sy-pkg-ver${mismatch ? ' mismatch' : ''}" title="${mismatch ? esc(L('主机版本', 'Host version') + ': ' + host) : ''}">v${ex(ver || '—')}</span>`;
    }
    if (sec === 'systemPackage' && c.k === 'enabled') {
      const on = boolOn(v);
      return `<span class="iv-tag ${on ? 'teal' : 'gray'}">${esc(on ? L('已启用', 'Enabled') : L('已禁用', 'Disabled'))}</span>`;
    }
    /* 系统包：scheduled = 升级已排期、待重启生效，琥珀提醒；否则灰「—」 */
    if (sec === 'systemPackage' && c.k === 'scheduled') {
      return boolOn(v)
        ? `<span class="sy-sched" title="${esc(L('升级已排期，重启后生效', 'Scheduled, applies after reboot'))}">${esc(L('待重启', 'Pending reboot'))}</span>`
        : `<span class="sy-sched none">—</span>`;
    }
    if (c.render === 'num') return `<span class="num">${ex(empty)}</span>`;
    if (c.render === 'bool') return `<span class="badge ${boolOn(v) ? 'teal' : 'neutral'}">${esc(boolOn(v) ? L('是', 'Yes') : L('否', 'No'))}</span>`;
    if (c.render === 'enabled') return `<span class="status"><span class="dot ${isOn(r) ? 'is-green' : 'is-muted'}"></span>${esc(isOn(r) ? L('启用', 'Enabled') : L('禁用', 'Disabled'))}</span>`;
    return `<span class="dh-cell">${ex(empty)}</span>`;
  }

  /* ---------- 筛选 / chips / 分页 ---------- */
  function enabledState(r) {
    if (fieldsOf(R.section).some((f) => f.key === 'disabled')) return isOn(r);
    if ('enabled' in r) return boolOn(r.enabled);
    return true;
  }
  function chipsFor(sec) {
    const rs = rows(sec), out = [['all', L('全部', 'All'), rs.length]];
    if (canToggle(sec) || (sec === 'systemPackage' && fieldsOf(sec).some((f) => f.key === 'enabled'))) {
      out.push(['on', L('已启用', 'Enabled'), rs.filter(enabledState).length]);
      out.push(['off', L('已禁用', 'Disabled'), rs.filter((r) => !enabledState(r)).length]);
    }
    return out;
  }
  function filteredRows(sec) {
    let rs = rows(sec).slice();
    if (R.chip === 'on') rs = rs.filter(enabledState);
    else if (R.chip === 'off') rs = rs.filter((r) => !enabledState(r));
    const q = R.q.trim().toLowerCase();
    if (q) rs = rs.filter((r) => Object.keys(r).some((k) => String(r[k] == null ? '' : r[k]).toLowerCase().indexOf(q) >= 0));
    return rs;
  }
  function noteFor(sec) {
    if (sec === 'identity') return L('RouterOS 系统名称', 'RouterOS system name');
    if (sec === 'clock') { const c = rows('clock')[0] || {}; return (c.date || '—') + ' · ' + (c.time || '—'); }
    if (sec === 'ntp') { const n = rows('ntp')[0] || {}; return boolOn(n.enabled) ? L('已启用 · ', 'Enabled · ') + (n.server || '—') : L('未启用', 'Inactive'); }
    if (sec === 'cloud') { const c = rows('cloud')[0] || {}; return boolOn(c['ddns-enabled']) ? (c['dns-name'] || L('DDNS 已启用', 'DDNS enabled')) : L('DDNS 未启用', 'DDNS disabled'); }
    if (sec === 'services') return rows(sec).filter(isOn).length + ' / ' + rows(sec).length + L(' 个服务启用', ' enabled');
    if (sec === 'systemPackage') { const p = rows('systemPackage').find((x) => String(x.name || '') === 'routeros') || {}; return 'RouterOS ' + (p.version || '—'); }
    return L('共', 'Total') + ' ' + rows(sec).length + ' ' + L('条', 'entries');
  }

  /* ---------- 面板渲染 ---------- */
  function toolbarHtml(sec) {
    const chips = chipsFor(sec).map(([v, label, count]) => `<button class="chip ${v === R.chip ? 'on' : ''}" type="button" data-act="sys-chip" data-chip="${ex(v)}">${esc(label)} <b>${count}</b></button>`).join('');
    const add = canWrite(sec) && !SINGLETON.has(sec)
      ? `<button class="btn" type="button" data-act="sys-add">${ic('plus')}${esc(L('新增', 'Add'))}</button>` : '';
    return `<div class="toolbar">
      <label class="field">${ic('search')}<input id="sysSearch" placeholder="${esc(L('搜索名称、备注或端口…', 'Search name, comment or port…'))}" aria-label="${esc(L('搜索', 'Search'))}"></label>
      <div class="chips">${chips}</div>
      <span class="spacer"></span>
      <span class="toolbar-note">${esc(noteFor(sec))}</span>
      ${add}
    </div>`;
  }
  /* 滚动浏览分区（替代翻页）：系统服务。脚本 / 计划任务等仍沿用翻页。 */
  const SCROLL_SECS = ['services'];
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
    const body = rs.map((r) => `<tr>${cols.map((c) => `<td class="${c.render === 'num' ? 'r num' : ''}" data-label="${esc(c.l)}">${cellHtml(sec, c, r)}</td>`).join('')}
      <td><button class="row-more" type="button" data-act="sys-more" data-sec="${sec}" data-id="${ex(r['.id'] || '')}" title="${esc(L('更多', 'More'))}">${ic('more')}</button></td></tr>`).join('');
    const emptyRow = `<tr><td colspan="${cols.length + 1}" style="text-align:center;color:var(--v2-faint);padding:28px">${esc(L('暂无数据', 'No data'))}</td></tr>`;
    const pager = !scrollMode && pages > 1
      ? `<span class="dh-pager"><button class="btn icon-only dh-prev" type="button" data-act="sys-page" data-page="${R.page - 1}" ${R.page <= 1 ? 'disabled' : ''} title="${esc(L('上一页', 'Previous'))}">${ic('chevron')}</button><span class="mono">${R.page} / ${pages}</span><button class="btn icon-only" type="button" data-act="sys-page" data-page="${R.page + 1}" ${R.page >= pages ? 'disabled' : ''} title="${esc(L('下一页', 'Next'))}">${ic('chevron')}</button></span>`
      : '';
    const foot = `<div class="table-foot"><span>${esc(L('显示', 'Showing'))} ${all.length ? start + 1 : 0}–${scrollMode ? all.length : Math.min(start + PAGE_SIZE, all.length)} / ${esc(L('共', 'Total'))} ${all.length} ${esc(L('条', 'entries'))}</span>${pager}${scrollMode ? `<span class="ui-scroll-hint">${esc(L('向下滚动浏览全部', 'Scroll to browse all'))}</span>` : ''}</div>`;
    const group = `<colgroup>${(COL_WIDTHS[sec] || []).map((w) => `<col style="width:${w}">`).join('')}<col style="width:34px"></colgroup>`;
    return `<div class="table-scroll${scrollMode ? ' ui-scroll-table' : ''}"><table class="dt">${group}<thead><tr>${head}</tr></thead><tbody>${body || emptyRow}</tbody></table></div>${foot}`;
  }
  /* 单例分区：属性 / 当前值 两列表格（与 DNS 服务卡片一致的信息密度） */
  function singletonHtml(sec) {
    const r = rows(sec)[0] || {};
    const fs = fieldsOf(sec).filter((f) => f.key !== '.id');
    const body = fs.map((f) => `<tr>
      <td data-label="${esc(L('属性', 'Setting'))}"><span class="dh-cell">${esc(L(f.label && f.label.zh || f.key, f.label && f.label.en || f.key))}</span></td>
      <td data-label="${esc(L('当前值', 'Value'))}"><span class="mono dh-mono">${esc(displayValue(f, r[f.key]))}</span></td></tr>`).join('');
    const foot = `<div class="table-foot"><span>${esc(L('单例配置 · ', 'Singleton · ') + relTime(R.loadedAt))}</span>${canWrite(sec)
      ? `<a class="link" href="javascript:void(0)" data-act="sys-edit" data-sec="${sec}" data-id="${ex(r['.id'] || '')}">${esc(L('编辑', 'Edit'))}${ic('chevron')}</a>` : ''}</div>`;
    return `<div class="table-scroll"><table class="dt"><colgroup><col style="width:32%"><col></colgroup>
      <thead><tr><th>${esc(L('属性', 'Setting'))}</th><th>${esc(L('当前值', 'Value'))}</th></tr></thead>
      <tbody>${body || `<tr><td colspan="2" style="text-align:center;color:var(--v2-faint);padding:28px">${esc(L('暂无数据', 'No data'))}</td></tr>`}</tbody></table></div>${foot}`;
  }
  function panelBody(sec) {
    const notice = R.err[sec]
      ? `<div class="notice dh-notice">${ex(R.err[sec])} <button class="btn" type="button" data-act="sys-refresh">${esc(L('重试', 'Retry'))}</button></div>` : '';
    if (R.err[sec] && !rows(sec).length) return notice;
    if (!R.loadedAt && !rows(sec).length) {
      return notice + `<div class="table-scroll"><table class="dt"><tbody>${Array.from({ length: 4 }, () => `<tr>${Array.from({ length: 4 }, () => '<td><span class="skeleton" style="display:block;height:12px"></span></td>').join('')}</tr>`).join('')}</tbody></table></div>`;
    }
    if (SINGLETON.has(sec)) return notice + singletonHtml(sec);
    return notice + toolbarHtml(sec) + tableHtml(sec);
  }

  /* ---------- KPI ---------- */
  function kpiCard(iconName, color, title, value, statusHtml, footLeft, footRight, cardCls) {
    return `<article class="card kpi${cardCls ? ' ' + cardCls : ''}"><div class="kpi-top"><span class="kpi-ico ${color}">${ic(iconName)}</span>${esc(title)}</div>
      <div class="kpi-main"><div class="kpi-num">${value}</div>${statusHtml ? `<span class="status">${statusHtml}</span>` : ''}</div>
      <div class="kpi-foot"><span>${footLeft}</span><span>${footRight}</span></div></article>`;
  }
  function kpisHtml() {
    const idr = rows('identity')[0] || {};
    const c = rows('clock')[0] || {};
    const n = rows('ntp')[0] || {};
    const svc = rows('services');
    const onSvc = svc.filter(isOn).length;
    const tasks = rows('schedulers');
    const scripts = rows('scripts');
    return [
      kpiCard('router', 'blue', L('设备标识', 'Identity'), `<span class="sys-kpi-txt">${esc(String(idr.name || '—'))}</span>`,
        statusDot(!!idr.name, L('已命名', 'Named')),
        L('时区', 'Time zone') + ' ' + esc(String(c['time-zone-name'] || '—')),
        L('主路由', 'Main router')),
      kpiCard('clock', 'teal', L('系统时间', 'System time'), `<span class="sy-clock">${esc(String(c.time || '—'))}</span>`,
        statusDot(boolOn(n.enabled), L('NTP 已启用', 'NTP on'), L('未启用', 'Inactive')),
        esc(String(c.date || '—')), esc(String(c['time-zone-name'] || '—')), 'sy-clock-card'),
      kpiCard('clockSync', 'violet', L('NTP 客户端', 'NTP client'), `<span class="sys-kpi-txt">${esc(String(n.server || '—'))}</span>`,
        statusDot(boolOn(n.enabled), L('同步中', 'Syncing'), L('未启用', 'Inactive')),
        esc(L('备用', 'Backup') + ' ' + String(n.server2 || '—')), esc(L('频率', 'Frequency') + ' ' + String(n.frequency || '—'))),
      kpiCard('layers', 'green', L('系统服务', 'Services'), String(svc.length),
        statusDot(onSvc > 0, L('运行中', 'Running')),
        onSvc + ' ' + L('启用', 'enabled') + ' · ' + (svc.length - onSvc) + ' ' + L('禁用', 'disabled'),
        tasks.length + ' ' + L('任务', 'tasks') + ' · ' + scripts.length + ' ' + L('脚本', 'scripts')),
    ].join('');
  }

  /* ---------- rail 卡片 ---------- */
  function railHtml() {
    const c = rows('clock')[0] || {};
    const n = rows('ntp')[0] || {};
    const cloud = rows('cloud')[0] || {};
    const pkg = rows('systemPackage');
    const ros = pkg.find((x) => String(x.name || '') === 'routeros') || {};
    const ddnsOn = boolOn(cloud['ddns-enabled']);
    const ntpOn = boolOn(n.enabled);
    const clockBody = `${kvRow(L('日期', 'Date'), c.date || '—')}
      ${kvRow(L('时间', 'Time'), c.time || '—', 'mono')}
      <div class="kv"><span>${esc(L('时区', 'Time zone'))}</span><b>${tzPill(c['time-zone-name'])}</b></div>`;
    const ntpSynced = boolOn(n['synced']) || (!n.server && ntpOn);
    const ntpState = ntpOn
      ? `<span class="sy-sync ${ntpSynced ? 'ok' : 'wait'}"><span class="dot"></span>${esc(ntpSynced ? L('已同步', 'Synced') : L('同步中', 'Syncing'))}</span>`
      : `<span class="sy-sync off"><span class="dot"></span>${esc(L('未启用', 'Inactive'))}</span>`;
    const srvTone = !ntpOn ? 'is-muted' : (ntpSynced ? 'is-green' : 'is-amber');
    const srv2Tone = !n.server2 ? 'is-muted' : 'is-green';
    const ntpBody = `<div class="kv"><span>${esc(L('主服务器', 'Primary'))}</span><b>${ntpSrvPill(n.server, srvTone, L('主 NTP 服务器', 'Primary NTP server'))}</b></div>
      <div class="kv"><span>${esc(L('备用服务器', 'Secondary'))}</span><b>${ntpSrvPill(n.server2, srv2Tone, L('备用 NTP 服务器', 'Secondary NTP server'))}</b></div>
      <div class="kv"><span>${esc(L('同步频率', 'Frequency'))}</span><b>${ntpFreqPill(n.frequency)}</b></div>
      ${kvRow(L('同步状态', 'Status'), ntpState)}`;
    const ddnsAge = cloud['update-time'] ? relTime(cloud['update-time']) : '—';
    const ddnsState = `<span class="sy-ddns ${ddnsOn ? 'on' : 'off'}"><span class="dot"></span>${esc(ddnsOn ? L('已启用', 'Enabled') : L('未启用', 'Inactive'))}</span>`;
    const pubAddr = String(cloud['public-address'] || '').trim();
    const pubHtml = pubAddr
      ? `<span class="sy-pubip" title="${esc(pubAddr)}"><span class="sy-pubip-tag">${esc(L('公网', 'Public'))}</span><span class="mono">${ex(pubAddr)}</span><button class="sy-pubip-copy" type="button" data-act="sys-copy" data-copy="${ex(pubAddr)}" title="${esc(L('复制地址', 'Copy address'))}"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg></button></span>`
      : '—';
    const cloudBody = `${kvRow(L('DDNS 域名', 'DDNS name'), cloud['dns-name'] || '—', 'mono')}
      <div class="kv"><span>${esc(L('公网地址', 'Public address'))}</span><b>${pubHtml}</b></div>
      ${kvRow(L('上次更新', 'Last update'), `<span class="sy-ddns-age">${esc(ddnsAge)}</span>`)}
      ${kvRow(L('DDNS 状态', 'DDNS status'), ddnsState)}`;
    const pkgRows = pkg.slice(0, 4).map((p) => `<div class="kv"><span class="mono">${ex(p.name || '—')}</span><b class="mono">${ex(p.version || '—')}</b></div>`).join('');
    const pkgBody = pkgRows;
    return [
      miniCard(L('时钟与时区', 'Clock & time zone'), L('RouterOS 本地时间', 'RouterOS local time'), clockBody),
      miniCard(L('NTP 同步', 'NTP sync'), L('客户端时间源', 'Client time source'), ntpBody,
        `<span class="badge ${ntpOn ? 'teal' : 'neutral'}">${esc(ntpOn ? L('已启用', 'Enabled') : L('未启用', 'Inactive'))}</span>`),
      miniCard(L('云服务 / DDNS', 'Cloud / DDNS'), L('MikroTik DDNS', 'MikroTik DDNS'), cloudBody,
        `<span class="badge ${ddnsOn ? 'teal' : 'neutral'}">${esc(ddnsOn ? L('已启用', 'Enabled') : L('未启用', 'Inactive'))}</span>`),
      miniCard(L('软件包', 'Packages'), 'RouterOS ' + String(ros.version || '—'), pkgBody),
    ].join('');
  }

  /* ---------- 页面骨架 ---------- */
  function tabsHtml() {
    return `<div class="panel-tabs" data-tabs>${SECTIONS.map((s) => {
      const count = SINGLETON.has(s) ? (rows(s).length ? 1 : 0) : rows(s).length;
      return `<button class="panel-tab ${s === R.section ? 'on' : ''}" type="button" data-act="sys-tab" data-tab="${s}">${esc(tabLabel(s))}<span class="pt-count">${count}</span></button>`;
    }).join('')}</div>`;
  }
  function pageHead() {
    const meta = [
      deviceLabel(), 'RouterOS',
      rows('services').length + ' ' + L('个服务', 'services'),
      rows('schedulers').length + ' ' + L('个任务', 'tasks'),
      rows('scripts').length + ' ' + L('个脚本', 'scripts'),
    ];
    return `<div class="page-head"><div><h1>${esc(L('系统管理', 'System'))}</h1>
      <div class="meta">${meta.map((m, i) => (i ? '<span class="sep"></span>' : '') + `<span${i >= 2 ? ' class="hide-sm"' : ''}>${esc(m)}</span>`).join('')}</div></div>
      <div class="actions"><span class="live"><span class="dot"></span>${esc(relTime(R.loadedAt))}</span></div></div>`;
  }
  function html() {
    return `${pageHead()}
      <div class="grid align-start">
        <div class="kpis">${kpisHtml()}</div>
        <section class="card span8"><div class="card-head"><div><h2 class="card-title">${esc(L('设备与系统服务', 'Device & system services'))}</h2>
          <div class="card-sub">${esc(secTitle(R.section) + ' · ' + (secPath(R.section) || '—'))}</div></div>
          <button class="btn icon-only" type="button" data-act="sys-menu" title="${esc(L('更多', 'More'))}" aria-label="${esc(L('更多', 'More'))}">${ic('more')}</button></div>
          ${tabsHtml()}
          <div class="tab-panel on" data-panel="${R.section}">${panelBody(R.section)}</div>
        </section>
        <div class="span4 rail">${railHtml()}</div>
      </div>`;
  }

  /* ---------- 重绘与事件 ---------- */
  function bindSearch() {
    const s = $('sysSearch');
    if (!s) return;
    s.value = R.q;
    s.oninput = () => {
      R.q = s.value;
      R.page = 1;
      repaintPanel();
      const n = $('sysSearch');
      if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); }
    };
  }
  function repaintPanel() {
    const host = document.querySelector('.ui-v2 .content.pg-sys .tab-panel');
    if (!host) return;
    host.innerHTML = panelBody(R.section);
    bindSearch();
  }
  function scrollActiveTab() {
    const bar = document.querySelector('.ui-v2 .content.pg-sys .panel-tabs');
    const on = bar && bar.querySelector('.panel-tab.on');
    if (!bar || !on || bar.scrollWidth <= bar.clientWidth || R.scrolledTab === R.section) return;
    R.scrolledTab = R.section;
    const br = bar.getBoundingClientRect(), or = on.getBoundingClientRect();
    bar.scrollLeft = Math.max(0, bar.scrollLeft + (or.left - br.left) - (br.width - or.width) / 2);
  }
  function paint() {
    const c = $('content');
    if (!c || SECTIONS.indexOf(state.section) < 0) return;
    c.className = 'content dash pg-dhcp pg-sys';
    c.innerHTML = html();
    bindSearch();
    scrollActiveTab();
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
  function onClick(e) {
    const el = e.target.closest('[data-act]');
    if (!el || SECTIONS.indexOf(state.section) < 0) return;
    const a = el.dataset.act;
    if (a === 'sys-tab') { if (el.dataset.tab !== R.section) goSection(el.dataset.tab); return; }
    if (a === 'sys-goto') { goSection(el.dataset.sec); return; }
    if (a === 'sys-chip') { R.chip = el.dataset.chip || 'all'; R.page = 1; repaintPanel(); return; }
    if (a === 'sys-page') { R.page = num(el.dataset.page, 1); repaintPanel(); return; }
    if (a === 'sys-refresh') { loadAll(true); return; }
    if (a === 'sys-add') { openAdd(R.section); return; }
    if (a === 'sys-edit') { openEdit(el.dataset.sec || R.section, el.dataset.id || ''); return; }
    if (a === 'sys-more') { rowMenu(el.dataset.sec || R.section, el.dataset.id, el); return; }
    if (a === 'sys-menu') { openCardMenu(el); return; }
    if (a === 'sys-copy') {
      const txt = el.dataset.copy || '';
      const done = () => { el.classList.add('copied'); setTimeout(() => el.classList.remove('copied'), 1200); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, () => {});
      else { const ta = document.createElement('textarea'); ta.value = txt; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); done(); } catch (_) {} ta.remove(); }
      return;
    }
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
    if (window.__systemV3Installed) return;
    window.__systemV3Installed = true;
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
    setInterval(() => { if (SECTIONS.indexOf(state.section) >= 0 && !document.hidden && !(window.__uiShouldDeferRefresh && window.__uiShouldDeferRefresh())) loadAll(true); }, 8000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install); else install();
})();
