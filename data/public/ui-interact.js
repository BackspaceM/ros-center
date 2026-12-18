'use strict';
/* ============================================================
   UI Interact · 行内交互增强（全局，纯前端）
   - D) 地址胶囊点击复制：IP / MAC / WG 地址点一下即复制，轻提示
       * 在 document 捕获阶段委托，命中胶囊即 stopPropagation，
         阻止冒泡到各页 #content 的整行点击编辑逻辑（点击/编辑不冲突）
       * 胶囊外的行内其它区域点击仍照常触发编辑
   - E) 表头点击排序：当前页内按列升/降排序，箭头指示当前列
       * 同样捕获阶段委托；表头无 data-act，不与任何编辑冲突
       * 序号列（#）与空操作列跳过；骨架行/空状态行不参与
   - F) 滚动位置保持：各页每 6~8 秒静默重绘整块替换 innerHTML，会丢失
       scrollTop（滚动时弹回顶部）并让排序箭头短暂消失。
       * scroll 事件按「页面+面板+表头+行数」签名实时记录 scrollTop
       * MutationObserver 检测到重绘后立即恢复 scrollTop 并同步补回排序箭头
       * 同时暴露 window.__uiScrollAt，供各页 safePaint 在滚动中跳过重绘
   - 通过 MutationObserver 监听 #content，幂等装饰（无防抖空窗）
   ============================================================ */
