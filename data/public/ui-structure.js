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
      window.PageRuntime.patch(td, emptyHtml(txt), { source: 'ui-structure:empty', keepFocus: false });
      td.classList.add('ui-empty-cell');
    });
  }

  /* ---------- C) KPI 口径标 ---------- */
  /* 当前数据源：live=真实 RouterOS / demo=演示 / 其它=离线或未连接。
     优先读 app.js 暴露的 __rosMode，读不到时保持中性，绝不默认 DEMO。 */
  function modeLabel() {
    const m = (typeof window.__rosMode === 'string' ? window.__rosMode : '').toLowerCase();
    if (m === 'live') return '当前设备实时数据 · LIVE';
    if (m === 'demo') return '当前设备快照';
    if (m === 'offline' || m === 'reconnect' || m === 'connecting') return '设备离线 / 连接中';
    return '当前设备快照';
  }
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
      [/路由表|routes$/, '/ip/route'],
      [/默认路由|default routes|活动默认路由/, '/ip/route'],
      [/下一跳|next hops/, '/ip/route'],
      [/过滤规则|filter rules/, '/ip/firewall/filter'],
      [/nat ?规则|nat rules/, '/ip/firewall/nat'],
      [/连接跟踪|connection tracking/, '/ip/firewall/connection'],
      [/活跃连接|active connection/, '/ip/firewall/connection'],
      [/ipv4 ?\/ ?ipv6|ipv4|ipv6/, '/ip/firewall/connection'],
      [/接入点|access points|无线客户端|wireless clients|平均信号|协商速率/, '/interface/wireless'],
      [/隧道接口|tunnels|对端|peers/, '/interface/wireguard'],
      [/采样数据|sample data|峰值速率|peak rate/, '本地采样 · 非 RouterOS'],
      [/api ?令牌|api token/, '本地配置'],
      [/^用户|users$|账户|accounts|管理员|administrators|用户组|groups/, '/user'],
      [/总速率|total rate/, '/interface · traffic'],
      [/测速主机|speed test/, '/tool/speed-test'],
      [/拓扑设备|拓扑|topology|链路总数/, '拓扑发现'],
      [/dhcp ?在线/, '/ip/dhcp-server/lease'],
      [/设备总数|devices|系统版本|routeros|可用更新|updates|配置备份|backups/, '设备管理'],
      [/近 1 小时|last hour|错误|errors|警告|warnings|缓冲区|buffer/, '本地日志'],
      [/今日登录|logins today/, '本地会话'],
      [/已启用|enabled|动态条目|dynamic/, '当前列表统计']
    ];
    for (const [re, src] of map) { if (re.test(t)) return src; }
    /* 未匹配到具体路径：按真实运行模式给口径，不再写死 DEMO */
    return modeLabel();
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
      badge.setAttribute('data-title', title);
      badge.setAttribute('data-src', src);
      badge.setAttribute('aria-label', '数据来源：' + src);
      badge.textContent = 'ⓘ';
      top.appendChild(badge);
      card.dataset.kpiSrcDone = '1';
    });
  }

  /* ---------- C2) KPI 口径浮层：替代原生 title，hover 立即显示、可截图 ----------
     原生 title 需悬停 1~2s 且录屏/截图或某些浏览器设置下不弹，
     改为挂在 body 的浮层 + 捕获阶段委托，稳定即时；不受卡片 overflow 影响。 */
  let tipEl = null;
  function ensureTip() {
    if (tipEl) return tipEl;
    tipEl = document.createElement('div');
    tipEl.className = 'kpi-tip';
    tipEl.setAttribute('role', 'tooltip');
    document.body.appendChild(tipEl);
    return tipEl;
  }
  function showTip(badge) {
    const tip = ensureTip();
    /* hover 时实时计算：数据源模式可能在卡片装饰后才由 snapshot 帧确定 */
    const src = badge.hasAttribute('data-title')
      ? sourceOf(badge.getAttribute('data-title'))
      : (badge.getAttribute('data-src') || modeLabel());
    badge.setAttribute('data-src', src);
    badge.setAttribute('aria-label', '数据来源：' + src);
    tip.textContent = '数据来源 · ' + src;
    tip.classList.add('on');
    const r = badge.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - tw - 8));
    let top = r.top - th - 8;
    let below = false;
    if (top < 8) { top = r.bottom + 8; below = true; }
    tip.classList.toggle('below', below);
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }
  function hideTip() { if (tipEl) tipEl.classList.remove('on'); }
  document.addEventListener('mouseover', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('.kpi-src') : null;
    if (b) showTip(b);
  }, true);
  document.addEventListener('mouseout', (e) => {
    if (e.target && e.target.closest && e.target.closest('.kpi-src')) hideTip();
  }, true);
  window.addEventListener('scroll', hideTip, { passive: true });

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
  /* 同步增强：MutationObserver 回调必须在同一帧内完成装饰，
     否则 80ms 防抖会让"裸状态"（纯文本暂无数据/无ⓘ角标）先绘制一帧，
     再由 tune 补上富状态，肉眼看到闪烁。装饰函数幂等（dataset 标记），
     自身产生的 DOM 变更会被同一 observer 再次捕获，但第二次全部跳过，不会死循环。
     仅 resize 保留轻量防抖（高频且非重建场景）。 */
  function schedule() {
    tune();
  }
  function scheduleResize() {
    clearTimeout(timer);
    timer = setTimeout(tune, 80);
  }

  function observe() {
    const c = document.getElementById('content');
    if (!c) { setTimeout(observe, 200); return; }
    window.PageRuntime.onPatch(schedule);
    window.addEventListener('resize', scheduleResize, { passive: true });
    schedule();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observe);
  else observe();

  window.tuneUiStructure = tune;
})();
