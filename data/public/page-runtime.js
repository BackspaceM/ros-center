/* ============================================================
   PageRuntime · Vue 3 驱动的统一刷新与 DOM 写入运行时
   - 唯一调度器：全站只有本文件允许 setInterval，页面用 register() 注册
   - 唯一写入口：patch() 是唯一 DOM 写入原语，并拦截 #content.innerHTML
   - 唯一装饰源：onPatch() 合并各装饰脚本，全站只保留一个 MutationObserver
   - 可观测：window.__RENDER_TRACE__ 环形缓冲记录每次写入/跳过/错误
   ============================================================ */
(function () {
  if (window.__pageRuntimeInstalled) return;
  window.__pageRuntimeInstalled = true;

  const Vue = window.Vue || null;
  const TRACE_MAX = 240;
  const trace = [];
  const jobs = [];
  const decorators = [];
  const inflight = new Map();
  const seqs = new Map();
  const nativeInnerHTML = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  let started = false;
  let decorScheduled = false;
  let source = 'boot';

  /* Vue 3 响应式状态中心：跨页共享状态统一由 sync 维护，避免多处各存一份 */
  const stateInit = {
    section: '', autoRefresh: true, tick: 0,
    deviceId: '', theme: 'default', mode: 'system', sideCollapsed: false,
    flyoutGroup: '', paletteOpen: false,
    /* 轻量展示口径切片：由业务页在配置/采样后 sync，供下方 computed 统一派生 */
    vpnServices: [], ifaceRates: []
  };
  const state = Vue ? Vue.reactive(Object.assign({}, stateInit)) : Object.assign({}, stateInit);
  const SYNC_KEYS = Object.keys(stateInit).filter((k) => k !== 'tick');
  const globalScope = Vue && Vue.effectScope ? Vue.effectScope(true) : null;
  let pageScope = Vue && Vue.effectScope ? Vue.effectScope(true) : null;
  const host = Vue ? Vue.createApp({}) : null;
  const derived = {};
  const islands = new Map();

  function log(rec) {
    trace.push(Object.assign({ ts: Date.now(), source: rec.source || source }, rec));
    if (trace.length > TRACE_MAX) trace.shift();
  }
  function setSource(s) { source = s || 'unknown'; }
  function currentSource() { return source; }

  function label(el) {
    if (!el) return '?';
    return el.id || (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).join('.') : el.tagName);
  }

  /* 唯一 DOM 写入原语：签名去重 + 焦点/选区/滚动保护 + trace + 装饰触发 */
  function patch(el, html, opts) {
    if (!el) return false;
    opts = opts || {};
    const next = String(html == null ? '' : html);
    const src = opts.source || source;
    const sig = opts.sig;
    const name = label(el);
    if (sig != null && el.__prSig === sig && el.isConnected) {
      log({ op: 'skip', why: 'sig', source: src, target: name });
      return false;
    }
    if (sig == null && !opts.force && el.__prHtml === next && el.isConnected) {
      log({ op: 'skip', why: 'same', source: src, target: name });
      return false;
    }
    const t0 = performance.now();
    const ae = document.activeElement;
    let focus = null;
    if (opts.keepFocus !== false && ae && el.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) {
      focus = {
        id: ae.id, name: ae.getAttribute('name'), key: ae.dataset && ae.dataset.prFocus,
        start: ae.selectionStart, end: ae.selectionEnd
      };
    }
    const st = el.scrollTop, sl = el.scrollLeft;
    nativeInnerHTML.set.call(el, next);
    if (st && el.scrollTop !== st) el.scrollTop = st;
    if (sl && el.scrollLeft !== sl) el.scrollLeft = sl;
    if (focus) {
      let target = null;
      try {
        if (focus.id) target = el.querySelector('[id="' + focus.id + '"]');
        if (!target && focus.key) target = el.querySelector('[data-pr-focus="' + focus.key + '"]');
        if (!target && focus.name) target = el.querySelector('[name="' + focus.name + '"]');
      } catch (e) { /* ignore */ }
      if (target && typeof target.focus === 'function') {
        target.focus({ preventScroll: true });
        if (focus.start != null && typeof target.setSelectionRange === 'function') {
          try { target.setSelectionRange(focus.start, focus.end); } catch (e) { /* ignore */ }
        }
      }
    }
    el.__prHtml = next;
    el.__prSig = sig == null ? null : sig;
    log({ op: 'patch', source: src, target: name, bytes: next.length, ms: +(performance.now() - t0).toFixed(2) });
    if (el.id === 'content' || (el.closest && el.closest('#content'))) scheduleDecorators();
    return true;
  }

  /* 原位替换元素：与 outerHTML 语义一致，但经过统一写入口与 trace */
  const nativeOuterHTML = Object.getOwnPropertyDescriptor(Element.prototype, 'outerHTML');
  function patchOuter(el, html, opts) {
    if (!el) return false;
    opts = opts || {};
    const next = String(html == null ? '' : html);
    const src = opts.source || source;
    const name = label(el);
    if (!opts.force && el.__prOuter === next && el.isConnected) {
      log({ op: 'skip', why: 'same', source: src, target: name });
      return false;
    }
    const t0 = performance.now();
    const inContent = el.id === 'content' || (el.parentElement && (el.parentElement.id === 'content' || el.parentElement.closest('#content')));
    nativeOuterHTML.set.call(el, next);
    el.__prOuter = next;
    log({ op: 'outer', source: src, target: name, bytes: next.length, ms: +(performance.now() - t0).toFixed(2) });
    if (inContent) scheduleDecorators();
    return true;
  }

  /* 追加片段：与 insertAdjacentHTML('beforeend') 语义一致，但经过统一写入口与 trace */
  function append(el, html, opts) {
    if (!el) return false;
    const next = String(html == null ? '' : html);
    const src = (opts && opts.source) || source;
    const t0 = performance.now();
    el.insertAdjacentHTML('beforeend', next);
    el.__prHtml = null;
    el.__prSig = null;
    log({ op: 'append', source: src, target: label(el), bytes: next.length, ms: +(performance.now() - t0).toFixed(2) });
    if (el.id === 'content' || (el.closest && el.closest('#content'))) scheduleDecorators();
    return true;
  }

  /* 实时档：只写变化的文本，绝不替换容器 */
  function patchText(el, value) {
    if (!el) return false;
    const next = String(value == null ? '' : value);
    if (el.textContent === next) return false;
    el.textContent = next;
    log({ op: 'text', source: source, target: label(el), value: next.slice(0, 60) });
    return true;
  }

  /* 数值/样式档：只写变化的 CSS 变量 */
  function patchVar(el, name, value) {
    if (!el) return false;
    const next = String(value == null ? '' : value);
    if (el.style.getPropertyValue(name) === next) return false;
    el.style.setProperty(name, next);
    log({ op: 'var', source: source, target: label(el), name: name, value: next });
    return true;
  }

  /* 拦截 #content.innerHTML：旧页面即便直接赋值，也自动进入同一写入口与 trace */
  function installContentGuard() {
    const c = document.getElementById('content');
    if (!c || c.__prGuarded) return;
    Object.defineProperty(c, 'innerHTML', {
      configurable: true,
      get() { return nativeInnerHTML.get.call(this); },
      set(v) { patch(this, v, { source: source }); }
    });
    c.__prGuarded = true;
  }

  /* 唯一装饰调度：同帧微任务合并，顺序固定，装饰函数须幂等 */
  function onPatch(fn, opts) {
    if (typeof fn !== 'function') return;
    decorators.push({ fn: fn, debounce: (opts && opts.debounce) || 0, priority: (opts && opts.priority) || 0, timer: 0 });
    decorators.sort((a, b) => a.priority - b.priority);
  }
  function scheduleDecorators() {
    if (decorScheduled) return;
    decorScheduled = true;
    const run = () => {
      try {
        for (const d of decorators) {
          if (d.debounce) {
            clearTimeout(d.timer);
            d.timer = setTimeout(() => { try { d.fn(); } catch (e) { log({ op: 'decorator-error', error: String(e && e.message || e) }); } }, d.debounce);
          } else {
            try { d.fn(); } catch (e) { log({ op: 'decorator-error', error: String(e && e.message || e) }); }
          }
        }
      } finally {
        /* 同帧微任务合并后释放闸门，否则后续重绘的装饰（滑块箭头/下拉等）永久失效 */
        decorScheduled = false;
      }
    };
    if (Vue && Vue.nextTick) Vue.nextTick(run); else Promise.resolve().then(run);
  }

  /* 单飞 + 序号丢弃 + 过期响应拦截 */
  function runJob(job, kind) {
    /* 任务定义为 { interval, run } 对象（见各页 register），取其中的 run 执行；
       兼容早期直接传函数的写法，避免任何历史调用失效。 */
    const spec = job[kind];
    const fn = spec && typeof spec === 'object' ? spec.run : spec;
    if (typeof fn !== 'function') return;
    const key = job.id + ':' + kind;
    const seq = (seqs.get(key) || 0) + 1;
    seqs.set(key, seq);
    if (inflight.has(key)) {
      if (kind !== 'live') inflight.get(key).pending = true;
      return;
    }
    const rec = { seq: seq, pending: false };
    inflight.set(key, rec);
    const ctx = {
      seq: seq,
      isCurrent() { return seqs.get(key) === seq; },
      section() { return state.section; }
    };
    setSource(job.id + ':' + kind);
    let out;
    try { out = fn(ctx); } catch (e) { log({ op: 'error', source: job.id + ':' + kind, error: String(e && e.message || e) }); }
    const finish = () => {
      inflight.delete(key);
      if (rec.pending && seqs.get(key) === seq) { rec.pending = false; runJob(job, kind); }
    };
    if (out && typeof out.then === 'function') {
      out.catch((e) => log({ op: 'error', source: job.id + ':' + kind, error: String(e && e.message || e) })).finally(finish);
    } else finish();
  }

  /* 任务型高频定时器（如拓扑流动画 80ms）：唯一允许的高频 setInterval 出口，
     统一登记、标注来源、单飞重入保护、可见性与自动刷新开关 */
  const timers = new Set();
  function interval(fn, ms, opts) {
    opts = typeof opts === 'object' && opts ? opts : { ignoreHidden: !!opts };
    const src = opts.source || 'interval';
    let busy = false;
    const id = setInterval(() => {
      if (!opts.ignoreHidden && document.hidden) return;
      if (opts.autoRefresh && !state.autoRefresh) return;
      if (opts.singleFlight !== false) {
        if (busy) return;
        busy = true;
      }
      const prev = source;
      setSource(src);
      try {
        const out = fn();
        if (out && typeof out.then === 'function') {
          out.catch((e) => log({ op: 'error', source: src, error: String(e && e.message || e) })).finally(() => { busy = false; });
        } else busy = false;
      } catch (e) {
        busy = false;
        log({ op: 'error', source: src, error: String(e && e.message || e) });
      } finally {
        setSource(prev);
      }
    }, ms);
    const rec = {
      id: id, source: src, ms: ms,
      stop() { clearInterval(id); timers.delete(rec); log({ op: 'timer-stop', source: src, ms: ms }); }
    };
    timers.add(rec);
    log({ op: 'timer-start', source: src, ms: ms });
    return rec;
  }

  function register(spec) {
    if (!spec || typeof spec !== 'object') return null;
    const job = Object.assign({ id: 'job-' + jobs.length, interval: 0, autoRefresh: false, defer: false }, spec);
    if (!spec.poll && !spec.live) return null;
    jobs.push(job);
    return {
      trigger(kind) { return runJob(job, kind || 'poll'); },
      unregister() { const i = jobs.indexOf(job); if (i >= 0) jobs.splice(i, 1); }
    };
  }

  /* 由 app.js 路由与开关同步当前上下文到 Vue 响应式状态中心（白名单字段，避免塞入大对象） */
  function sync(patchState) {
    if (!patchState) return;
    for (const k of SYNC_KEYS) {
      if (patchState[k] !== undefined) state[k] = patchState[k];
    }
  }

  /* 派生展示口径：全站只有一份实现，业务页只读结果再 patch */
  function defineComputed(name, getter) {
    if (typeof getter !== 'function') return null;
    if (Vue && Vue.computed) {
      derived[name] = globalScope ? globalScope.run(() => Vue.computed(getter)) : Vue.computed(getter);
    }
    return derived[name] || null;
  }
  defineComputed('activeVpnServices', () => (state.vpnServices || []).filter((x) => x && x.on).map((x) => x.id));
  defineComputed('activeVpnCount', () => (state.vpnServices || []).filter((x) => x && x.on).length);
  defineComputed('vpnServiceSummary', () => {
    const list = state.vpnServices || [];
    const wgOn = list.filter((x) => x && x.group === 'wg' && x.on).length;
    const pppOn = list.filter((x) => x && x.group === 'ppp' && x.on).length;
    const enabled = wgOn + pppOn;
    const denom = enabled || 1;
    return {
      wgOn, pppOn, enabled, denom,
      wgPct: (wgOn / denom * 100).toFixed(1),
      pppPct: (pppOn / denom * 100).toFixed(1)
    };
  });
  defineComputed('ifaceTopLoad', () => {
    const rows = (state.ifaceRates || [])
      .map((i) => ({ name: i.name || '—', rate: (Number(i.rxBps) || 0) + (Number(i.txBps) || 0) }))
      .filter((x) => x.rate > 0).sort((a, b) => b.rate - a.rate);
    if (!rows.length) return null;
    const total = rows.reduce((s, x) => s + x.rate, 0);
    return { rows: rows.slice(0, 3), total, top: rows[0], topPct: Math.round(rows[0].rate / total * 100) };
  });

  /* 统一相对时间口径：兼容毫秒/秒时间戳与 ROS 日期字符串，保留双语 */
  function relTime(v, L) {
    if (v == null || v === '') return '—';
    const tr = typeof L === 'function' ? L : (zh, en) => zh;
    let t;
    if (typeof v === 'number') t = v < 1e12 ? v * 1000 : v;
    else {
      const s = String(v).trim();
      if (!s) return '—';
      t = Date.parse(s.replace(' ', 'T'));
    }
    if (!Number.isFinite(t) || t > Date.now()) return String(v);
    const mins = Math.floor((Date.now() - t) / 60000);
    if (mins < 1) return tr('刚刚', 'just now');
    if (mins < 60) return mins + tr(' 分钟前', ' min ago');
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + tr(' 小时前', ' h ago');
    return Math.floor(hours / 24) + tr(' 天前', ' days ago');
  }

  /* 精确联动：全局 watch 常驻，页面 watch 随切页自动回收，避免监听泄漏 */
  function watchGlobal(getter, cb, opts) {
    if (!Vue || !Vue.watch || !globalScope) return () => {};
    return globalScope.run(() => Vue.watch(getter, cb, opts));
  }
  function watchPage(getter, cb, opts) {
    if (!Vue || !Vue.watch || !pageScope) return () => {};
    return pageScope.run(() => Vue.watch(getter, cb, opts));
  }
  function resetPageScope() {
    if (pageScope) pageScope.stop();
    pageScope = Vue && Vue.effectScope ? Vue.effectScope(true) : null;
    log({ op: 'scope-reset', source: 'route:render' });
  }

  /* Vue 孤岛组件：仅挂载在独立容器，由本运行时统一登记与 trace；
     数据由 PageRuntime 喂入，不自行开定时器或拉高频接口 */
  function mountIsland(name, el, options) {
    if (!Vue || !el) return null;
    if (islands.has(name)) return islands.get(name);
    const instance = Vue.createApp(options);
    instance.mount(el);
    const rec = { name, el, instance };
    islands.set(name, rec);
    log({ op: 'island-mount', source: 'island:' + name, target: label(el) });
    return rec;
  }
  function islandsList() { return Array.from(islands.keys()); }

  /* 每 500ms 单一心跳：覆盖 1/2/3/5/6/8/30s 全部频率，回调仅比较时间戳 */
  function tick() {
    const now = Date.now();
    if (document.hidden) return;
    state.tick = now;
    for (const job of jobs) {
      if (job.autoRefresh && !state.autoRefresh) continue;
      if (job.sections && job.sections.indexOf(state.section) < 0) continue;
      if (job.guard && !job.guard()) continue;
      const defer = job.defer && typeof window.__uiShouldDeferRefresh === 'function' && window.__uiShouldDeferRefresh();
      if (job.live && (!job.live.interval || now - (job.liveAt || 0) >= job.live.interval)) {
        job.liveAt = now;
        runJob(job, 'live');
      }
      if (job.poll && !defer && (!job.poll.interval || now - (job.pollAt || 0) >= job.poll.interval)) {
        job.pollAt = now;
        runJob(job, 'poll');
      }
    }
  }

  function start() {
    if (started) return;
    started = true;
    installContentGuard();
    if (typeof MutationObserver === 'function') {
      new MutationObserver(scheduleDecorators).observe(document.body, { childList: true, subtree: true });
    }
    setInterval(tick, 500);
    tick();
  }

  window.PageRuntime = {
    version: '2.0',
    vue: Vue ? Vue.version : null,
    state: state,
    scope: globalScope,
    app: host,
    watch: Vue && Vue.watch ? Vue.watch.bind(Vue) : null,
    computed: Vue && Vue.computed ? Vue.computed.bind(Vue) : null,
    nextTick: Vue && Vue.nextTick ? Vue.nextTick.bind(Vue) : (fn) => Promise.resolve().then(fn),
    derived: derived,
    defineComputed: defineComputed,
    relTime: relTime,
    watchGlobal: watchGlobal,
    watchPage: watchPage,
    resetPageScope: resetPageScope,
    mountIsland: mountIsland,
    islands: islandsList,
    patch: patch,
    patchOuter: patchOuter,
    append: append,
    patchText: patchText,
    patchVar: patchVar,
    onPatch: onPatch,
    register: register,
    interval: interval,
    timerCount() { return timers.size; },
    jobCount() { return jobs.length; },
    sync: sync,
    setSource: setSource,
    currentSource: currentSource,
    trace: trace,
    start: start
  };
  window.__RENDER_TRACE__ = trace;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
