'use strict';
/* ============================================================
   About · 关于页（挂在 UI 父类）
   展示项目能力导览、源码社区、快速上手与版本状态；纯静态内容，
   一次渲染，无轮询、不新增接口。写入统一走 PageRuntime.patch。
   ============================================================ */
(function () {
  if (window.__aboutInstalled) return;
  window.__aboutInstalled = true;

  const $ = (id) => document.getElementById(id);
  const L = (zh, en) => (typeof window.L === 'function' ? window.L(zh, en) : zh);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ic = (id, cls) => `<svg class="i${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${id}"/></svg>`;

  /* 联系方式配置：Telegram 频道/群组填对应链接即可自动显示。
     官方品牌图标：GitHub/Telegram 均使用本地圆角官方 PNG。 */
  const LINKS = {
    github: 'https://github.com/BackspaceM/ros-center',
    telegram: 'https://t.me/ros_center', // 频道
    telegramGroup: 'https://t.me/c/5356650211', // 群组（数字 Chat ID，仅群成员可打开）
  };
  /* 官方品牌图标（圆角方块 + 品牌色底 + 白色图形），与通知渠道图标风格一致 */
  const BRAND_ICON = {
    github: '/icons/github.png',
    telegram: '/icons/telegram.png',
  };
  const brandIcon = (key) => `<img class="ab-brand" src="${esc(BRAND_ICON[key])}" alt="" aria-hidden="true">`;

  /* 品牌瓷砖：图标 + 名称 + 一行说明，Telegram 用 chips 收拢频道/群组，避免长列表 */
  function chip(href, label) {
    if (!href) return '';
    return `<a class="ab-chip" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
  }
  function tile(opts) {
    const { href, label, sub, icon, badge, chips } = opts;
    if (!href) return '';
    return `<div class="ab-tile${chips ? ' ab-tile-with-chips' : ''}">
      <a class="ab-tile-main" href="${esc(href)}" target="_blank" rel="noopener noreferrer">
        <span class="ab-tile-ic">${brandIcon(icon)}</span>
        <span class="ab-tile-txt"><b>${esc(label)}</b><small>${esc(sub)}</small></span>
        ${badge ? `<span class="ab-tile-badge">${esc(badge)}</span>` : ''}
        ${ic('chevron', 'ab-tile-arrow')}
      </a>
      ${chips ? `<div class="ab-tile-chips">${chips}</div>` : ''}
    </div>`;
  }

  /* 功能导览：只引用侧栏真实存在的入口（nav-hub 提供），不碰后端 schema 里未纳入新 UI 的旧路由 */
  const GUIDE = [
    { entry: 'dashboard', zh: '总览', en: 'Overview' },
    { entry: 'deviceHub', zh: '设备与固件', en: 'Devices & firmware' },
    { entry: 'trafficHub', zh: '流量统计', en: 'Traffic stats' },
    { entry: 'topology', zh: '网络拓扑', en: 'Topology' },
    { entry: 'dpiApps', zh: 'DPI 洞察', en: 'DPI insight' },
    { entry: 'ipMonitor', zh: 'IP 监控', en: 'IP monitor' },
  ];
  const QUICK_CMD = 'docker run -d --name ros-center --restart unless-stopped -p 10086:10086 -p 2055:2055/udp -p 37008:37008/udp -v ./data:/app/data backspacem/ros-center:latest';

  function guideItems() {
    if (typeof window.__navGuideEntries !== 'function') return '';
    const nav = window.__navGuideEntries() || [];
    return GUIDE.map((g) => {
      const ev = nav.find((x) => x && x.entry === g.entry);
      if (!ev || !ev.id) return '';
      if (typeof window.roleHiddenSection === 'function' && window.roleHiddenSection(ev.id)) return '';
      return `<button type="button" class="ab-guide-item" data-nav="${esc(ev.id)}" title="${esc(ev.title || g.zh)}">
        <span class="ab-guide-ic"><svg class="i" aria-hidden="true"><use href="#${esc(ev.icon || 'i-grid')}"/></svg></span>
        <span class="ab-guide-txt"><b>${esc(ev.title || g.zh)}</b><small>${esc(L(g.zh, g.en))}</small></span>
      </button>`;
    }).join('');
  }

  function runInfoRows() {
    const st = window.state || {};
    const mode = st.mode === 'live' ? L('实时数据', 'Live')
      : st.mode === 'demo' ? L('演示数据', 'Demo')
        : st.mode === 'offline' ? L('离线', 'Offline') : L('连接中', 'Connecting');
    const role = st.authRole === 'admin' ? L('管理员', 'Admin')
      : st.authRole === 'view' ? L('只读', 'View only') : (st.authRole || '—');
    return [
      [L('运行模式', 'Mode'), mode],
      [L('当前角色', 'Role'), role],
      [L('纳管设备', 'Managed devices'), String((st.devices || []).length)],
      [L('界面语言', 'Language'), L('简体中文', 'English')],
    ].map(([k, v]) => `<div class="ab-info-row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
  }

  function aboutHtml() {
    const head = window.webuiHubHead ? window.webuiHubHead('about', {
      title: L('关于', 'About'), meta: '', actions: '',
    }) : '';
    const verEl = $('brandVer');
    const version = (verEl && verEl.textContent || '').trim() || '—';
    const metrics = [
      [L('交付形态', 'Delivery'), L('Go 单二进制', 'Single Go binary')],
      [L('数据存储', 'Storage'), L('本地 SQLite', 'Local SQLite')],
      [L('外部依赖', 'Dependencies'), L('零构建 · 离线可用', 'Zero build · offline ready')],
      [L('当前版本', 'Version'), version],
    ].map(([k, v]) => `<div class="ab-metric"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
    return `${head}
    <div class="grid align-start ab-grid">
      <section class="span12 card ab-hero">
        <div class="card-head-actions ab-hero-actions">
          <a class="btn ghost" href="https://github.com/BackspaceM/ros-center/issues/new/choose" target="_blank" rel="noopener noreferrer">${esc(L('报告问题', 'Report issue'))}</a>
          <a class="btn ghost" href="https://github.com/BackspaceM/ros-center/releases" target="_blank" rel="noopener noreferrer">${esc(L('更新日志', 'Changelog'))}</a>
        </div>
        <div class="ab-hero-inner">
          <img class="ab-hero-logo" src="/logo.svg" alt="ROS Center" aria-hidden="true">
          <div class="ab-hero-copy">
            <h2 class="ab-hero-title">ROS Center</h2>
            <p class="ab-hero-slogan">${esc(L('一处掌控，所有 RouterOS。', 'One panel for all your RouterOS devices.'))}</p>
          </div>
        </div>
        <div class="ab-metrics">${metrics}</div>
        <p class="ab-hero-desc">${esc(L('轻量、快速、自托管的管理面板，统一呈现多台 RouterOS 设备的状态、流量、DPI 洞察与配置管理。Go 单二进制交付，Vue 3 状态中心，数据全部保存在本地，注重速度与可控性。', 'A lightweight, fast, self-hosted panel that unifies status, traffic, DPI insight and configuration management for multiple RouterOS devices. Shipped as a single Go binary with a Vue 3 state hub, all data stays local — built for speed and control.'))}</p>
      </section>

      <div class="span8 ab-main">
        <section class="card ab-intro ab-card">
          <div class="card-head"><div>
            <h2 class="card-title">${esc(L('功能导览', 'Explore'))}</h2>
            <div class="card-sub">${esc(L('点击直达对应页面', 'Jump straight to any section'))}</div>
          </div></div>
          <div class="ab-guide-body"><div class="ab-guide-grid">${guideItems()}</div></div>
        </section>

        <section class="card ab-intro ab-card">
          <div class="card-head"><div>
            <h2 class="card-title">${esc(L('源码与社区', 'Source & community'))}</h2>
            <div class="card-sub">${esc(L('GitHub · Telegram', 'GitHub · Telegram'))}</div>
          </div></div>
          <div class="ab-intro-body">
            <div class="ab-links">
              ${tile({ href: LINKS.github, label: 'GitHub', sub: L('源码 · Issue · Releases', 'Source · issues · releases'), icon: 'github', badge: 'GitHub' })}
              ${tile({
                href: LINKS.telegram,
                label: 'Telegram',
                sub: L('频道 · 群组', 'Channel · group'),
                icon: 'telegram',
                badge: 'Telegram',
                chips: [
                  chip(LINKS.telegram, L('频道', 'Channel')),
                  chip(LINKS.telegramGroup, L('群组', 'Group')),
                ].join(''),
              })}
            </div>
          </div>
        </section>

        <section class="card ab-card ab-quick">
          <div class="card-head"><div>
            <h2 class="card-title">${esc(L('快速上手', 'Quick start'))}</h2>
            <div class="card-sub">${esc(L('Docker 一键运行，2055/37008 UDP 供流量与 DPI 采集', 'Run with Docker; UDP 2055/37008 for traffic & DPI'))}</div>
          </div>
          <div class="card-head-actions">
            <button type="button" class="btn ghost ab-replay-ob" data-replay-ob="1">${esc(L('重看新手引导', 'Replay tour'))}</button>
            <button type="button" class="btn ghost ab-copy" data-copy="${esc(QUICK_CMD)}">${esc(L('复制命令', 'Copy'))}</button>
          </div></div>
          <div class="ab-quick-body">
            <code class="ab-cmd">${esc(QUICK_CMD)}</code>
            <div class="ab-quick-note">${esc(L('RouterOS 本机可直接导入一键安装脚本：', 'On RouterOS, import the one-click setup script:'))}
              <a href="https://github.com/BackspaceM/ros-center/blob/main/deploy/ros-center-setup.rsc" target="_blank" rel="noopener noreferrer">deploy/ros-center-setup.rsc</a>
            </div>
          </div>
        </section>
      </div>
      <div class="span4 rail ab-rail">
        ${window.updatesCardHtml ? window.updatesCardHtml() : ''}
        <section class="card ab-card ab-info">
          <div class="card-head"><div>
            <h2 class="card-title">${esc(L('运行信息', 'Runtime info'))}</h2>
            <div class="card-sub">${esc(L('当前会话概览', 'Current session'))}</div>
          </div></div>
          <div class="ab-info-body">${runInfoRows()}</div>
        </section>
      </div>
    </div>`;
  }

  function renderAbout() {
    if (state.section !== 'about') return;
    const c = $('content');
    if (!c) return;
    c.className = 'content dash pg-about';
    window.PageRuntime.patch(c, aboutHtml(), { source: 'about:render' });
    c.querySelectorAll('[data-nav]').forEach((b) => {
      b.onclick = () => { if (typeof window.navigate === 'function') window.navigate(b.dataset.nav); };
    });
    c.querySelectorAll('[data-copy]').forEach((b) => {
      b.onclick = () => {
        if (typeof window.v2CopyText === 'function') {
          window.v2CopyText(b.dataset.copy, L('已复制部署命令', 'Command copied'));
        }
      };
    });
    c.querySelectorAll('[data-replay-ob]').forEach((b) => {
      b.onclick = () => { if (typeof window.startOnboarding === 'function') window.startOnboarding(); };
    });
    /* 版本状态卡从 UI 设置移入，挂载以加载数据（onclick 赋值，幂等可重复调用） */
    if (typeof window.updatesMount === 'function') window.updatesMount();
  }

  function install() {
    if (typeof window.renderPage === 'function') {
      const orig = window.renderPage;
      window.renderPage = function () {
        const r = orig.apply(this, arguments);
        renderAbout();
        return r;
      };
    }
    document.addEventListener('DOMContentLoaded', () => { if (state.section === 'about') renderAbout(); });
  }

  install();
})();
