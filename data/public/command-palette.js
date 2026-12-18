'use strict';
/* 全局命令面板：Ctrl/⌘ + K 唤起，搜索页面 / 设备 / 快捷操作。
   独立脚本，capture 阶段拦截快捷键，避免与旧的“聚焦侧栏搜索”冲突。 */
(function () {
  if (window.__cmdPaletteLoaded) return;
  window.__cmdPaletteLoaded = true;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const curLang = () => { try { return typeof lang !== 'undefined' ? lang : 'zh'; } catch (e) { return 'zh'; } };
  const L = (zh, en) => (curLang() === 'en' ? en : zh);

  let overlay = null, inputEl = null, listEl = null, emptyEl = null;
  let items = [], filtered = [], cursor = 0, opened = false;

  const iconSvg = (name) => `<svg class="i" aria-hidden="true"><use href="#${esc(name || 'i-panel')}"/></svg>`;

  function sectionIcon(sec) {
    if (typeof window.sectionIconName === 'function') return window.sectionIconName(sec);
    const id = String((sec && sec.id) || '');
    const map = {
      dashboard: 'i-gauge', trafficStats: 'i-chart', topology: 'i-nodes', ipMonitor: 'i-pulse',
      dpiApps: 'i-layers', dpiPeople: 'i-users', dpiDestinations: 'i-globe', dpiProxy: 'i-route', dpiRules: 'i-shield',
      quickSetup: 'i-sliders', updates: 'i-refresh', logsCenter: 'i-log', usersCenter: 'i-users', devices: 'i-device',
      interfacesCenter: 'i-layers', dhcpLeases: 'i-dhcp', routes: 'i-route', firewallFilter: 'i-shield',
    };
    if (map[id]) return map[id];
    if (/dhcp|dns/i.test(id)) return 'i-dhcp';
    if (/firewall|nat|mangle|raw|address/i.test(id)) return 'i-shield';
    if (/wifi|wireless|capsman/i.test(id)) return 'i-wifi';
    if (/vpn|wireguard|ppp/i.test(id)) return 'i-lock';
    if (/queue/i.test(id)) return 'i-speed';
    if (/route/i.test(id)) return 'i-route';
    if (/system|identity|clock|ntp|script|scheduler|service|package/i.test(id)) return 'i-sliders';
    return 'i-panel';
  }

  const secTitle = (sec) => {
    const t = sec && sec.title;
    if (!t) return String((sec && sec.id) || '');
    if (typeof t === 'string') return t;
    return t.zh || t.en || String((sec && sec.id) || '');
  };

  function buildItems() {
    const out = [];
    const st = window.state || (typeof state !== 'undefined' ? state : null);

    const pages = [];
    if (st && st.schema && Array.isArray(st.schema.sections)) {
      st.schema.sections.forEach((sec) => {
        if (!sec || !sec.id) return;
        const title = secTitle(sec);
        const en = sec.title && sec.title.en ? sec.title.en : '';
        pages.push({
          group: 'page', icon: sectionIcon(sec), label: title,
          sub: String(sec.id), keys: `${sec.id} ${title} ${en}`.toLowerCase(),
          run: () => { if (typeof window.navigate === 'function') window.navigate(sec.id); },
        });
      });
    }

    const actions = [];
    const exportBtn = $('exportBtn');
    if (exportBtn) actions.push({
      group: 'action', icon: 'i-download', label: L('导出配置快照', 'Export snapshot'),
      sub: L('备份', 'Backup'), key: '⌘⇧E', keys: `export backup snapshot ${L('导出备份快照配置', 'export backup snapshot config')}`.toLowerCase(),
      run: () => exportBtn.click(),
    });
    actions.push({
      group: 'action', icon: 'i-refresh', label: L('刷新当前页', 'Refresh page'),
      sub: L('数据', 'Data'), key: '⌘⇧R', keys: `refresh reload ${L('刷新重新加载', 'refresh reload')}`.toLowerCase(),
      run: () => { if (typeof window.autoRefreshPage === 'function') window.autoRefreshPage(); },
    });
    const langBtn = $('langBtn');
    if (langBtn) actions.push({
      group: 'action', icon: 'i-globe', label: (curLang() === 'en' ? 'Switch to Chinese' : '切换到中文'),
      sub: L('语言', 'Language'), keys: `language lang 中文 english ${L('切换语言', 'switch language')}`.toLowerCase(),
      run: () => langBtn.click(),
    });
    const logoutBtn = $('authLogoutBtn');
    if (logoutBtn && !logoutBtn.hidden) actions.push({
      group: 'action', icon: 'i-lock', label: L('退出登录', 'Sign out'),
      sub: L('账户', 'Account'), keys: `logout signout ${L('退出登录登出', 'logout sign out')}`.toLowerCase(),
      run: () => logoutBtn.click(),
    });

    const devices = [];
    if (st && Array.isArray(st.devices)) {
      st.devices.forEach((d) => {
        if (!d || !d.id) return;
        const active = d.id === st.deviceId;
        devices.push({
          group: 'device', icon: 'i-device', label: d.name || d.id,
          sub: active ? L('当前设备', 'Current') : String(d.id),
          keys: `${d.name || ''} ${d.id} ${L('设备切换', 'device switch')}`.toLowerCase(),
          run: () => { if (typeof window.switchDevice === 'function') window.switchDevice(d.id); },
        });
      });
    }

    return { pages, actions, devices };
  }

  function allItems() {
    const g = buildItems();
    return [...g.pages, ...g.actions, ...g.devices];
  }

  function groupLabel(group) {
    if (group === 'page') return L('页面', 'Pages');
    if (group === 'device') return L('设备', 'Devices');
    return L('操作', 'Actions');
  }

  function buildDom() {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.className = 'cmd-palette-overlay';
    overlay.innerHTML = `
      <div class="cmd-palette" role="dialog" aria-modal="true" aria-label="${esc(L('命令面板', 'Command palette'))}">
        <div class="cmd-input-row">
          <svg class="i" aria-hidden="true"><use href="#i-search"/></svg>
          <input class="cmd-input" type="text" autocomplete="off" spellcheck="false"
            placeholder="${esc(L('搜索页面、设备或操作…', 'Search pages, devices or actions…'))}" aria-label="${esc(L('命令搜索', 'Command search'))}">
          <kbd class="cmd-esc">ESC</kbd>
        </div>
        <div class="cmd-list" role="listbox"></div>
        <div class="cmd-empty" hidden>${esc(L('没有匹配的结果', 'No matching results'))}</div>
        <div class="cmd-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> ${esc(L('选择', 'navigate'))}</span>
          <span><kbd>↵</kbd> ${esc(L('执行', 'run'))}</span>
          <span><kbd>esc</kbd> ${esc(L('关闭', 'close'))}</span>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    inputEl = overlay.querySelector('.cmd-input');
    listEl = overlay.querySelector('.cmd-list');
    emptyEl = overlay.querySelector('.cmd-empty');

    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    overlay.addEventListener('click', (e) => {
      const row = e.target.closest('.cmd-row');
      if (!row) return;
      const idx = Number(row.dataset.idx);
      if (Number.isFinite(idx) && filtered[idx]) runItem(filtered[idx]);
    });
    inputEl.addEventListener('input', () => { cursor = 0; render(); });
  }

  function render() {
    if (!listEl) return;
    const q = (inputEl.value || '').trim().toLowerCase();
    items = allItems();
    filtered = q ? items.filter((it) => it.keys.includes(q) || it.label.toLowerCase().includes(q)) : items;
    if (cursor >= filtered.length) cursor = 0;
    if (cursor < 0) cursor = filtered.length - 1;

    if (!filtered.length) {
      listEl.innerHTML = '';
      listEl.hidden = true;
      emptyEl.hidden = false;
      return;
    }
    listEl.hidden = false;
    emptyEl.hidden = true;

    let html = '', lastGroup = '', idx = 0;
    filtered.forEach((it) => {
      if (it.group !== lastGroup) {
        lastGroup = it.group;
        html += `<div class="cmd-group">${esc(groupLabel(it.group))}</div>`;
      }
      html += `<button type="button" class="cmd-row${idx === cursor ? ' on' : ''}" data-idx="${idx}" role="option" aria-selected="${idx === cursor}">
        ${iconSvg(it.icon)}<span class="cmd-label">${esc(it.label)}</span><span class="cmd-sub">${esc(it.sub)}</span>${it.key ? `<kbd class="cmd-key">${esc(it.key)}</kbd>` : ''}
      </button>`;
      idx++;
    });
    listEl.innerHTML = html;
    const on = listEl.querySelector('.cmd-row.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  }

  function runItem(it) {
    if (!it) return;
    close();
    setTimeout(() => { try { it.run(); } catch (e) { /* ignore */ } }, 0);
  }

  function open() {
    buildDom();
    if (opened) { inputEl.focus(); inputEl.select(); return; }
    opened = true;
    cursor = 0;
    inputEl.value = '';
    overlay.classList.add('show');
    document.body.classList.add('cmd-open');
    render();
    setTimeout(() => inputEl.focus(), 0);
  }

  function close() {
    if (!opened) return;
    opened = false;
    if (overlay) overlay.classList.remove('show');
    document.body.classList.remove('cmd-open');
  }

  function onKey(e) {
    if (!opened) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); cursor++; render(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); cursor--; render(); return; }
    if (e.key === 'Enter') { e.preventDefault(); runItem(filtered[cursor]); return; }
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
  }

  /* capture 阶段最前面接管快捷键，避免旧的“聚焦侧栏搜索”抢焦点 */
  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.shiftKey && (e.key === 'e' || e.key === 'E')) {
      e.preventDefault(); e.stopImmediatePropagation();
      const b = $('exportBtn'); if (b) b.click();
      return;
    }
    if (mod && e.shiftKey && (e.key === 'r' || e.key === 'R')) {
      e.preventDefault(); e.stopImmediatePropagation();
      if (typeof window.autoRefreshPage === 'function') window.autoRefreshPage();
      return;
    }
    if (mod && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      open();
      return;
    }
    onKey(e);
  }, true);

  window.openCommandPalette = open;
  window.closeCommandPalette = close;
})();
