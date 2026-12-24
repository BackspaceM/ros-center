'use strict';
/* ============================================================
   Onboarding · 首次进入的轻量引导蒙层
   - 七步高亮：命令面板 / 设备切换 / 添加设备 / 流量采集开关 /
     外观主题 / 通知 / 侧栏导航
   - localStorage 记住完成状态，可跳过；不阻塞操作
   - 仅首次（或手动重置）显示；支持中英文切换
   ============================================================ */
(function () {
  const KEY = 'ros-center-onboarding-v4';
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const mod = isMac ? '⌘' : 'Ctrl';
  const L2 = (zh, en) => (typeof window.L === 'function' ? window.L(zh, en) : zh);
  let step = 0, root = null;

  const STEPS = [
    {
      target: '.topsearch-wrap',
      title: () => L2('搜索与命令面板', 'Search & command palette'),
      desc: () => L2('按 ' + mod + '+K 打开命令面板，可搜索页面、设备，或直接执行备份、刷新等操作。',
        'Press ' + mod + '+K to open the command palette. Search pages and devices, or run actions like backup and refresh.'),
    },
    {
      target: '#devBtn',
      title: () => L2('切换设备', 'Switch device'),
      desc: () => L2('点这里在多台 RouterOS 之间切换，当前设备状态一目了然。',
        'Switch between multiple RouterOS devices here; the current device status is shown at a glance.'),
    },
    {
      target: '#sideNav [data-hub="deviceHub"], #sideNav [data-section="devices"]',
      group: 'system',
      title: () => L2('添加路由设备', 'Add a RouterOS device'),
      desc: () => L2('进入「设备与固件」页，点右上角「添加设备」即可接入新的 RouterOS 路由器。',
        'Open "Devices & firmware" and click "Add device" to connect a new RouterOS router.'),
    },
    {
      target: '#sideNav [data-hub="webuiHub"], #sideNav [data-section="webuiSettings"]',
      group: 'webui',
      title: () => L2('流量采集开关', 'Collector setup toggle'),
      desc: () => L2('在「UI 设置 → 采集策略」中可开启或关闭 RouterOS 自动下发 IPFIX/TZSP 采集配置；多套 ros-center 共存时仅主实例开启，避免嗅探规则互相覆盖。设备编辑中还可为外网 ROS 手动指定流量采集目标。',
        'In "UI settings → Collection policy" you can enable or disable automatic IPFIX/TZSP setup on RouterOS. With multiple ros-center instances, enable it only on the primary collector so sniff rules do not overwrite each other. You can also set a manual collector target per device for remote ROS.'),
    },
    {
      target: '#modeBtn',
      title: () => L2('外观主题', 'Appearance'),
      desc: () => L2('这里切换明暗外观、选择主题风格（含液态玻璃），按你的喜好调整界面。',
        'Switch light/dark mode and theme styles (including Liquid Glass) to suit your taste.'),
    },
    {
      target: '#bellBtn',
      title: () => L2('通知中心', 'Notification center'),
      desc: () => L2('设备离线、更新提醒、异常事件都汇总在这里，红点表示有未读通知。',
        'Offline devices, update alerts and unusual events are collected here; a red dot means unread items.'),
    },
    {
      target: '#sideNav, .side-nav, nav .nav, .nav-wrap',
      title: () => L2('功能导航', 'Feature navigation'),
      desc: () => L2('所有功能从这里进入：接口、流量、防火墙、无线 VPN 等，常用页面可以钉到顶部。',
        'All features live here: interfaces, traffic, firewall, wireless & VPN. Pin frequently used pages to the top.'),
    },
  ];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  /* 严格按选择器顺序取第一个可见元素，不回退到页面内同名 section，避免框错目标 */
  function findTarget(sel) {
    for (const s of sel.split(',')) {
      const el = document.querySelector(s.trim());
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const st = getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none' || st.opacity === '0') continue;
      return el;
    }
    return null;
  }
  /* 目标在折叠分组里先展开，再把它滚到滚动容器的可视中部；返回重查后的元素 */
  function ensureVisible(el, sel, depth) {
    if (!el) return null;
    const group = el.closest('.nav-group');
    if (group && !group.classList.contains('inline-open') && !group.classList.contains('flyout-open') && (depth || 0) < 2) {
      const title = group.querySelector('.nav-group-title');
      if (title && title.offsetParent !== null) {
        title.click();
        return ensureVisible(findTarget(sel), sel, (depth || 0) + 1); /* 点击会重绘侧栏，必须重新取元素并滚动 */
      }
    }
    let p = el.parentElement;
    while (p && p !== document.body) {
      const st = getComputedStyle(p);
      if (/(auto|scroll)/.test(st.overflowY) && p.scrollHeight > p.clientHeight + 2) {
        const pr = p.getBoundingClientRect(), r = el.getBoundingClientRect();
        p.scrollTop += (r.top + r.height / 2) - (pr.top + pr.height / 2);
      }
      p = p.parentElement;
    }
    let r = el.getBoundingClientRect();
    if (r.top < 8 || r.bottom > window.innerHeight - 8) {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      r = el.getBoundingClientRect();
    }
    return el;
  }
  function done() {
    try { localStorage.setItem(KEY, '1'); } catch (e) { /* ignore */ }
    if (root) { root.remove(); root = null; }
  }
  function render() {
    if (!root) return;
    const s = STEPS[step];
    const card = root.querySelector('.ob-card');
    let el = findTarget(s.target);
    /* 目标所在分组被折叠时，先自动展开该分组再重新定位（点击会重绘侧栏） */
    if (!el && s.group) {
      const title = document.querySelector('#sideNav [data-group="' + s.group + '"] .nav-group-title');
      if (title && title.offsetParent !== null) { title.click(); el = findTarget(s.target); }
    }
    el = ensureVisible(el, s.target);
    if (!el) { /* 目标不存在则跳过该步 */ if (step < STEPS.length - 1) { step++; render(); } else done(); return; }
    const r = el.getBoundingClientRect();
    const pad = 5;
    const hole = root.querySelector('.ob-hole');
    hole.dataset.obStep = String(step + 1);
    hole.dataset.obTarget = s.target;
    hole.style.left = (r.left - pad) + 'px';
    hole.style.top = (r.top - pad) + 'px';
    hole.style.width = (r.width + pad * 2) + 'px';
    hole.style.height = (r.height + pad * 2) + 'px';
    PageRuntime.patch(card, '<div class="ob-step">' + (step + 1) + ' / ' + STEPS.length + '</div>' +
      '<b class="ob-title">' + esc(s.title()) + '</b>' +
      '<p class="ob-desc">' + esc(s.desc()) + '</p>' +
      '<div class="ob-foot"><button type="button" class="ob-skip">' + esc(L2('跳过', 'Skip')) + '</button>' +
      '<span class="ob-dots">' + STEPS.map((_, i) => '<i class="' + (i === step ? 'on' : '') + '"></i>').join('') + '</span>' +
      '<button type="button" class="ob-next">' + esc(step === STEPS.length - 1 ? L2('完成', 'Done') : L2('下一步', 'Next')) + '</button></div>');
    card.querySelector('.ob-skip').onclick = done;
    card.querySelector('.ob-next').onclick = () => { if (step >= STEPS.length - 1) done(); else { step++; render(); } };
    /* 气泡定位：侧栏目标放在高亮右侧，其余优先下方、空间不够放上方 */
    const cardW = card.offsetWidth || 280;
    const cardH = card.offsetHeight || 170;
    let left, top;
    if (r.right < Math.min(340, window.innerWidth * 0.5) && r.left < window.innerWidth * 0.45) {
      left = Math.min(r.right + pad + 14, window.innerWidth - cardW - 12);
      top = Math.max(12, Math.min(r.top + r.height / 2 - cardH / 2, window.innerHeight - cardH - 12));
    } else {
      left = r.left + r.width / 2 - cardW / 2;
      left = Math.max(12, Math.min(window.innerWidth - cardW - 12, left));
      top = r.bottom + pad + 10;
      if (top + cardH + 12 > window.innerHeight) top = Math.max(12, r.top - cardH - pad - 10);
    }
    card.style.left = left + 'px';
    card.style.top = top + 'px';
  }
  function open() {
    if (root) return;
    /* 展示过即记住：即使用户未走完就刷新，也不会每次进入都自动弹引导 */
    try { localStorage.setItem(KEY, '1'); } catch (e) { /* ignore */ }
    root = document.createElement('div');
    root.className = 'ob-root';
    PageRuntime.patch(root, '<div class="ob-hole"></div><div class="ob-card"></div>');
    document.body.appendChild(root);
    root.querySelector('.ob-hole').onclick = (e) => { /* 点高亮区不关闭，继续引导 */ e.stopPropagation(); };
    step = 0;
    render();
  }
  window.addEventListener('resize', () => { if (root) render(); });
  function maybeStart() {
    const force = /[?&]onboard=1\b/.test(window.location.search);
    if (force) {
      /* 一次性强制：立即从地址栏移除 onboard=1，避免刷新时反复弹出 */
      try {
        const u = new URL(window.location.href);
        u.searchParams.delete('onboard');
        history.replaceState(null, '', u.pathname + u.search + u.hash);
      } catch (e) { /* ignore */ }
      setTimeout(open, 600);
      return;
    }
    let seen = false;
    try { seen = localStorage.getItem(KEY) === '1'; } catch (e) { /* ignore */ }
    if (seen) return;
    setTimeout(open, 1200); /* 等页面与数据渲染稳定 */
  }
  window.__onboardingRerender = () => { if (root) render(); };
  window.resetOnboarding = () => { try { localStorage.removeItem(KEY); } catch (e) {} };
  /* 立即从第一步重开引导（免刷新），供「关于 → 重看新手引导」与控制台测试调用；
     不再清除 KEY，open() 会记住已展示，避免下次刷新又自动弹 */
  window.startOnboarding = () => {
    if (root) { root.remove(); root = null; }
    open();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', maybeStart);
  else maybeStart();
})();
