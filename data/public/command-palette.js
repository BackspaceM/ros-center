'use strict';
/* 全局命令面板：Vue 3 孤岛组件，Ctrl/⌘ + K 唤起，搜索页面 / 设备 / 快捷操作。
   输入、光标、过滤与分组全由 Vue reactive + computed 驱动，挂载由 PageRuntime.mountIsland
   统一登记；不自行开定时器、不拉高频接口，数据仍来自共享 state。 */
(function () {
  if (window.__cmdPaletteLoaded) return;
  window.__cmdPaletteLoaded = true;

  const Vue = window.Vue;
  const $ = (id) => document.getElementById(id);
  const curLang = () => { try { return typeof lang !== 'undefined' ? lang : 'zh'; } catch (e) { return 'zh'; } };
  const L = (zh, en) => (curLang() === 'en' ? en : zh);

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

  const template = `
    <div class="cmd-palette-overlay" :class="{show: opened}" @mousedown.self="close">
      <div class="cmd-palette" role="dialog" aria-modal="true" :aria-label="L('命令面板', 'Command palette')">
        <div class="cmd-input-row">
          <svg class="i" aria-hidden="true"><use href="#i-search"/></svg>
          <input class="cmd-input" type="text" autocomplete="off" spellcheck="false"
            :placeholder="L('搜索页面、设备或操作…', 'Search pages, devices or actions…')"
            :aria-label="L('命令搜索', 'Command search')" :value="q" @input="onInput">
          <kbd class="cmd-esc">ESC</kbd>
        </div>
        <div class="cmd-list" role="listbox" :hidden="empty">
          <template v-for="row in rows" :key="row.key">
            <div v-if="row.group" class="cmd-group">{{ row.label }}</div>
            <button v-else type="button" class="cmd-row" :class="{on: row.on}" :data-idx="row.idx"
              role="option" :aria-selected="row.on" @click="run(row)">
              <svg class="i" aria-hidden="true"><use :href="'#' + row.item.icon"/></svg>
              <span class="cmd-label">{{ row.item.label }}</span>
              <span class="cmd-sub">{{ row.item.sub }}</span>
              <kbd v-if="row.item.key" class="cmd-key">{{ row.item.key }}</kbd>
            </button>
          </template>
        </div>
        <div class="cmd-empty" :hidden="!empty">{{ L('没有匹配的结果', 'No matching results') }}</div>
        <div class="cmd-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> {{ L('选择', 'navigate') }}</span>
          <span><kbd>↵</kbd> {{ L('执行', 'run') }}</span>
          <span><kbd>esc</kbd> {{ L('关闭', 'close') }}</span>
        </div>
      </div>
    </div>`;

  let api = null, hostEl = null;

  function buildDom() {
    if (hostEl) return;
    hostEl = document.createElement('div');
    hostEl.id = 'cmdPaletteHost';
    document.body.appendChild(hostEl);
    window.PageRuntime.mountIsland('command-palette', hostEl, {
      template,
      setup() {
        const q = Vue.ref('');
        const cursor = Vue.ref(0);
        const opened = Vue.ref(false);
        const items = Vue.ref([]);
        const filtered = Vue.computed(() => {
          const s = q.value.trim().toLowerCase();
          return s ? items.value.filter((it) => it.keys.includes(s) || it.label.toLowerCase().includes(s)) : items.value;
        });
        const rows = Vue.computed(() => {
          const out = [];
          let last = '', idx = 0;
          filtered.value.forEach((it) => {
            if (it.group !== last) {
              last = it.group;
              out.push({ group: true, label: groupLabel(it.group), key: 'g' + last });
            }
            const myIdx = idx++;
            out.push({ group: false, item: it, idx: myIdx, on: myIdx === cursor.value, key: 'r' + myIdx });
          });
          return out;
        });
        const empty = Vue.computed(() => !filtered.value.length);
        const onInput = (e) => { q.value = e.target.value || ''; cursor.value = 0; };

        function runItem(it) {
          if (!it) return;
          close();
          setTimeout(() => { try { it.run(); } catch (e) { /* ignore */ } }, 0);
        }
        function run(row) { runItem(filtered.value[row.idx]); }
        function move(step) {
          const n = filtered.value.length;
          if (n) cursor.value = (cursor.value + step + n) % n;
        }
        function open() {
          items.value = allItems();
          q.value = '';
          cursor.value = 0;
          opened.value = true;
          document.body.classList.add('cmd-open');
          window.PageRuntime.sync({ paletteOpen: true });
          Vue.nextTick(() => { const el = hostEl.querySelector('.cmd-input'); if (el) { el.focus(); el.select(); } });
        }
        function close() {
          if (!opened.value) return;
          opened.value = false;
          document.body.classList.remove('cmd-open');
          window.PageRuntime.sync({ paletteOpen: false });
        }
        function onKey(e) {
          if (!opened.value) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
          else if (e.key === 'Enter') { e.preventDefault(); runItem(filtered.value[cursor.value]); }
          else if (e.key === 'Escape') { e.preventDefault(); close(); }
        }
        Vue.watch(cursor, () => {
          Vue.nextTick(() => { const on = hostEl.querySelector('.cmd-row.on'); if (on) on.scrollIntoView({ block: 'nearest' }); });
        });
        api = { open, close, onKey };
        return { L, q, rows, empty, onInput, run, close, opened };
      }
    });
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
      buildDom();
      if (api) api.open();
      return;
    }
    if (api) api.onKey(e);
  }, true);

  window.openCommandPalette = () => { buildDom(); if (api) api.open(); };
  window.closeCommandPalette = () => { if (api) api.close(); };
})();
