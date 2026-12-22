'use strict';
/* ============================================================
   About · 关于页（挂在 UI 父类）
   展示项目源码、社区与联系方式；纯静态内容，一次渲染，无轮询。
   写入统一走 PageRuntime.patch，遵循单入口规范。
   ============================================================ */
(function () {
  if (window.__aboutInstalled) return;
  window.__aboutInstalled = true;

  const $ = (id) => document.getElementById(id);
  const L = (zh, en) => (typeof window.L === 'function' ? window.L(zh, en) : zh);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ic = (id, cls) => `<svg class="i${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${id}"/></svg>`;

  /* 联系方式配置：Telegram 频道/群组/机器人建好后填对应链接即可自动显示。
     官方品牌图标：GitHub/Gitee/Telegram 均使用本地圆角官方 PNG。 */
  const LINKS = {
    github: 'https://github.com/BackspaceM/ros-center',
    gitee: 'https://gitee.com/backspace613/MikroTikPatch',
    telegram: 'https://t.me/ros_center', // 频道
    telegramGroup: 'https://t.me/c/5356650211', // 群组（数字 Chat ID，仅群成员可打开）
    telegramBot: 'https://t.me/ros_center_bot', // 机器人
  };
  /* 官方品牌图标（圆角方块 + 品牌色底 + 白色图形），与通知渠道图标风格一致 */
  const BRAND_ICON = {
    github: '/icons/github.png',
    gitee: '/icons/gitee.png',
    telegram: '/icons/telegram.png',
  };
  const brandIcon = (key) => `<img class="ab-brand" src="${esc(BRAND_ICON[key])}" alt="" aria-hidden="true">`;

  /* 品牌瓷砖：图标 + 名称 + 一行说明，Telegram 用 chips 收拢频道/群组/机器人，避免长列表 */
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

  /* 纯静态内容表：一次渲染、零外链请求，避免关于页拖慢或闪烁 */
  const STACK = ['Go 单二进制', 'Vue 3 状态中心', 'SQLite', '零构建', '零运行时依赖'];

  function aboutHtml() {
    const head = window.webuiHubHead ? window.webuiHubHead('about', {
      title: L('关于', 'About'), meta: '', actions: '',
    }) : '';
    const verEl = $('brandVer');
    const version = (verEl && verEl.textContent || '').trim() || '—';
    return `${head}
    <div class="grid align-start ab-grid">
      <div class="span8 ab-main">
        <section class="card ab-hero">
          <div class="card-head-actions ab-hero-actions">
            <a class="btn ghost" href="https://github.com/BackspaceM/ros-center/issues/new/choose" target="_blank" rel="noopener noreferrer">${esc(L('报告问题', 'Report issue'))}</a>
            <a class="btn ghost" href="https://github.com/BackspaceM/ros-center/releases" target="_blank" rel="noopener noreferrer">${esc(L('更新日志', 'Changelog'))}</a>
          </div>
          <div class="ab-hero-inner">
            <img class="ab-hero-logo" src="/logo.svg" alt="ROS Center" aria-hidden="true">
            <div class="ab-hero-copy">
              <h2 class="ab-hero-title">ROS Center</h2>
              <p class="ab-hero-slogan">${esc(L('一处掌控，所有 RouterOS。', 'One panel for all your RouterOS devices.'))}</p>
              <div class="ab-hero-pills"><span class="ab-pill">${esc(version)}</span>${STACK.map((s) => `<span class="ab-pill">${esc(s)}</span>`).join('')}</div>
            </div>
          </div>
          <p class="ab-hero-desc">${esc(L('轻量、快速、自托管的管理面板，统一呈现多台 RouterOS 设备的状态、流量、DPI 洞察与配置管理。Go 单二进制交付，数据全部保存在本地，注重速度与可控性。', 'A lightweight, fast, self-hosted panel that unifies status, traffic, DPI insight and configuration management for multiple RouterOS devices. Shipped as a single Go binary, all data stays local — built for speed and control.'))}</p>
        </section>

        <section class="card ab-intro ab-card">
          <div class="card-head"><div>
            <h2 class="card-title">${esc(L('源码与社区', 'Source & community'))}</h2>
            <div class="card-sub">${esc(L('GitHub · Gitee · Telegram', 'GitHub · Gitee · Telegram'))}</div>
          </div></div>
          <div class="ab-intro-body">
            <div class="ab-links">
              ${tile({ href: LINKS.github, label: 'GitHub', sub: L('源码 · Issue · Releases', 'Source · issues · releases'), icon: 'github', badge: 'GitHub' })}
              ${tile({ href: LINKS.gitee, label: 'Gitee', sub: L('国内镜像 · MikroTikPatch', 'CN mirror · MikroTikPatch'), icon: 'gitee', badge: 'Gitee' })}
              ${tile({
                href: LINKS.telegram,
                label: 'Telegram',
                sub: L('频道 · 群组 · 机器人', 'Channel · group · bot'),
                icon: 'telegram',
                badge: 'Telegram',
                chips: [
                  chip(LINKS.telegram, L('频道', 'Channel')),
                  chip(LINKS.telegramGroup, L('群组', 'Group')),
                  chip(LINKS.telegramBot, L('机器人', 'Bot')),
                ].join(''),
              })}
            </div>
          </div>
        </section>
      </div>
      <div class="span4 rail ab-rail">
        ${window.updatesCardHtml ? window.updatesCardHtml('', true) : ''}
      </div>
    </div>`;
  }

  function renderAbout() {
    if (state.section !== 'about') return;
    const c = $('content');
    if (!c) return;
    c.className = 'content dash pg-about';
    window.PageRuntime.patch(c, aboutHtml(), { source: 'about:render' });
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

  if (document.readyState === 'loading') install();
  else install();
})();
