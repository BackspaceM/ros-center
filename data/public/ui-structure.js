'use strict';
/* ============================================================
   UI Structure · 结构性体验增强（全局，纯前端）
   - A) 宽表横向滚动提示：仅当 .table-scroll 真实溢出时显示
        「⇆ 左右滚动查看全部列」，滚动后淡出、回到最左恢复
   - B) 空表状态：纯文本「暂无数据/No data」升级为
        图标 + 主标题 + 副提示（不引入弹窗/交互）
   - C) KPI 口径标：.card.kpi 顶部加 ⓘ，hover 显示数据来源路径
   - 通过 MutationObserver 监听 #content，防抖后统一处理，幂等
   ============================================================ */
(function () {
  let timer = 0;

  /* ---------- B) 空状态 ---------- */
  function emptyHtml(zh) {
    const isIfaces = /接口|interfaces/i.test(zh);
    const title = zh || '暂无数据';
    const sub = isIfaces ? '连接设备后自动出现' : '有数据后自动显示';
    return '<span class="ui-empty"><svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true">' +
      '<rect x="3" y="4" width="18" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
      '<path d="M3 9h18M8 4v5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
      '<circle cx="12" cy="14" r="2.2" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
      '</svg><b>' + title + '</b><small>' + sub + '</small></span>';
  }
  const EMPTY_RE = /^(暂无数据|暂无接口|No data|No interfaces|暂无条目)$/;
  function decorateEmpty(c) {
    c.querySelectorAll('.dt tbody tr td[colspan]').forEach((td) => {
      if (td.dataset.uiEmptyDone) return;
      const tr = td.parentElement;
      if (tr && tr.classList.contains('sk-row')) return;      /* 骨架屏跳过 */
      const txt = (td.textContent || '').trim();
      if (!EMPTY_RE.test(txt)) return;
      if (!/text-align:\s*center/.test(td.getAttribute('style') || '')) return;
      td.dataset.uiEmptyDone = '1';
      td.innerHTML = emptyHtml(txt);
      td.classList.add('ui-empty-cell');
    });
  }

  /* ---------- C) KPI 口径标 ---------- */
  function sourceOf(title) {
    const t = String(title || '').toLowerCase();
    const map = [
      [/设备标识|identity/, '/system/identity'],
      [/系统时间|system time/, '/system/clock'],
      [/ntp|时钟同步/, '/system/ntp/client'],
      [/系统服务|services/, '/ip/service'],
      [/dhcp ?租约|dhcp lease/, '/ip/dhcp-server/lease'],
      [/地址池|pool usage/, '/ip/pool'],
      [/dns ?缓存|dns cache/, '/ip/dns · cache'],
      [/dhcp ?服务器|dhcp server/, '/ip/dhcp-server'],
      [/接口总数|interfaces$/, '/interface'],
      [/实时速率|live rate/, '/interface · 实时计数'],
      [/累计流量|total traffic/, '/interface · traffic'],
      [/ip ?地址|ip addresses/, '/ip/address'],
      [/采样数据|sample data/, '本地采样 · 非 RouterOS'],
      [/api ?令牌|api token/, '本地配置'],
      [/^用户|users$/, '/user'],
      [/活跃连接|active connection/, '/ip/firewall/connection'],
      [/ipv4|ipv6/, '/ip/firewall/connection'],
      [/总速率|total rate/, '/interface · traffic'],
      [/测速主机|speed test/, '/tool/speed-test'],
      [/拓扑设备|拓扑|topology/, '拓扑发现'],
      [/链路/, '拓扑发现'],
      [/数据来源/, 'DEMO / LIVE 数据源'],
      [/已启用|enabled|动态条目|dynamic/, '当前列表统计']
    ];
    for (const [re, src] of map) { if (re.test(t)) return src; }
    return '当前设备快照 / DEMO 数据';
  }
  function decorateKpi(c) {
    c.querySelectorAll('.card.kpi').forEach((card) => {
      if (card.dataset.kpiSrcDone) return;
      const top = card.querySelector('.kpi-top');
      if (!top) return;
      const title = (top.textContent || '').trim();
      const src = sourceOf(title);
      const badge = document.createElement('span');
      badge.className = 'kpi-src';
      badge.setAttribute('title', '数据来源：' + src);
      badge.setAttribute('aria-label', '数据来源：' + src);
      badge.textContent = 'ⓘ';
      top.appendChild(badge);
      card.dataset.kpiSrcDone = '1';
    });
  }

  /* ---------- A) 横向滚动提示 ---------- */
  function placeHint(ts) {
    const hint = ts.__tscHint;
    if (!hint) return;
    const parent = ts.parentElement;
    if (!parent) return;
    hint.style.top = (ts.offsetTop + ts.offsetHeight - 30) + 'px';
  }
  function decorateScroll(c) {
    c.querySelectorAll('.table-scroll').forEach((ts) => {
      const overflow = ts.scrollWidth > ts.clientWidth + 8;
      if (!overflow) {
        if (ts.__tscHint) ts.__tscHint.classList.add('gone');
        ts.classList.remove('tsc-sticky');
        return;
      }
      if (!ts.__tscHint) {
        const parent = ts.parentElement;
        if (!parent) return;
        if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
        const hint = document.createElement('span');
        hint.className = 'tsc-hint';
        hint.textContent = '⇆ 左右滚动查看全部列';
        parent.insertBefore(hint, ts.nextSibling);
        ts.__tscHint = hint;
        ts.addEventListener('scroll', () => {
          hint.classList.toggle('gone', ts.scrollLeft <= 4);
        }, { passive: true });
      }
      /* 首列固定：仅表格模式（首列 td 无 data-label，排除卡片布局与空状态行）生效 */
      const firstTd = ts.querySelector('table.dt tbody tr td:first-child');
      const tableMode = firstTd && !firstTd.hasAttribute('data-label') && !firstTd.hasAttribute('colspan');
      ts.classList.toggle('tsc-sticky', !!tableMode);
      placeHint(ts);
      if (ts.__tscHint) ts.__tscHint.classList.toggle('gone', ts.scrollLeft > 4);
    });
  }

  function tune() {
    const c = document.getElementById('content');
    if (!c) return;
    decorateEmpty(c);
    decorateKpi(c);
    decorateScroll(c);
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(tune, 80);
  }

  function observe() {
    const c = document.getElementById('content');
    if (!c) { setTimeout(observe, 200); return; }
    new MutationObserver(schedule).observe(c, { childList: true, subtree: true });
    window.addEventListener('resize', schedule, { passive: true });
    schedule();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observe);
  else observe();

  window.tuneUiStructure = tune;
})();
