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
   - 通过 MutationObserver 监听 #content，防抖后幂等装饰
   ============================================================ */
(function () {
  let timer = 0;
  const COPY_SEL = '.iv-ip, .dh-lease-ip, .dh-mac-pill, .iv-mac, .wv-addr';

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
  function tune() {
    const c = document.getElementById('content');
    if (!c) return;
    decorateCopy(c);
    decorateSort(c);
  }
  function schedule() { clearTimeout(timer); timer = setTimeout(tune, 90); }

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
    new MutationObserver(schedule).observe(c, { childList: true, subtree: true });
    document.addEventListener('click', onCapture, true);
    window.addEventListener('resize', schedule, { passive: true });
    schedule();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observe);
  else observe();

  window.tuneUiInteract = tune;
})();
