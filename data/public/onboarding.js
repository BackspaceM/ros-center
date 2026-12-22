'use strict';
/* ============================================================
   Onboarding · 首次进入的轻量引导蒙层
   - 六步高亮：命令面板 / 设备切换 / 添加设备 / 外观主题 / 通知 / 侧栏导航
   - localStorage 记住完成状态，可跳过；不阻塞操作
   - 仅首次（或手动重置）显示
   ============================================================ */
(function () {
  const KEY = 'ros-center-onboarding-v2';
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const mod = isMac ? '⌘' : 'Ctrl';
  let step = 0, root = null;

  const STEPS = [
    {
      target: '.topsearch-wrap',
      title: () => '搜索与命令面板',
      desc: () => '按 ' + mod + '+K 打开命令面板，可搜索页面、设备，或直接执行备份、刷新等操作。',
    },
    {
      target: '#devBtn',
      title: () => '切换设备',
      desc: () => '点这里在多台 RouterOS 之间切换，当前设备状态一目了然。',
    },
    {
      target: '#sideNav [data-section="devices"], [data-section="devices"]',
      title: () => '添加路由设备',
      desc: () => '进入「设备与固件」页，点右上角「添加设备」即可接入新的 RouterOS 路由器。',
    },
    {
      target: '#modeBtn',
      title: () => '外观主题',
      desc: () => '这里切换明暗外观、选择主题风格（含液态玻璃），按你的喜好调整界面。',
    },
    {
      target: '#bellBtn',
      title: () => '通知中心',
      desc: () => '设备离线、更新提醒、异常事件都汇总在这里，红点表示有未读通知。',
    },
    {
      target: '#sideNav, .side-nav, nav .nav, .nav-wrap',
      title: () => '功能导航',
      desc: () => '所有功能从这里进入：接口、流量、防火墙、无线 VPN 等，常用页面可以钉到顶部。',
    },
  ];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function findTarget(sel) {
    const list = sel.split(',');
    for (const s of list) {
      const el = document.querySelector(s.trim());
      if (el && el.getBoundingClientRect().width > 0) return el;
    }
    return null;
  }
  function done() {
    try { localStorage.setItem(KEY, '1'); } catch (e) { /* ignore */ }
    if (root) { root.remove(); root = null; }
  }
  function render() {
    if (!root) return;
    const s = STEPS[step];
    const el = findTarget(s.target);
    const card = root.querySelector('.ob-card');
    if (!el) { /* 目标不存在则跳过该步 */ if (step < STEPS.length - 1) { step++; render(); } else done(); return; }
    const r = el.getBoundingClientRect();
    const pad = 5;
    const hole = root.querySelector('.ob-hole');
    hole.style.left = (r.left - pad) + 'px';
    hole.style.top = (r.top - pad) + 'px';
    hole.style.width = (r.width + pad * 2) + 'px';
    hole.style.height = (r.height + pad * 2) + 'px';
    PageRuntime.patch(card, '<div class="ob-step">' + (step + 1) + ' / ' + STEPS.length + '</div>' +
      '<b class="ob-title">' + esc(s.title()) + '</b>' +
      '<p class="ob-desc">' + esc(s.desc()) + '</p>' +
      '<div class="ob-foot"><button type="button" class="ob-skip">跳过</button>' +
      '<span class="ob-dots">' + STEPS.map((_, i) => '<i class="' + (i === step ? 'on' : '') + '"></i>').join('') + '</span>' +
      '<button type="button" class="ob-next">' + (step === STEPS.length - 1 ? '完成' : '下一步') + '</button></div>');
    card.querySelector('.ob-skip').onclick = done;
    card.querySelector('.ob-next').onclick = () => { if (step >= STEPS.length - 1) done(); else { step++; render(); } };
    /* 气泡定位：优先放高亮框下方，空间不够放上方 */
    const cardW = 280;
    let left = r.left + r.width / 2 - cardW / 2;
    left = Math.max(12, Math.min(window.innerWidth - cardW - 12, left));
    let top = r.bottom + pad + 10;
    if (top + 170 > window.innerHeight) top = Math.max(12, r.top - 170 - pad);
    card.style.left = left + 'px';
    card.style.top = top + 'px';
  }
  function open() {
    if (root) return;
    root = document.createElement('div');
    root.className = 'ob-root';
    PageRuntime.patch(root, '<div class="ob-hole"></div><div class="ob-card"></div>');
    document.body.appendChild(root);
    root.querySelector('.ob-hole').onclick = (e) => { /* 点高亮区不关闭，继续引导 */ e.stopPropagation(); };
    step = 0;
    render();
    window.addEventListener('resize', render);
  }
  function maybeStart() {
    let seen = false;
    try { seen = localStorage.getItem(KEY) === '1'; } catch (e) { /* ignore */ }
    if (seen) return;
    setTimeout(open, 1200); /* 等页面与数据渲染稳定 */
  }
  window.resetOnboarding = () => { try { localStorage.removeItem(KEY); } catch (e) {} };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', maybeStart);
  else maybeStart();
})();
