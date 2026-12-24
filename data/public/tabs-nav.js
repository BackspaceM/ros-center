/* ============================================================
   全站通用滑块导航增强
   自动扫描 .panel-tabs：仅当分类栏横向溢出时才补左右箭头与「全部 N 类」下拉；
   能全部显示时控件隐藏、滑块铺满整行，滑块本体样式与切换逻辑完全不变。
   ============================================================ */
(function () {
  if (window.__tabsNavInstalled) return;
  window.__tabsNavInstalled = true;
  const L = (zh, en) => (typeof window.L === 'function' ? window.L(zh, en) : zh);

  function tabKey(b) { return b.dataset.tab || b.dataset.topoTab || ''; }
  /* 页面切标签会整页重绘并重建 .panel-tabs，浏览器不保留内部横向滚动位置；
     按标签序列记住 scrollLeft，重绘后原样恢复，选中项就不会被顶到最右/最左。 */
  const scrollMemo = new Map();
  function barKey(bar) {
    return Array.prototype.map.call(bar.querySelectorAll('.panel-tab'), tabKey).join('|');
  }

  function findBar(sec, scope) {
    return Array.prototype.find.call((scope || document).querySelectorAll('.panel-tabs'), (b) =>
      Array.prototype.some.call(b.querySelectorAll('.panel-tab'), (x) => tabKey(x) === sec));
  }

  /* 仅在选中项不在可视区内时，无动画做最小幅度滚动让它完整显示；
     已在可视区内则完全不动，避免选中后左右晃动。 */
  function jumpToTab(sec, preferBar) {
    if (!sec) return;
    const scope = document.querySelector('.ui-v2 .content') || document;
    const bar = preferBar && preferBar.isConnected ? preferBar : (findBar(sec, scope) || findBar(sec, document));
    if (!bar) return;
    const on = Array.prototype.find.call(bar.querySelectorAll('.panel-tab'), (x) => tabKey(x) === sec);
    if (!on || bar.scrollWidth <= bar.clientWidth + 4) return;
    const br = bar.getBoundingClientRect(), or = on.getBoundingClientRect();
    let target = bar.scrollLeft;
    if (or.left < br.left + 2) target -= (br.left + 2 - or.left);
    else if (or.right > br.right - 2) target += (or.right - (br.right - 2));
    const max = bar.scrollWidth - bar.clientWidth;
    target = Math.max(0, Math.min(max, target));
    if (Math.abs(target - bar.scrollLeft) < 1) return;
    bar.style.scrollBehavior = 'auto';
    bar.scrollLeft = target;
    scrollMemo.set(barKey(bar), target);
    requestAnimationFrame(() => { if (bar.isConnected) bar.style.scrollBehavior = ''; });
  }

  function wrap(bar) {
    const buttons = Array.prototype.slice.call(bar.querySelectorAll('.panel-tab'));
    if (buttons.length < 2) return;
    const key = barKey(bar);

    const wrap = document.createElement('div');
    wrap.className = 'tabs-nav';
    bar.parentNode.insertBefore(wrap, bar);
    wrap.appendChild(bar);

    const prev = document.createElement('button');
    prev.type = 'button'; prev.className = 'tabs-nav-btn'; prev.textContent = '‹';
    prev.title = L('向左滚动', 'Scroll left'); prev.setAttribute('aria-label', prev.title);
    const next = document.createElement('button');
    next.type = 'button'; next.className = 'tabs-nav-btn'; next.textContent = '›';
    next.title = L('向右滚动', 'Scroll right'); next.setAttribute('aria-label', next.title);
    const all = document.createElement('button');
    all.type = 'button'; all.className = 'tabs-nav-all';
    all.title = L('快速跳转到任意分类', 'Jump to any category');
    wrap.insertBefore(prev, bar);
    wrap.appendChild(next);
    wrap.appendChild(all);

    /* 溢出判定不隐藏控件、不改布局：比较滑块内容总宽与「滑块铺满整行」的可用宽度。
       临时隐藏控件会让滑块变宽、浏览器钳小 scrollLeft，导致最后一项永远滚不到。 */
    const needNav = () => {
      const cs = getComputedStyle(wrap);
      const avail = wrap.clientWidth - parseFloat(cs.paddingLeft || 0) - parseFloat(cs.paddingRight || 0);
      return bar.scrollWidth > avail + 4;
    };
    const update = () => {
      const list = bar.querySelectorAll('.panel-tab');
      const label = L('全部 ' + list.length + ' 类', 'All ' + list.length);
      if (all.textContent !== label) all.textContent = label;
      const need = needNav();
      wrap.classList.toggle('is-overflow', need);
      prev.hidden = !need || bar.scrollLeft <= 2;
      next.hidden = !need || bar.scrollLeft + bar.clientWidth >= bar.scrollWidth - 20;
      all.hidden = !need;
    };
    bar.__tabsNavUpdate = update;
    const step = () => Math.max(220, Math.round(bar.clientWidth * 0.7));
    prev.onclick = () => bar.scrollBy({ left: -step(), behavior: 'smooth' });
    next.onclick = () => bar.scrollBy({ left: step(), behavior: 'smooth' });
    all.onclick = () => {
      const u = window.UI; if (!u || !u.openMenu) return;
      const items = Array.prototype.slice.call(bar.querySelectorAll('.panel-tab')).map((b) => {
        const cnt = b.querySelector('.pt-count');
        const titleNode = Array.prototype.find.call(b.childNodes, (n) => n.nodeType === 3);
        const t = tabKey(b);
        return {
          label: (titleNode ? titleNode.textContent : b.textContent).trim(),
          badge: cnt ? cnt.textContent.trim() : '',
          current: b.classList.contains('on'),
          action: () => {
            if (typeof b.click === 'function') b.click();
            /* 切换通常整页重绘，待新滑块就位后做最小幅度可见性校准 */
            jumpToTab(t);
            setTimeout(() => jumpToTab(t), 80);
          },
        };
      });
      u.openMenu(all, items, { followPointer: false, alignLeft: false });
    };
    bar.addEventListener('scroll', () => {
      scrollMemo.set(key, bar.scrollLeft);
      update();
    }, { passive: true });
    bar.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if ((bar.scrollLeft <= 1 && e.deltaY < 0) ||
          (bar.scrollLeft + bar.clientWidth >= bar.scrollWidth - 1 && e.deltaY > 0)) return;
      e.preventDefault(); e.stopPropagation();
      bar.style.scrollBehavior = 'auto';
      bar.scrollLeft += e.deltaY;
      requestAnimationFrame(() => { if (bar.isConnected) bar.style.scrollBehavior = ''; });
    }, { passive: false });
    /* 等外壳与箭头占位都就位后再恢复 scrollLeft，避免被更宽的临时布局钳成 0 */
    const saved = scrollMemo.get(key);
    if (saved != null) bar.scrollLeft = saved;
    update();
    /* 重绘后保持当前选中分类在可视区，不跳回首个 */
    const on = bar.querySelector('.panel-tab.on');
    if (on) jumpToTab(tabKey(on), bar);
  }

  /* 顶部 hub tab 栏：只做最小可见性校准，由本组件独占滚动，页面不再自行居中 */
  function alignHubTabs() {
    const inner = document.querySelector('.hub-tabs-inner');
    if (!inner || inner.scrollWidth <= inner.clientWidth + 4) return;
    const on = inner.querySelector('.hub-tab.active');
    if (!on) return;
    const ir = inner.getBoundingClientRect(), or = on.getBoundingClientRect();
    let target = inner.scrollLeft;
    if (or.left < ir.left + 2) target -= (ir.left + 2 - or.left);
    else if (or.right > ir.right - 2) target += (or.right - (ir.right - 2));
    target = Math.max(0, Math.min(inner.scrollWidth - inner.clientWidth, target));
    if (Math.abs(target - inner.scrollLeft) < 1) return;
    inner.style.scrollBehavior = 'auto';
    inner.scrollLeft = target;
    requestAnimationFrame(() => { if (inner.isConnected) inner.style.scrollBehavior = ''; });
  }

  function enhance() {
    const scope = document.querySelector('.ui-v2 .content') || document.body;
    if (!scope) return;
    Array.prototype.slice.call(scope.querySelectorAll('.panel-tabs')).forEach((bar) => {
      const parent = bar.parentElement;
      if (parent && parent.classList.contains('tabs-nav')) {
        if (typeof bar.__tabsNavUpdate === 'function') { bar.__tabsNavUpdate(); return; }
        /* 页面只重建了滑块节点、外壳仍在：拆掉旧外壳后重新包装 */
        parent.parentNode.insertBefore(bar, parent);
        parent.remove();
      }
      wrap(bar);
    });
    alignHubTabs();
  }

  window.TabsNav = { enhance: enhance, jumpToTab: jumpToTab };

  const start = () => {
    enhance();
    window.PageRuntime.onPatch(enhance, { priority: -10 });
    let rt;
    window.addEventListener('resize', () => {
      clearTimeout(rt);
      rt = setTimeout(enhance, 120);
    }, { passive: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