(function () {
  let timer = 0;
  let applying = false;
  const COPY_SEL = '.iv-ip, .dh-lease-ip, .dh-mac-pill, .iv-mac, .wv-addr';
  const scrollMemo = Object.create(null);

  function toast(msg, kind) {
    try {
      if (window.UI && typeof window.UI.toast === 'function') { window.UI.toast(msg, kind || 'ok'); return; }
    } catch (e) { /* ignore */ }
  }
  function copyText(text, tip) {
    const done = () => toast(tip || ('已复制 ' + text), 'ok');
    const fb = () => {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', '');
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败', 'err'); }
      ta.remove();
    };
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done).catch(fb);
    else fb();
  }

  /* ---------- 装饰：给可复制胶囊加提示，给表头加排序能力 ---------- */
  function decorateCopy(c) {
    c.querySelectorAll(COPY_SEL).forEach((el) => {
      if (el.dataset.uiCopyDone) return;
      el.dataset.uiCopyDone = '1';
      el.classList.add('ui-copyable');
      if (!el.getAttribute('title')) el.setAttribute('title', '点击复制');
    });
  }
  function makeInd(th) {
    let ind = th.querySelector('.ui-sort-ind');
    if (!ind) {
      ind = document.createElement('i');
      ind.className = 'ui-sort-ind';
      ind.textContent = '↕';
      th.appendChild(ind);
    }
    return ind;
  }
  function decorateSort(c) {
    c.querySelectorAll('table.dt').forEach((tbl) => {
      const thead = tbl.querySelector('thead tr');
      if (!thead) return;
      const ths = thead.querySelectorAll('th');
      ths.forEach((th, idx) => {
        const label = (th.textContent || '').trim();
        const isAction = !label || label === '#' || th.querySelector('[data-act]');
        th.classList.toggle('ui-sortable', !isAction);
        th.dataset.uiSortIdx = String(idx);
        if (!isAction) makeInd(th);
      });
    });
  }
  /* ---------- F) 滚动位置保持 ---------- */
  function scrollKey(el) {
    const c = document.getElementById('content');
    const pg = (c && c.className || '').split(/\s+/).filter((x) => /^pg-/.test(x))[0] || '';
    const panel = el.closest('.tab-panel,[data-panel],[data-topo-panel]');
    const pn = panel ? (panel.getAttribute('data-panel') || panel.getAttribute('data-topo-panel') || '') : '';
    const th = el.querySelector('thead tr th');
    const hd = th ? (th.textContent || '').trim().slice(0, 12) : '';
    const n = el.querySelectorAll('tbody tr').length;
    return pg + '|' + pn + '|' + hd + '|' + n;
  }
  function rememberScroll(e) {
    const t = e.target;
    if (!(t instanceof Element)) return;
    const el = t.closest ? t.closest('.ui-scroll-table') : null;
    if (!el) return;
    try { scrollMemo[scrollKey(el)] = el.scrollTop; } catch (err) { /* ignore */ }
    window.__uiScrollAt = Date.now();
  }
  function restoreScroll(c) {
    c.querySelectorAll('.ui-scroll-table').forEach((el) => {
      const key = scrollKey(el);
      const saved = scrollMemo[key];
      if (typeof saved === 'number' && saved > 0 && Math.abs(el.scrollTop - saved) > 1) {
        try { el.scrollTop = saved; } catch (err) { /* ignore */ }
      }
    });
  }
  function tune() {
    if (applying) return;
    applying = true;
    try {
      const c = document.getElementById('content');
      if (!c) return;
      decorateCopy(c);
      decorateSort(c);
      restoreScroll(c);
    } finally { applying = false; }
  }
  function schedule() { clearTimeout(timer); timer = setTimeout(tune, 40); }

  /* ---------- 捕获阶段委托：复制 + 排序，与编辑隔离 ---------- */
  function onCapture(e) {
    if (e.defaultPrevented) return;
    const t = e.target;
    if (!(t instanceof Element)) return;

    /* D) 地址胶囊复制：命中即拦截，绝不让事件冒泡到整行编辑 */
    const addr = t.closest(COPY_SEL);
    if (addr) {
      const text = (addr.textContent || '').replace(/\s+/g, '').trim();
      if (text && text !== '—') {
        e.preventDefault();
        e.stopPropagation();
        copyText(text, '已复制 ' + text);
      }
      return;
    }

    /* E) 表头排序：捕获阶段拦截，表头本无编辑行为，双重保险 */
    const th = t.closest('table.dt thead th.ui-sortable');
    if (th) {
      const tbl = th.closest('table.dt');
      const tbody = tbl && tbl.querySelector('tbody');
      if (!tbody) return;
      const idx = parseInt(th.dataset.uiSortIdx || '0', 10);
      const rows = Array.prototype.slice.call(tbody.querySelectorAll('tr')).filter((tr) =>
        !tr.classList.contains('sk-row') && !tr.querySelector('td[colspan]'));
      if (rows.length < 2) return;
      e.preventDefault();
      e.stopPropagation();

      const st = tbl.__uiSort || (tbl.__uiSort = { idx: -1, dir: 1 });
      if (st.idx === idx) st.dir = -st.dir; else { st.idx = idx; st.dir = 1; }
      const key = (tr) => {
        const td = tr.children[idx];
        return td ? (td.textContent || '').trim() : '';
      };
      const parse = (v) => {
        const s = String(v).replace(/,/g, '').trim();
        return /^-?\d+(\.\d+)?$/.test(s) ? { n: parseFloat(s) } : { s: s.toLowerCase() };
      };
      rows.sort((a, b) => {
        const ka = parse(key(a)), kb = parse(key(b));
        let r;
        if ('n' in ka && 'n' in kb) r = ka.n - kb.n;
        else if ('n' in ka) r = -1;
        else if ('n' in kb) r = 1;
        else r = String(ka.s).localeCompare(String(kb.s), 'zh-CN');
        return r * st.dir;
      });
      rows.forEach((tr) => tbody.appendChild(tr));

      tbl.querySelectorAll('thead th').forEach((h) => {
        const ind = h.querySelector('.ui-sort-ind');
        if (ind) ind.textContent = (h === th) ? (st.dir > 0 ? '↑' : '↓') : '↕';
        h.classList.toggle('sorted', h === th);
      });
    }
  }

  function observe() {
    const c = document.getElementById('content');
    if (!c) { setTimeout(observe, 200); return; }
    /* 重绘后立即（微任务内）恢复滚动位置与排序箭头，无防抖空窗；applying 守卫防重入 */
    new MutationObserver(() => tune()).observe(c, { childList: true, subtree: true });
    /* scroll 不冒泡，用捕获阶段记录；passive 不阻塞滚动 */
    document.addEventListener('scroll', rememberScroll, { capture: true, passive: true });
    document.addEventListener('click', onCapture, true);
    window.addEventListener('resize', schedule, { passive: true });
    schedule();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observe);
  else observe();

  /* 各页自动刷新调度器调用：用户正在滚动时推迟本次重绘，避免 DOM 重建卡顿；
     但距上次刷新超过 20s 则强制刷新一次，保证数据不会长期不更新。 */
  window.__uiLastRefreshAt = 0;
  window.__uiShouldDeferRefresh = function () {
    var now = Date.now();
    var sinceScroll = now - (window.__uiScrollAt || 0);
    var sinceRefresh = now - (window.__uiLastRefreshAt || 0);
    if (sinceScroll < 2000 && sinceRefresh < 20000) return true;
    window.__uiLastRefreshAt = now;
    return false;
  };

  window.tuneUiInteract = tune;
})();
