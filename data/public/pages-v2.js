/* ============================================================
   ROS Center · 非仪表盘页按设计稿结构重写
   虚拟页（流量统计/IP监控）完全重写接真实数据；
   配置表格页保留原 CRUD 事件，外层套设计稿 KPI + 主卡 + 侧栏结构。
   依赖：app.js 的 state/api/num/fmtBytes/fmtRate/fmtBytesRate/fmtTime/toast
   作用域样式来自 design.css（.ui-v2 .content.dash ...）
   ============================================================ */
(function () {
  'use strict';

  /* ---------- 基础工具 ---------- */
  function esc2(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function ic(id, cls) { return '<svg class="i' + (cls ? ' ' + cls : '') + '"><use href="#i-' + id + '"/></svg>'; }
  function n2(v, d) { const x = Number(v); return Number.isFinite(x) ? x : (d || 0); }
  function bytes(v) {
    let b = n2(v), i = 0; const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return { v: b.toFixed(b >= 100 ? 0 : b >= 10 ? 1 : 2), u: u[i] };
  }
  function rate(v) {
    let b = n2(v), i = 0; const u = ['bps', 'Kbps', 'Mbps', 'Gbps'];
    while (b >= 1000 && i < u.length - 1) { b /= 1000; i++; }
    return { v: b.toFixed(b >= 100 ? 0 : b >= 10 ? 1 : 2), u: u[i] };
  }
  function status(dot, text) {
    return '<span class="status">' + (dot ? '<span class="dot is-' + dot + '"></span>' : '') + esc2(text) + '</span>';
  }
  function kpiCard(o) {
    const ico = o.icon ? '<span class="kpi-ico ' + (o.color || 'blue') + '">' + ic(o.icon) + '</span>' : '';
    let main = '<div class="kpi-num">' + esc2(o.num) + (o.unit ? '<span class="u' + (o.pct ? ' pct' : '') + '">' + esc2(o.unit) + '</span>' : '') + '</div>';
    if (o.spark) main += o.spark;
    else if (o.state) main += status(o.state.dot, o.state.text);
    /* 变化标记：delta=同期百分比（带符号），deltaLabel=如「较昨日」。增长↑用强调色，下降↓用弱化色。 */
    const deltaHtml = (o.delta != null && o.delta !== '')
      ? '<span class="kpi-delta ' + (String(o.delta).trim().charAt(0) === '-' ? 'is-down' : 'is-up') + '">' +
        '<i></i>' + esc2(o.deltaLabel ? o.deltaLabel + ' ' : '') + esc2(o.delta) + '</span>' : '';
    const foot = (o.foot || []).map((x) => '<span>' + esc2(x) + '</span>').join('');
    return '<article class="card kpi"><div class="kpi-top">' + ico + esc2(o.label) + '</div>' +
      '<div class="kpi-main">' + main + '</div><div class="kpi-foot">' + deltaHtml + foot + '</div></article>';
  }
  function sparkSvg(vals, color) {
    vals = (vals || []).map((v) => n2(v));
    /* 点数不足时保持等高 SVG，避免月档只有1天数据时卡片变矮、下方卡片上移。
       单点画居中短线+圆点（表示有采样但不足以成趋势），零点留空占位。 */
    if (!vals.length) return '<svg class="spark' + (color ? ' ' + color : '') + '" viewBox="0 0 96 34" preserveAspectRatio="none" aria-hidden="true"></svg>';
    if (vals.length === 1) return '<svg class="spark' + (color ? ' ' + color : '') + '" viewBox="0 0 96 34" preserveAspectRatio="none" aria-hidden="true">' +
      '<line x1="30" y1="17" x2="66" y2="17" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" opacity="0.5"/>' +
      '<circle cx="48" cy="17" r="3" fill="currentColor"/></svg>';
    const max = Math.max.apply(null, vals) || 1, W = 96, H = 34;
    const d = vals.map((v, i) => 'L' + (3 + i * (W - 6) / (vals.length - 1)).toFixed(1) + ' ' + (H - 3 - (v / max) * (H - 8)).toFixed(1)).join(' ');
    return '<svg class="spark' + (color ? ' ' + color : '') + '" viewBox="0 0 96 34" preserveAspectRatio="none"><path d="' + d.replace(/^L/, 'M') + '" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>';
  }
  function areaSvg(series, gid) {
    const W = 900, H = 280, top = 16, bot = 256;
    series = series || [];
    if (!series.length) return '<svg class="area-chart" viewBox="0 0 900 280" preserveAspectRatio="none"><text x="450" y="140" text-anchor="middle" style="fill:var(--v2-faint);font-size:13px">等待采样数据…</text></svg>';
    const n = series.length;
    const max = Math.max(1, Math.max.apply(null, series.map((s) => n2(s.rx) + n2(s.tx))));
    const X = (i) => n <= 1 ? W / 2 : i * W / (n - 1);
    const Y = (v) => bot - (n2(v) / max) * (bot - top);
    const line = (k) => series.map((s, i) => (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(s[k]).toFixed(1)).join(' ');
    const area = (k) => n <= 1 ? '' : line(k) + ' L ' + W + ' ' + bot + ' L 0 ' + bot + ' Z';
    let peakI = 0;
    series.forEach((s, i) => { if (n2(s.rx) + n2(s.tx) > n2(series[peakI].rx) + n2(series[peakI].tx)) peakI = i; });
    const grid = [16, 76, 136, 196, 256].map((y) => '<line x1="0" y1="' + y + '" x2="900" y2="' + y + '" class="grid-line"/>').join('');
    const seriesData = esc2(JSON.stringify(series.map((s) => ({ label: s.label || '', rx: n2(s.rx), tx: n2(s.tx) }))));
    return '<svg class="area-chart" viewBox="0 0 900 280" preserveAspectRatio="none" role="img" aria-label="流量趋势图" data-series="' + seriesData + '">' +
      '<defs>' +
      '<linearGradient id="' + gid + 'd" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--v2-accent);stop-opacity:.20"/><stop offset="1" style="stop-color:var(--v2-accent);stop-opacity:0"/></linearGradient>' +
      '<linearGradient id="' + gid + 'u" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--v2-teal);stop-opacity:.15"/><stop offset="1" style="stop-color:var(--v2-teal);stop-opacity:0"/></linearGradient>' +
      '</defs>' + grid +
      '<path d="' + area('rx') + '" fill="url(#' + gid + 'd)"/>' +
      '<path d="' + area('tx') + '" fill="url(#' + gid + 'u)"/>' +
      '<path d="' + line('tx') + '" fill="none" style="stroke:var(--v2-teal)" stroke-width="1.7" vector-effect="non-scaling-stroke"/>' +
      '<path d="' + line('rx') + '" fill="none" style="stroke:var(--v2-accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>' +
      '<circle cx="' + X(peakI).toFixed(1) + '" cy="' + Y(n2(series[peakI].rx) + n2(series[peakI].tx)).toFixed(1) + '" r="4" style="fill:var(--v2-accent)" stroke="var(--v2-surface)" stroke-width="2" vector-effect="non-scaling-stroke"/>' +
      '</svg>';
  }
  function ifBadge(name) {
    const s = String(name || '');
    let k = 'eth', t = 'eth';
    if (/^bridge|^br/i.test(s)) { k = 'br'; t = 'br'; }
    else if (/ppp|pppoe/i.test(s)) { k = 'ppp'; t = 'ppp'; }
    else if (/^wg|wireguard/i.test(s)) { k = 'wg'; t = 'wg'; }
    else if (/^lo$/i.test(s)) { k = 'lo'; t = 'lo'; }
    else if (/vlan/i.test(s)) { k = 'vlan'; t = 'vlan'; }
    else if (/^wifi|^wlan/i.test(s)) { k = 'wifi'; t = 'wifi'; }
    return '<span class="if-badge ' + k + '">' + t + '</span>';
  }
  function shareBar(pct) {
    const p = Math.max(0, Math.min(100, n2(pct)));
    return '<div class="share"><span class="bar"><i style="width:' + p.toFixed(0) + '%"></i></span><span>' + p.toFixed(0) + '%</span></div>';
  }

  /* ============================================================
     流量统计页（完全重写，接 /api/usage 真实数据）
     ============================================================ */
  const RANGE_TABS = [
    ['day', () => L('天', 'Day'), 'today'],
    ['week', () => L('周', 'Week'), 'week'],
    ['month', () => L('月', 'Month'), 'month'],
    ['year', () => L('年', 'Year'), 'year'],
  ];
  let v2StatsTab = 'day';
  /* 流量统计页独立网口选择：与仪表盘 selectedIface、接口页 WAN 设置完全解耦。
     支持多选（多 WAN）：'__all__' = 全部接口；JSON 数组 = 多个接口的真实计数聚合。 */
  function statsIfaceKey() { return 'ros-stats-iface:' + (state.deviceId || 'default'); }
  function statsIfaceNames() {
    let v = '__all__';
    try { v = localStorage.getItem(statsIfaceKey()) || '__all__'; } catch (e) { /* ignore */ }
    if (v === '__all__') return [];
    if (v.charAt(0) === '[') {
      try { const a = JSON.parse(v); return Array.isArray(a) ? a.filter(Boolean).map(String) : []; }
      catch (e) { return []; }
    }
    return v ? [v] : []; /* 兼容旧版单选 */
  }
  function statsIfaceLabel() {
    const a = statsIfaceNames();
    if (!a.length) return L('全部接口', 'All interfaces');
    if (a.length === 1) return a[0];
    return L('已选 {n} 个接口', '{n} interfaces').replace('{n}', a.length);
  }
  function setStatsIface(names) {
    const arr = Array.isArray(names) ? names.filter(Boolean).map(String) : [];
    const v = arr.length ? JSON.stringify(arr) : '__all__';
    try { localStorage.setItem(statsIfaceKey(), v); } catch (e) { /* ignore */ }
    v2StatsKpiPending = true;
    /* 告诉后端按所选接口过滤真实计数；[] = 全部接口 */
    api('/api/usage', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interfaces: arr, range: state.usageRange }) })
      .then((r) => {
        if (state.section !== 'trafficStats') return;
        state.usageData = r;
        if (typeof renderTrafficStats === 'function') renderTrafficStats(); else paintTrafficStatsV2(r);
      })
      .catch(() => {});
  }
  function toggleStatsIface(name) {
    if (name === '__all__') return setStatsIface([]);
    const a = statsIfaceNames(), i = a.indexOf(String(name));
    if (i >= 0) a.splice(i, 1); else a.push(String(name));
    setStatsIface(a);
  }
  function openStatsIfaceMenu(btn) {
    const UIx = window.UI;
    if (!UIx || !UIx.openMenu) return;
    if (document.querySelector('.ui-menu[data-stats-iface="1"]')) { UIx.closeMenu(); return; }
    function show() {
      /* 切换后页面会重绘，必须重新取按钮，否则菜单会定位到已脱离 DOM 的旧按钮 */
      const anchor = document.getElementById('v2StatsIfaceBtn') || btn;
      const ifaces = (state.latest && state.latest.ifaces) || [];
      const picked = statsIfaceNames();
      const allOn = picked.length === 0;
      const items = [
        { label: L('全部接口', 'All interfaces'), checkSlot: true, checked: allOn, current: allOn, key: L('默认', 'Default'), keepOpen: true,
          action: () => { toggleStatsIface('__all__'); show(); } },
        ...ifaces.map((i) => {
          const name = String(i.name || '');
          const on = picked.indexOf(name) >= 0;
          return { label: name, checkSlot: true, checked: on, current: on, key: L('接口', 'Interface'), keepOpen: true,
            action: () => { toggleStatsIface(name); show(); } };
        }),
      ];
      UIx.openMenu(anchor, items, {
        alignLeft: true,
        head: '<div class="ui-menu-head"><b>' + esc2(L('选择网口（可多选）', 'Select interfaces (multi)')) + '</b><small>' + esc2(L('仅影响流量统计卡片', 'Affects traffic cards only')) + '</small></div>',
        onMount: (menu) => { menu.dataset.statsIface = '1'; },
      });
    }
    show();
  }
  /* KPI 只在首次拿到数据 / 切换时间范围时刷新一次，不随每 2 秒的统计轮询跳动 */
  let v2StatsKpiPending = true;
  /* 延迟求值：语言切换后重绘时取到当前语言的文案 */
  function rangeKpiLabels() {
    if (v2StatsTab === 'week') return [L('本周总流量', 'Week total'), L('本周下行', 'Weekly download'), L('本周上行', 'Weekly upload')];
    if (v2StatsTab === 'month') return [L('本月总流量', 'Month total'), L('本月下行', 'Monthly download'), L('本月上行', 'Monthly upload')];
    if (v2StatsTab === 'year') return [L('本年总流量', 'Year total'), L('本年下行', 'Yearly download'), L('本年上行', 'Yearly upload')];
    return [L('今日总流量', 'Today total'), L('今日下行', 'Today download'), L('今日上行', 'Today upload')];
  }
  function pctChange(cur, prev) {
    if (!prev) return cur ? '+100%' : '0%';
    const p = ((cur - prev) / prev) * 100;
    return (p >= 0 ? '+' : '') + p.toFixed(1) + '%';
  }
  /* 对比文案随档位变化：今日较昨日、本周较上周、本月较上月、本年较去年。 */
  function compareLabel(range) {
    if (range === 'week') return L('较上周', 'vs last week');
    if (range === 'month') return L('较上月', 'vs last month');
    if (range === 'year') return L('较去年', 'vs last year');
    return L('较昨日', 'vs yesterday');
  }
  function statsKpis(d) {
    const range = ['today','week','month','year','total'].indexOf(state.usageRange) >= 0 ? state.usageRange : 'today';
    const v = (d && d[range]) || { rx: 0, tx: 0 };
    const totalB = n2(v.rx) + n2(v.tx);
    const total = bytes(totalB), rx = bytes(v.rx), tx = bytes(v.tx);
    const series = (d && d.series && d.series[range]) || [];
    /* 峰值速率：后端从采样库的真实瞬时 bps 按范围计算，不再用「日流量÷86400」的日均值冒充峰值 */
    const peaks = (d && d.peaks) || {};
    const peak = peaks[range] || (d && d.peak) || { rx: 0, tx: 0, total: 0, at: 0 };
    /* 同期对比：优先用后端按档位返回的 compare（昨日/上周/上月/去年同一时段），
       旧接口无 compare 时回退到 yesterday（仅今日档准确）。 */
    const cmp = (d && d.compare && d.compare[range]) || (range === 'today' ? (d && d.yesterday) : null) || { rx: 0, tx: 0 };
    const yTotal = n2(cmp.rx) + n2(cmp.tx);
    const cmpText = yTotal > 0 ? pctChange(totalB, yTotal) : '—';
    const kpiLabels = rangeKpiLabels();
    const rxPct = totalB > 0 ? (n2(v.rx) / totalB * 100).toFixed(1) : '0.0';
    const txPct = totalB > 0 ? (n2(v.tx) / totalB * 100).toFixed(1) : '0.0';
    const peakBps = n2(peak.total);
    const peakTime = peak.at
      ? new Date(peak.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : '—';
    const peakR = rate(peakBps);
    /* 区间均速：累计字节 ÷ 自然周期总秒数（今日86400 / 本周604800 / 本月86400×当月天数 / 本年86400×当年天数）。
       峰值不走这里，峰值是后端从采样库取的真实瞬时最高速率。 */
    const nowD = new Date();
    const daysInMonth = new Date(nowD.getFullYear(), nowD.getMonth() + 1, 0).getDate();
    const yearStartD = new Date(nowD.getFullYear(), 0, 1);
    const daysInYear = Math.round((new Date(nowD.getFullYear(), 11, 31) - yearStartD) / 86400000) + 1;
    const spanSec = {
      today: 86400, week: 7 * 86400,
      month: daysInMonth * 86400, year: daysInYear * 86400, total: 0
    }[range] || 86400;
    const avg = (bytesVal) => rate(spanSec > 0 ? n2(bytesVal) * 8 / spanSec : 0);
    const avgR = avg(n2(v.rx)), avgT = avg(n2(v.tx));
    const vsY = compareLabel(range), share = L('占', 'Share');
    return [
      kpiCard({ label: kpiLabels[0], icon: 'chart', color: 'blue', num: total.v, unit: total.u,
        state: { dot: d && d.dataReal ? 'green' : 'amber', text: d && d.dataReal ? L('正常', 'OK') : L('演示', 'Demo') },
        delta: yTotal > 0 ? cmpText : null, deltaLabel: vsY,
        foot: [statsIfaceLabel()] }),
      kpiCard({ label: kpiLabels[1], icon: 'down', color: 'teal', num: rx.v, unit: rx.u,
        spark: sparkSvg(series.map((s) => s.rx), 'teal'), foot: [share + ' ' + rxPct + '%', L('均速', 'Avg') + ' ' + avgR.v + ' ' + avgR.u] }),
      kpiCard({ label: kpiLabels[2], icon: 'up', color: 'violet', num: tx.v, unit: tx.u,
        spark: sparkSvg(series.map((s) => s.tx), 'violet'), foot: [share + ' ' + txPct + '%', L('均速', 'Avg') + ' ' + avgT.v + ' ' + avgT.u] }),
      kpiCard({ label: L('峰值速率', 'Peak rate'), icon: 'pulse', color: 'amber', num: peakR.v, unit: peakR.u,
        state: { dot: 'green', text: peakTime }, foot: [L('所选范围峰值', 'Peak in range'), L('不随实时速率跳动', 'Fixed for range')] })
    ].join('');
  }

  function statsCharts(d) {
    const series = (d && d.series) || {};
    return RANGE_TABS.map(([key, label, sk]) => {
      const s = series[sk] || [];
      const cur = (d && d.rate) || { rx: 0, tx: 0 };
      const on = key === v2StatsTab ? ' on' : '';
      /* 峰值取后端真实瞬时 bps，不用图表日均推算 */
      const peaks = (d && d.peaks) || {};
      const pk = peaks[sk] || (d && d.peak) || { total: 0 };
      const peakR = rate(n2(pk.total));
      /* 横轴刻度按数据实际位置取标签：与折线 X(i)=i/(n-1) 及 space-between 布局对齐，
         避免固定 00/06/12/18 刻度与「只到当前小时」的序列错位（指着的时间对不上） */
      const TICKS = 5;
      const idxs = s.length <= TICKS
        ? s.map((_, i) => i)
        : Array.from({ length: TICKS }, (_, j) => Math.round(j / (TICKS - 1) * (s.length - 1)));
      return '<div class="tab-panel' + on + '" data-panel="' + key + '">' +
        '<div class="chart-head"><div class="legend">' +
        '<span><i class="rx"></i>' + L('下行', 'RX') + '<b>' + rate(cur.rx).v + ' ' + rate(cur.rx).u + '</b></span>' +
        '<span><i class="tx"></i>' + L('上行', 'TX') + '<b>' + rate(cur.tx).v + ' ' + rate(cur.tx).u + '</b></span></div>' +
        '<span class="toolbar-note">' + L('峰值', 'Peak') + ' ' + peakR.v + ' ' + peakR.u + ' · ' + L('真实瞬时', 'real instant') + '</span></div>' +
        '<div class="chart-body"><div class="chart-wrap tall">' + areaSvg(s, 'st' + key) + '</div>' +
        '<div class="chart-x">' + idxs.map((idx, j) => {
          const pct = s.length <= 1 ? 50 : idx / (s.length - 1) * 100;
          const pos = j === 0 ? 'left:0;transform:none'
            : j === idxs.length - 1 ? 'left:100%;transform:translateX(-100%)'
            : 'left:' + pct.toFixed(2) + '%;transform:translateX(-50%)';
          return '<span style="position:absolute;' + pos + '">' + esc2(s[idx].label) + '</span>';
        }).join('') + '</div></div></div>';
    }).join('');
  }

  function statsHourBars(d) {
    const s = ((d && d.series && d.series.today) || []).slice(0, 24);
    if (!s.length) return '<div class="rail-body"><div class="empty">' + L('等待小时数据…', 'Waiting for hourly data…') + '</div></div>';
    /* 柱位必须对应真实小时：后端 today 的 label 为 "HH:00"，按小时放进 24 槽。
       旧实现把 N 个采样点依次排开，导致 09:00 之后的空小时不存在，
       9 根柱子挤在左侧、峰值 06:00 落在 06 刻度左边，与 00/06/12/18/24 轴错位。 */
    const byHour = new Array(24).fill(null);
    s.forEach((x) => {
      const h = parseInt(String(x.label || '').slice(0, 2), 10);
      if (h >= 0 && h < 24) byHour[h] = x;
    });
    const val = (x) => x ? (n2(x.rx) + n2(x.tx)) : 0;
    const max = byHour.reduce((a, x) => Math.max(a, val(x)), 0) || 1;
    let peakH = 0;
    byHour.forEach((x, h) => { if (val(x) > val(byHour[peakH])) peakH = h; });
    const bars = byHour.map((x, h) => {
      const hh = String(h).padStart(2, '0') + ':00';
      const has = !!x;
      const cls = !has ? 'empty' : (h === peakH ? 'peak' : '');
      const rb = has ? bytes(n2(x.rx)) : null;
      const tb = has ? bytes(n2(x.tx)) : null;
      return '<i' + (cls ? ' class="' + cls + '"' : '') +
        ' style="height:' + (has ? Math.max(4, val(x) / max * 100).toFixed(0) + '%' : '0') + '"' +
        ' data-label="' + esc2(has ? (x.label || hh) : hh) + '"' +
        ' data-rx="' + esc2(has ? (rb.v + ' ' + rb.u) : '—') + '"' +
        ' data-tx="' + esc2(has ? (tb.v + ' ' + tb.u) : '—') + '"></i>';
    }).join('');
    const peak = byHour[peakH];
    const peakB = bytes(val(peak));
    const lo = bytes(Math.min.apply(null, s.map((x) => n2(x.rx) + n2(x.tx))));
    return '<div class="rail-body" style="padding-top:13px">' +
      '<div class="hour-bars" aria-label="' + L('每小时流量分布', 'Hourly traffic distribution') + '">' + bars + '</div>' +
      '<div class="hour-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>' +
      '<div class="hour-facts"><div><small>' + L('峰值小时', 'Peak hour') + ' · ' + esc2(peak ? (peak.label || '') : '') + '</small><b>' + peakB.v + ' ' + peakB.u + '</b></div>' +
      '<div><small>' + L('采样小时', 'Sampled hours') + '</small><b>' + s.length + L(' 个', '') + '</b></div>' +
      '<div><small>' + L('低峰小时', 'Lowest hour') + '</small><b>' + lo.v + ' ' + lo.u + '</b></div></div></div>';
  }

  function statsSide(d) {
    const cur = (d && d.rate) || { rx: 0, tx: 0, real: false };
    const rr = rate(cur.rx), rt = rate(cur.tx);
    const ifaces = (d && d.available) || [];
    const total = n2(d && d.month && d.month.rx) + n2(d && d.month && d.month.tx);
    const tb = bytes(total);
    const now = new Date();
    const elapsed = now.getDate();
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const dailyAvg = bytes(elapsed > 0 ? total / elapsed : 0);
    const projected = bytes(elapsed > 0 ? total / elapsed * daysInMonth : 0);
    const monthPct = Math.max(0, Math.min(100, elapsed / daysInMonth * 100));
    const ifaceTag = statsIfaceLabel();
    return '<section class="card"><div class="card-head"><div><h2 class="card-title">' + L('当前速率', 'Live rate') + '</h2><div class="card-sub">' + L('实时采样 · ', 'Live sampling · ') + esc2(ifaceTag) + '</div></div>' + status(cur.real ? 'green' : 'muted', cur.real ? L('在线', 'Online') : L('离线', 'Offline')) + '</div>' +
      '<div class="rail-body"><div class="rate-pair">' +
      '<div class="rate-k"><small>' + ic('down') + L('下行', 'RX') + '</small><b>' + rr.v + '<span>' + rr.u + '</span></b><em>' + L('今日', 'Today') + ' ' + bytes(d && d.today && d.today.rx).v + ' ' + bytes(d && d.today && d.today.rx).u + '</em></div>' +
      '<div class="rate-k"><small>' + ic('up') + L('上行', 'TX') + '</small><b>' + rt.v + '<span>' + rt.u + '</span></b><em>' + L('今日', 'Today') + ' ' + bytes(d && d.today && d.today.tx).v + ' ' + bytes(d && d.today && d.today.tx).u + '</em></div></div>' +
      '<div class="rate-chart">' + (function () {
        const pts = (state.points || []).slice(-40);
        if (pts.length < 2) return '';
        const mx = Math.max(1, Math.max.apply(null, pts.map((p) => n2(p.rx) + n2(p.tx))));
        const W = 280, H = 96;
        const mk = (key, mul) => pts.map((p, i) => (i ? 'L' : 'M') + (i * W / (pts.length - 1)).toFixed(1) + ' ' + (H - (n2(p[key]) * mul / mx) * (H - 8)).toFixed(1)).join(' ');
        return '<svg viewBox="0 0 280 96" preserveAspectRatio="none" aria-label="' + L('实时速率趋势', 'Live rate trend') + '"><path d="' + mk('rx', 1) + ' L280 96 L0 96 Z" style="fill:var(--v2-accent);opacity:.07"/>' +
          '<path d="' + mk('rx', 1) + '" fill="none" style="stroke:var(--v2-accent)" stroke-width="1.8" stroke-linejoin="round"/>' +
          '<path d="' + mk('tx', 1) + '" fill="none" style="stroke:var(--v2-teal)" stroke-width="1.4" stroke-linejoin="round" opacity=".85"/></svg>';
      })() + '</div>' +
      '<div class="kv" style="margin-top:6px"><span>' + L('接口数', 'Interfaces') + '</span><b>' + ifaces.length + '</b></div>' +
      '<div class="kv"><span>' + L('采样点数', 'Samples') + '</span><b>' + (state.points || []).length + '</b></div></div></section>' +
      /* 原「流量构成」卡片位置改放实时速率 TOP 主机，宽度与本月用量一致（同在右栏） */
      statsTopHosts(d) +
      /* 摘要条同构：大数值(本月累计) + 徽章(日历进度) + 进度条 + 横排图例 + 尾注(预计月底)。
         流量无硬上限，徽章用「本月已过天数占比」并明确标注，避免误读为用量百分比。 */
      (function () {
        const td = bytes(n2(d && d.today && d.today.rx) + n2(d && d.today && d.today.tx));
        return '<section class="card"><div class="card-head"><div><h2 class="card-title">' + L('本月用量', 'This month') + '</h2><div class="card-sub">' + L('按自然月累计 · 日历进度', 'Calendar month total · elapsed') + '</div></div><span class="badge info">' + L('本月', 'Month') + '</span></div>' +
          '<div class="rail-body"><div class="usage-summary"><b>' + tb.v + '</b><span>' + tb.u + ' ' + esc2(L('本月累计', 'this month')) + '</span>' +
          '<span class="badge info" style="margin-left:auto">' + Math.round(monthPct) + '%</span></div>' +
          '<div class="usage-bar" style="height:7px;margin:10px 0 8px"><i style="width:' + monthPct.toFixed(1) + '%;background:var(--v2-accent)"></i></div>' +
          '<div class="bw-legend">' +
          '<span><i style="background:var(--v2-teal)"></i>' + esc2(L('今日', 'Today')) + ' <b>' + td.v + ' ' + td.u + '</b></span>' +
          '<span><i style="background:var(--v2-accent)"></i>' + esc2(L('日均', 'Daily avg')) + ' <b>' + dailyAvg.v + ' ' + dailyAvg.u + '</b></span>' +
          '</div>' +
          '<div class="sub-note" style="margin-top:10px">' + esc2(L('本月第', 'Day') + ' ' + elapsed + ' ' + L('天 · 剩', ' of ') + daysInMonth + ' ' + L('天 · 预计月底', ' · projected ') + projected.v + ' ' + projected.u) + '</div></div></section>';
      })();
  }

  function statsIfacesTable(d) {
    const ifaces = (state.latest && state.latest.ifaces) || [];
    /* 本卡片统计「每张网卡自身」的累计计数，不跟随页头网口选择；
       因此直接用 snapshot 里每张接口的 rxBytes/txBytes，而不是按选定网口过滤的 d.detail。 */
    const agg = {};
    ifaces.forEach((i) => { agg[i.name] = n2(i.rxBytes) + n2(i.txBytes); });
    const sum = Object.keys(agg).reduce((a, k) => a + agg[k], 0) || 1;
    const rows = ifaces.slice().sort((a, b) => (n2(b.rxBps) + n2(b.txBps)) - (n2(a.rxBps) + n2(a.txBps))).map((i) => {
      const rx = rate(i.rxBps), tx = rate(i.txBps), tot = bytes(agg[i.name] || 0);
      const pct = (agg[i.name] || 0) / sum * 100;
      const type = i.type || 'Ethernet';
      return '<tr><td><div class="if-name">' + ifBadge(i.name) + '<span><b>' + esc2(i.name) + '</b><small>' + esc2(type) + '</small></span></div></td>' +
        '<td><span class="cell"><b>' + (i.running === 'true' ? L('运行中', 'Running') : L('空闲', 'Idle')) + '</b></span></td>' +
        '<td class="r"><div class="cell-num"><b class="rate-down">↓ ' + rx.v + ' ' + rx.u + '</b><small class="rate-up">↑ ' + tx.v + ' ' + tx.u + '</small></div></td>' +
        '<td class="r"><span class="cell-num"><b>' + tot.v + ' ' + tot.u + '</b><small>' + L('今日累计', 'Today total') + '</small></span></td>' +
        '<td>' + shareBar(pct) + '</td></tr>';
    }).join('');
    return '<section class="card"><div class="card-head"><div><h2 class="card-title">' + L('接口流量', 'Interface traffic') + '</h2><div class="card-sub">' + L('各网卡自身累计 · 不受所选网口影响', 'Per-NIC totals · independent of selected interface') + '</div></div>' +
      '<a class="link" href="#" data-nav="interfacesCenter">' + L('接口详情', 'Interface details') + ic('chevron') + '</a></div>' +
      '<div class="table-scroll"><table class="dt"><colgroup><col style="width:21%"><col style="width:14%"><col style="width:19%"><col style="width:22%"><col style="width:24%"></colgroup>' +
      '<thead><tr><th>' + L('接口', 'Interface') + '</th><th>' + L('状态', 'Status') + '</th><th class="r">' + L('实时速率', 'Live rate') + '</th><th class="r">' + L('今日总量', 'Today total') + '</th><th>' + L('占比', 'Share') + '</th></tr></thead>' +
      '<tbody>' + (rows || '<tr><td colspan="5" style="text-align:center;color:var(--v2-faint)">' + L('等待接口数据…', 'Waiting for interface data…') + '</td></tr>') + '</tbody></table></div>' +
      '<div class="table-foot"><span>' + L('统计方式：各网卡自身累计计数（真实）', 'Method: per-NIC cumulative counters (real)') + '</span><span class="mono">' + L('自身计数', 'NIC counters') + '</span></div></section>';
  }

  function statsTopHosts(d) {
    const rows = (window.__v2IpRates || []).slice().sort((a, b) => (n2(b.rxBps) + n2(b.txBps)) - (n2(a.rxBps) + n2(a.txBps))).slice(0, 6);
    const max = rows.reduce((a, x) => Math.max(a, n2(x.rxBps) + n2(x.txBps)), 0) || 1;
    const body = rows.length ? rows.map((x) => {
      const b = rate(n2(x.rxBps) + n2(x.txBps));
      const label = x.name || x.ip || (L('主机', 'Host') + ' ' + (x.id || ''));
      return '<div class="rank-row"><span class="lbl">' + esc2(label) + ' <span class="mono" style="color:var(--v2-faint);font-size:9.5px">' + esc2(x.ip || '') + '</span></span>' +
        '<span class="val">' + b.v + ' ' + b.u + '</span><span class="bar"><i style="width:' + ((n2(x.rxBps) + n2(x.txBps)) / max * 100).toFixed(0) + '%"></i></span></div>';
    }).join('') : '<div class="empty">' + L('暂无主机速率数据（需在 IP 流量监控开启测速）', 'No host rate data (enable measurement in IP monitor)') + '</div>';
    return '<section class="card"><div class="card-head"><div><h2 class="card-title">' + L('实时速率 TOP 主机', 'Top hosts by live rate') + '</h2><div class="card-sub">' + L('按 IP 实时速率聚合', 'Aggregated by IP · live rate') + '</div></div>' +
      '<a class="link" href="#" data-nav="ipMonitor">' + L('全部', 'All') + ic('chevron') + '</a></div>' +
      '<div class="rail-body tight"><div class="rank">' + body + '</div></div>' +
      '<div class="table-foot"><span>' + L('来源：/api/ip-rates', 'Source: /api/ip-rates') + '</span><span class="mono">' + L('IP 测速', 'IP rates') + '</span></div></section>';
  }

  function openTrafficMenu(anchor) {
    const UIx = window.UI; if (!UIx || !UIx.openMenu) return;
    UIx.openMenu(anchor, [
      { label: L('导出当前表格', 'Export current table'), sub: L('CSV · 接口累计流量', 'CSV · interface traffic'), icon: 'i-download', action: exportTrafficCsv },
      { sep: true },
      { label: L('回到顶部', 'Back to top'), icon: 'i-up', action: () => { try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); } } },
    ], { head: '<div class="ui-menu-head"><b>' + L('表格选项', 'Table options') + '</b><small>' + L('流量统计', 'Traffic stats') + '</small></div>' });
  }
  function exportTrafficCsv() {
    const d = state.usageData || {};
    const range = state.usageRange || 'today';
    const byIface = new Map();
    ((d.detail || []).filter((x) => x.iface)).forEach((x) => {
      const a = byIface.get(x.iface) || { rx: 0, tx: 0 };
      a.rx += n2(x.rx); a.tx += n2(x.tx); byIface.set(x.iface, a);
    });
    const ifaces = (state.latest && state.latest.ifaces) || [];
    const lines = ['接口,类型,累计接收(字节),累计发送(字节),合计(字节)'];
    const names = [...byIface.keys()].sort();
    if (!names.length && d.available) d.available.forEach((i) => names.push(i.name || i));
    names.forEach((name) => {
      const a = byIface.get(name) || { rx: 0, tx: 0 };
      const meta = ifaces.find((i) => i.name === name) || {};
      lines.push([csvCell(name), csvCell(meta.type || ''), Math.round(a.rx), Math.round(a.tx), Math.round(a.rx + a.tx)].join(','));
    });
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'traffic-stats-' + range + '-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    if (window.UI && UI.toast) UI.toast(L('数据已导出', 'Data exported'), 'CSV · ' + names.length + ' ' + L('行', 'rows'), 'ok');
  }
  function csvCell(v) { const s = String(v == null ? '' : v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }

  function bindAreaHover(root) {
    if (!root) return;
    root.querySelectorAll('.area-chart[data-series]').forEach((svg) => {
      if (svg.__hoverBound) return;
      svg.__hoverBound = true;
      let data = [];
      try { data = JSON.parse(svg.getAttribute('data-series') || '[]'); } catch (e) { return; }
      if (!data.length) return;
      const W = 900;
      let tip = svg.parentNode.querySelector('.area-tip');
      if (!tip) { tip = document.createElement('div'); tip.className = 'area-tip'; svg.parentNode.appendChild(tip); }
      const move = (ev) => {
        const box = svg.getBoundingClientRect();
        if (!box.width) return;
        const px = (ev.clientX - box.left) * (W / box.width);
        const i = Math.max(0, Math.min(data.length - 1, Math.round(px / W * (data.length - 1))));
        const p = data[i];
        const rb = bytes(p.rx), tb = bytes(p.tx);
        tip.innerHTML = '<div class="tt">' + esc2(p.label || ('点 ' + (i + 1))) + '</div>' +
          '<div class="tr"><i class="rx"></i>下行 <b>' + rb.v + ' ' + rb.u + '</b></div>' +
          '<div class="tr"><i class="tx"></i>上行 <b>' + tb.v + ' ' + tb.u + '</b></div>';
        tip.style.display = 'block';
        const rel = (i / (data.length - 1 || 1)) * box.width;
        tip.style.left = Math.max(60, Math.min(box.width - 60, rel)) + 'px';
      };
      svg.addEventListener('mousemove', move);
      svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
    });
  }
  /* 流量分布柱状图：即时 tooltip（整容器监听，按指针 x 命中最近柱子，无原生 title 延迟） */
  function bindHourHover(root) {
    if (!root) return;
    const host = root.querySelector('.hour-bars');
    if (!host || host.__hoverBound) return;
    const bars = Array.from(host.querySelectorAll('i[data-label]'));
    if (!bars.length) return;
    host.__hoverBound = true;
    let tip = host.querySelector('.area-tip');
    if (!tip) { tip = document.createElement('div'); tip.className = 'area-tip hour-tip'; host.appendChild(tip); }
    const move = (ev) => {
      const box = host.getBoundingClientRect();
      if (!box.width) return;
      const px = ev.clientX - box.left;
      const i = Math.max(0, Math.min(bars.length - 1, Math.floor(px / box.width * bars.length)));
      const bar = bars[i];
      tip.innerHTML = '<div class="tt">' + esc2(bar.getAttribute('data-label') || '') + '</div>' +
        '<div class="tr"><i class="rx"></i>下行 <b>' + esc2(bar.getAttribute('data-rx') || '—') + '</b></div>' +
        '<div class="tr"><i class="tx"></i>上行 <b>' + esc2(bar.getAttribute('data-tx') || '—') + '</b></div>';
      tip.style.display = 'block';
      const bb = bar.getBoundingClientRect();
      const rel = bb.left - box.left + bb.width / 2;
      tip.style.left = Math.max(60, Math.min(box.width - 60, rel)) + 'px';
    };
    host.addEventListener('mousemove', move);
    host.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
  }
  function paintTrafficStatsV2(d, kpiNow) {
    const c = document.getElementById('content');
    if (!c || !c.classList.contains('dash') || state.section !== 'trafficStats') return;
    const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
    /* 已选接口在当前设备部分/全部不存在时自动剔除，避免空数据卡片 */
    const picked = statsIfaceNames();
    if (picked.length) {
      const list = (d && d.available) || (state.latest && state.latest.ifaces) || [];
      if (list.length) {
        const known = new Set(list.map((i) => String(i.name || i)));
        const kept = picked.filter((n) => known.has(n));
        if (kept.length !== picked.length) { setStatsIface(kept); return; }
      }
    }
    /* KPI 累计量随每 2 秒轮询实时增长（单调递增，不会跳变）；峰值仍按所选范围取真实最大值 */
    if (d && (d.today || d.week || d.month || d.year)) {
      set('v2StatsKpis', statsKpis(d));
      v2StatsKpiPending = false;
    }
    set('v2StatsCharts', statsCharts(d));
    set('v2StatsHours', statsHourBars(d));
    bindHourHover(document.getElementById('v2StatsHours'));
    set('v2StatsSide', statsSide(d));
    set('v2StatsIfaces', statsIfacesTable(d));
    bindStatsTabs();
    bindNavLinks();
    bindAreaHover(document.getElementById('v2StatsCharts'));
    // 主机速率走全局共享源（WS 实时帧 + HTTP 兜底），不再单独请求 /api/ip-rates
    if (typeof window.loadRateData === 'function') window.loadRateData();
  }

  function bindStatsTabs() {
    const c = document.getElementById('content');
    if (!c) return;
    c.querySelectorAll('.panel-tabs [data-tab]').forEach((b) => {
      b.onclick = () => {
        const key = b.dataset.tab;
        const map = { 'day': 'today', 'week': 'week', 'month': 'month', 'year': 'year' };
        if (!map[key]) return;
        v2StatsTab = key;
        state.usageRange = map[key];
        c.querySelectorAll('.panel-tabs [data-tab]').forEach((x) => x.classList.toggle('on', x === b));
        /* 后端一次已返回全部时间范围的数据，切换只重绘，避免每次都请求 /api/usage 造成等待 */
        v2StatsKpiPending = true;
        const cached = state.usageData;
        if (cached && typeof paintTrafficStats === 'function') paintTrafficStats(cached);
        else if (typeof refreshUsageData === 'function') refreshUsageData();
      };
    });
  }
  function bindNavLinks() {
    const c = document.getElementById('content');
    if (!c) return;
    c.querySelectorAll('[data-nav]').forEach((a) => {
      a.onclick = (e) => { e.preventDefault(); if (typeof navigate === 'function') navigate(a.dataset.nav); };
    });
  }

  window.renderTrafficStats = function renderTrafficStatsV2(range) {
    if (range) state.usageRange = range;
    if (['today','week','month','year','total'].indexOf(state.usageRange) < 0) state.usageRange = 'today';
    v2StatsKpiPending = true;   // 每次进入页面（含语言切换重绘）重置，KPI 在首次数据到达时算一次
    const dd = state.usageData || {};
    const c = document.getElementById('content');
    c.className = 'content dash';
    c.innerHTML =
      '<div class="page-head"><div><h1>' + L('流量统计', 'Traffic stats') + '</h1><div class="meta">' + esc2(statsIfaceLabel()) +
      '<span class="sep"></span>' + esc2(L('真实计数差值', 'Real counter deltas')) + '</div></div>' +
      '<div class="actions"><button class="btn" id="v2StatsIfaceBtn" type="button" title="' + esc2(L('选择统计网口（可多选）', 'Select interfaces for stats')) + '">' +
      ic('ethernet') + esc2(statsIfaceLabel()) +
      '<svg class="i chev"><use href="#i-chev-down"/></svg></button></div></div>' +
      '<div class="grid align-start"><div class="kpis" id="v2StatsKpis"></div>' +
      '<div class="span8" style="display:flex;flex-direction:column;gap:12px;min-width:0">' +
      '<section class="card chart-card"><div class="card-head"><div><h2 class="card-title">' + L('速率趋势', 'Rate trend') + '</h2><div class="card-sub">' + L('按时间范围聚合 · 真实计数差值 · 本地时区', 'Aggregated by range · real counter deltas · local time') + '</div></div>' +
      '<div style="display:flex;align-items:center;gap:10px">' + status('green', L('数据正常', 'OK')) + '<button class="btn icon-only" id="v2StatsMenu" type="button" title="' + L('表格选项', 'Table options') + '" aria-label="' + L('表格选项', 'Table options') + '">' + ic('more') + '</button></div></div>' +
      '<div class="panel-tabs" data-tabs>' + RANGE_TABS.map(([k, label]) => '<button class="panel-tab' + (k === v2StatsTab ? ' on' : '') + '" data-tab="' + k + '">' + label() + '</button>').join('') + '</div>' +
      '<div id="v2StatsCharts"></div><div class="table-foot"><span>' + L('采样基于接口计数器差值 · 不估算', 'Sampled from interface counter deltas · no estimation') + '</span><span class="mono">' + L('计数差值', 'Counter delta') + '</span></div></section>' +
      '<section class="card"><div class="card-head"><div><h2 class="card-title">' + L('流量分布', 'Traffic distribution') + '</h2><div class="card-sub">' + L('今日每小时累计', 'Hourly total today') + '</div></div><span class="status">' + L('按小时', 'Hourly') + '</span></div><div id="v2StatsHours"></div></section>' +
      '<section class="card"><div class="card-head"><div><h2 class="card-title">' + L('活跃热力图', 'Activity heatmap') + '</h2><div class="card-sub">' + L('近 7 天 × 24 小时流量密度', 'Last 7 days × 24 hours traffic density') + '</div></div><span class="status">' + L('本地时区', 'Local time') + '</span></div><div id="v2StatsHeat"></div></section>' +
      '<div id="v2StatsIfaces"></div></div>' +
      '<div class="span4 rail" id="v2StatsSide"></div></div>';
    const menu = document.getElementById('v2StatsMenu');
    if (menu) menu.onclick = () => openTrafficMenu(menu);
    const ifaceBtn = document.getElementById('v2StatsIfaceBtn');
    if (ifaceBtn) ifaceBtn.onclick = (e) => { e.stopPropagation(); openStatsIfaceMenu(ifaceBtn); };
    const d = state.usageData;
    if (d) paintTrafficStatsV2(d);
    if (typeof refreshUsageData === 'function') refreshUsageData();
    if (typeof ensureUsageTimer === 'function') ensureUsageTimer(true);
    loadHeatmap();
  };
  window.paintTrafficStats = paintTrafficStatsV2;

  /* 活跃热力图：近 7 天 × 24 小时流量密度，取 /api/usage-heatmap 真实小时桶 */
  function heatCell(v, max) {
    if (!v || !max) return '<i class="hc" title="0"></i>';
    const lv = Math.max(1, Math.min(5, Math.ceil(v / max * 5)));
    const b = bytes(v);
    return '<i class="hc lv' + lv + '" title="' + esc2(b.v + ' ' + b.u) + '"></i>';
  }
  function loadHeatmap() {
    const box = document.getElementById('v2StatsHeat');
    if (!box) return;
    box.innerHTML = '<div class="empty">' + esc2(L('加载热力图…', 'Loading heatmap…')) + '</div>';
    const dev = state.deviceId ? ('?device=' + encodeURIComponent(state.deviceId)) : '';
    const req = (typeof api === 'function')
      ? api('/api/usage-heatmap' + dev)
      : fetch('/api/usage-heatmap' + dev).then((r) => r.json());
    Promise.resolve(req).then((d) => {
      if (!document.getElementById('v2StatsHeat')) return;
      const days = (d && d.days) || [];
      if (!days.length) { box.innerHTML = '<div class="empty">' + esc2(L('暂无小时数据', 'No hourly data')) + '</div>'; return; }
      const max = n2(d.max);
      const rows = days.map((day) => '<div class="heat-row"><span class="heat-day">' + esc2(day.label) + '</span>' +
        '<div class="heat-cells">' + (day.vals || []).map((v) => heatCell(v, max)).join('') + '</div></div>').join('');
      box.innerHTML = '<div class="heatmap">' + rows +
        '<div class="heat-axis"><span></span><div class="heat-hours"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div></div>' +
        '<div class="heat-legend"><span>' + esc2(L('低', 'Low')) + '</span>' +
        [1, 2, 3, 4, 5].map((lv) => '<i class="hc lv' + lv + '"></i>').join('') +
        '<span>' + esc2(L('高', 'High')) + '</span></div></div>';
    }).catch(() => {
      if (document.getElementById('v2StatsHeat')) box.innerHTML = '<div class="empty">' + esc2(L('热力图加载失败', 'Heatmap failed to load')) + '</div>';
    });
  }

  /* ============================================================
     配置表格页：保留原 CRUD 事件，外层套设计稿结构
     ============================================================ */
  const CFG_KPI = {
    interfaces: { title: '接口与地址', icon: 'layers', group: 'network' },
    ipAddresses: { title: 'IP 地址', icon: 'globe', group: 'network' },
    routes: { title: '路由', icon: 'route', group: 'network' },
    firewallFilter: { title: '防火墙', icon: 'shield', group: 'firewall' },
    firewallNat: { title: 'NAT 规则', icon: 'ifaces', group: 'firewall' },
    dhcpLeases: { title: 'DHCP 租约', icon: 'dhcp', group: 'network' },
    dnsStatic: { title: '静态 DNS', icon: 'globe', group: 'network' },
    users: { title: '用户与权限', icon: 'users', group: 'system' },
    userGroups: { title: '用户组', icon: 'users', group: 'system' },
    logs: { title: '日志中心', icon: 'log', group: 'logs' },
    wifi: { title: '无线', icon: 'wifi', group: 'wireless' },
    wireguard: { title: 'VPN', icon: 'lock', group: 'vpn' },
    wgPeers: { title: 'WG 对端', icon: 'lock', group: 'vpn' },
    simpleQueues: { title: '带宽控制', icon: 'speed', group: 'queue' },
    queueTree: { title: '队列树', icon: 'speed', group: 'queue' },
    connections: { title: '连接状态', icon: 'conn', group: 'overview' },
  };
  const origRenderConfigPage = window.renderConfigPage;

  function cfgKpis(sec, rows) {
    const meta = CFG_KPI[sec.id] || { title: (sec.title && sec.title.zh) || sec.id, icon: 'layers' };
    const total = rows.length;
    let enabled = 0, disabled = 0;
    rows.forEach((r) => {
      const d = r.disabled === 'true' || r.disabled === true || r.enabled === 'false';
      if (d) disabled++; else enabled++;
    });
    let dynamic = 0;
    rows.forEach((r) => { if (r['dynamic'] === 'true' || r.dynamic === true) dynamic++; });
    return [
      kpiCard({ label: meta.title, icon: meta.icon, color: 'blue', num: String(total),
        state: state.configDemo ? { dot: 'amber', text: '演示' } : null, foot: ['当前配置页', '真实数据'] }),
      kpiCard({ label: '已启用', icon: 'check', color: 'green', num: String(enabled),
        state: { dot: 'green', text: '生效中' }, foot: ['禁用 ' + disabled + ' 条', '按 disabled 字段'] }),
      kpiCard({ label: '动态条目', icon: 'pulse', color: 'violet', num: String(dynamic),
        state: { dot: 'muted', text: '自动' }, foot: ['静态 ' + (total - dynamic) + ' 条', '由 RouterOS 维护'] }),
      kpiCard({ label: '数据来源', icon: 'device', color: 'teal', num: state.configDemo ? 'DEMO' : (state.configOffline ? '离线' : 'LIVE'),
        state: { dot: state.configDemo ? 'amber' : 'green', text: '已连接' }, foot: ['RouterOS API', (state.deviceName || '主路由').replace(/\s*\(.*$/, '')] })
    ].join('');
  }

  function cfgSide(sec, rows) {
    // 统计出现最多的字段作为分布（取前 4 个布尔/枚举型字段）
    const keys = Object.keys(rows[0] || {}).filter((k) => /^(disabled|dynamic|running|type|chain|action|proto|protocol|role|state)$/i.test(k));
    const dist = [];
    if (keys.length) {
      const k = keys[0], agg = {};
      rows.forEach((r) => { const v = String(r[k] == null ? '—' : r[k]); agg[v] = (agg[v] || 0) + 1; });
      Object.keys(agg).sort((a, b) => agg[b] - agg[a]).slice(0, 5).forEach((v) => dist.push([v, agg[v]]));
    }
    const max = dist.reduce((a, x) => a + x[1], 0) || 1;
    const bars = dist.length ? '<div class="rank">' + dist.map(([k, v]) =>
      '<div class="rank-row"><span class="lbl">' + esc2(k) + '</span><span class="val">' + v + '</span><span class="bar"><i style="width:' + (v / max * 100).toFixed(0) + '%"></i></span></div>').join('') + '</div>'
      : '<div class="empty">暂无可统计字段</div>';
    const path = sec.path || '虚拟页';
    return '<section class="card"><div class="card-head"><div><h2 class="card-title">条目分布</h2><div class="card-sub">按 ' + esc2(keys[0] || '字段') + ' 统计</div></div></div>' +
      '<div class="rail-body tight">' + bars + '</div></section>' +
      '<section class="card"><div class="card-head"><div><h2 class="card-title">页面信息</h2><div class="card-sub">当前配置节点</div></div>' + ic('layers') + '</div>' +
      '<div class="rail-body"><div class="kv"><span>路径</span><b class="mono" style="font-size:11px">' + esc2(path) + '</b></div>' +
      '<div class="kv"><span>条目</span><b>' + rows.length + '</b></div>' +
      '<div class="kv"><span>模式</span><b>' + (state.configDemo ? '演示' : state.configOffline ? '离线' : '在线') + '</b></div></div></section>' +
      '<section class="card"><div class="card-head"><div><h2 class="card-title">使用提示</h2><div class="card-sub">实时控制与监控</div></div>' + status('green', '已就绪') + '</div>' +
      '<div class="rail-body"><div class="notice blue">' + ic('globe') + '<p style="margin:0;flex:1">表格支持搜索、排序、批量启用/禁用与编辑。改动会直接写入 RouterOS。</p></div></div></section>';
  }

  window.renderConfigPage = function renderConfigPageV2(sec) {
    if (state.section && state.section !== sec.id) return;
    // DHCP 租约页默认 12 条（设计稿：租约与解析卡片默认显示 12 条）
    if (sec && (sec.id === 'dhcpLeases')) state.pageSize = 12;
    else if (typeof state !== 'undefined' && state.pageSize === 12) state.pageSize = 15;
    // 先调用原函数生成 DOM 并绑定全部 CRUD 事件、异步加载行
    if (typeof origRenderConfigPage === 'function') origRenderConfigPage(sec);
    const c = document.getElementById('content');
    if (!c) return;
    // 原结构：.page-head + [demo card] + .panel
    const head = c.querySelector('.page-head');
    const panel = c.querySelector('.panel');
    const demo = c.querySelector('.card.demo-note, .card.notice');
    if (!head || !panel) return;
    const grid = document.createElement('div');
    grid.className = 'grid align-start';
    const kpis = document.createElement('div');
    kpis.className = 'kpis'; kpis.id = 'v2CfgKpis';
    kpis.innerHTML = cfgKpis(sec, state.rows || []);
    const span8 = document.createElement('div');
    span8.className = 'span8';
    span8.appendChild(panel);
    const rail = document.createElement('div');
    rail.className = 'span4 rail'; rail.id = 'v2CfgSide';
    rail.innerHTML = cfgSide(sec, state.rows || []);
    grid.appendChild(kpis); grid.appendChild(span8); grid.appendChild(rail);
    // 保留 demo 提示在 page-head 之后
    if (demo && demo !== panel && !grid.contains(demo)) c.insertBefore(demo, head.nextSibling);
    c.appendChild(grid);
    c.classList.add('dash');   // 复用 design.css 设计稿组件样式
    // 数据加载完成后补充 KPI / 侧栏
    if (typeof window.renderRows === 'function' && !window.__v2RowsWrapped) {
      window.__v2RowsWrapped = true;
      const origRows = window.renderRows;
      window.renderRows = function (s) {
        const r = origRows.apply(this, arguments);
        const target = (s && s.id) ? s.id : state.section;
        const kk = document.getElementById('v2CfgKpis'), ss = document.getElementById('v2CfgSide');
        if (kk && ss) {
          const curSec = (state.schema && state.schema.sections || []).find((x) => x.id === target);
          if (curSec) {
            kk.innerHTML = cfgKpis(curSec, state.rows || []);
            ss.innerHTML = cfgSide(curSec, state.rows || []);
          }
        }
        return r;
      };
    }
  };

  /* ============================================================
     虚拟页 KPI 增强：拓扑 / IP 监控（保留原功能 DOM 与事件）
     ============================================================ */
  function topoKpis() {
    const latest = state.latest || {};
    const rr = rate(n2(latest.totalRx)), rt = rate(n2(latest.totalTx));
    const dhcp = window.__topoDhcp || null;
    const sum = window.__topoSummary || null;
    return [
      kpiCard({ label: '拓扑设备', icon: 'nodes', color: 'blue', num: sum ? String(n2(sum.total)) : '—',
        state: { dot: sum ? 'green' : 'muted', text: sum ? '自动发现' : '加载中' },
        foot: sum ? ['已联动 ' + n2(sum.matchedNodes) + ' 台', '自定义 ' + n2(sum.custom) + ' 台'] : ['等待拓扑数据', '自动 + 手动'] }),
      kpiCard({ label: '链路总数', icon: 'layers', color: 'teal', num: sum ? String(n2(sum.links)) : '—',
        state: { dot: sum ? 'green' : 'muted', text: sum ? '拓扑数据' : '加载中' },
        foot: sum ? ['自动 ' + (n2(sum.links) - n2(sum.manualLinks)), '手动 ' + n2(sum.manualLinks)] : ['物理 / 无线', '父子端点'] }),
      kpiCard({ label: 'DHCP 在线', icon: 'dhcp', color: 'green', num: dhcp ? String(n2(dhcp.bound)) : '—',
        state: { dot: dhcp ? (n2(dhcp.bound) ? 'green' : 'amber') : 'muted', text: dhcp ? '拓扑联动' : '加载中' },
        foot: dhcp ? ['租约共 ' + n2(dhcp.total), '已匹配 ' + n2(dhcp.matched)] : ['等待 DHCP 租约', 'MAC 双向锚定'] }),
      kpiCard({ label: '实时速率', icon: 'pulse', color: 'violet', num: rate(n2(latest.totalRx) + n2(latest.totalTx)).v, unit: rate(n2(latest.totalRx) + n2(latest.totalTx)).u,
        state: { dot: 'green', text: '监控中' }, foot: ['↓ ' + rr.v + ' ' + rr.u, '↑ ' + rt.v + ' ' + rt.u] })
    ].join('');
  }
  function ipKpis() {
    const latest = state.latest || {};
    const conn = latest.connections || {};
    const rows = window.__v2IpRates || [];
    const total = n2(conn.total);
    const rr = rate(n2(latest.totalRx)), rt = rate(n2(latest.totalTx));
    return [
      kpiCard({ label: '活跃连接', icon: 'conn', color: 'blue', num: String(total),
        foot: ['TCP ' + n2(conn.tcp), 'UDP ' + n2(conn.udp)] }),
      kpiCard({ label: 'IPv4 / IPv6', icon: 'globe', color: 'teal', num: String(n2(conn.v4)) + ' / ' + String(n2(conn.v6)),
        state: { dot: 'green', text: ' conntrack' }, foot: ['IPv4 连接', 'IPv6 连接'] }),
      kpiCard({ label: '总速率', icon: 'pulse', color: 'violet', num: rate(n2(latest.totalRx) + n2(latest.totalTx)).v, unit: rate(n2(latest.totalRx) + n2(latest.totalTx)).u,
        spark: sparkSvg((state.points || []).slice(-20).map((p) => n2(p.rx) + n2(p.tx)), 'violet'),
        foot: ['↓ ' + rr.v + ' ' + rr.u, '↑ ' + rt.v + ' ' + rt.u] }),
      kpiCard({ label: '测速主机', icon: 'users', color: 'amber', num: String(rows.length),
        state: { dot: rows.length ? 'green' : 'muted', text: rows.length ? '采集中' : '未开启' }, foot: ['按 IP 聚合', '/api/ip-rates'] })
    ].join('');
  }
  function injectVirtualKpis(secId) {
    /* IP 流量监控已改为设计稿完整布局（ipmonitor.js 自带 KPI 与 dash 样式），
       不再注入虚拟 KPI，否则会重复概览卡片并移除 content 的 dash 类导致样式失效 */
    if (secId === 'ipMonitor') return;
    const c = document.getElementById('content');
    if (!c) return;
    let box = document.getElementById('v2VirtualKpis');
    const html = secId === 'topology' ? topoKpis() : secId === 'ipMonitor' ? ipKpis() : null;
    if (!html) { if (box) box.remove(); return; }
    if (!box) {
      box = document.createElement('div');
      box.className = 'kpis v2-vkpis'; box.id = 'v2VirtualKpis';
      const head = c.querySelector('.page-head');
      if (head && head.nextSibling) c.insertBefore(box, head.nextSibling);
      else c.appendChild(box);
    }
    box.innerHTML = html;
    c.classList.remove('dash');   // 虚拟页原功能 DOM 依赖旧样式，不加 dash
    // 主机速率走全局共享源（WS 实时帧 + HTTP 兜底），不再单独请求 /api/ip-rates
    if (secId === 'ipMonitor' && typeof window.loadRateData === 'function') window.loadRateData();
  }
  window.__v2TopoKpiRefresh = function () { /* 拓扑页已使用原生 KPI 行，无需外部注入 */ };
  // 包装 renderPage，在虚拟页渲染后注入 KPI
  if (typeof window.renderPage === 'function' && !window.__v2PageWrapped) {
    window.__v2PageWrapped = true;
    const origPage = window.renderPage;
    window.renderPage = function () {
      const r = origPage.apply(this, arguments);
      if (state.section === 'ipMonitor') {
        // 原页面可能异步渲染，稍延迟注入
        setTimeout(() => injectVirtualKpis('ipMonitor'), 300);
      }
      return r;
    };
  }
  // WS 数据到达后刷新虚拟页 KPI
  if (typeof window.applyData === 'function') {
    const origApply = window.applyData;
    window.applyData = function (d) {
      const r = origApply.apply(this, arguments);
      if (state.section === 'ipMonitor') injectVirtualKpis('ipMonitor');
      return r;
    };
  }
  /* 共享速率数据到达时刷新虚拟页 KPI：流量统计侧栏 / IP 监控 KPI */
  window.addEventListener('rate-data', () => {
    if (state.section === 'trafficStats' && state.usageData) set('v2StatsSide', statsSide(state.usageData));
    else if (state.section === 'ipMonitor') injectVirtualKpis('ipMonitor');
  });
})();
