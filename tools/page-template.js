/* ============================================================
   新页面模板 · 复制到 data/public/<name>-v3.js 后按注释替换

   必须遵守的四条不变量（由 tools/check-ui-runtime.py 在 CI 强制）：
     1. 定时只走 PageRuntime.register / PageRuntime.interval，不写裸 setInterval
     2. DOM 写入只走 PageRuntime.patch / patchOuter / append / patchText / patchVar
     3. 装饰只走 PageRuntime.onPatch，不写裸 MutationObserver
     4. 滑块滚动由 tabs-nav.js 协调，不写裸 scrollLeft =
   可选：用 PageRuntime.state / computed / watch 管理派生状态（Vue 3），
        但仍通过上述写入口更新屏幕，保证单入口调度与可观测性。
   ============================================================ */
(function () {
  'use strict';

  const R = window.PageRuntime;
  if (!R) return;

  /* 可选：派生状态由 Vue computed 统一计算，避免各处手写口径不一致 */
  const summary = R.computed
    ? R.computed(() => ({
        section: R.state.section,
        autoRefresh: R.state.autoRefresh
      }))
    : null;

  /* 注册配置轮询与实时帧：由唯一 500ms 心跳按 interval 调度 */
  R.register({
    id: 'mypage:core',                 // 必填，用于 __RENDER_TRACE__ 定位
    sections: ['mySection'],           // 与 catalog.json 的 section 名一致
    poll: {
      interval: 8000,                  // 配置类：8000ms
      autoRefresh: true,
      async run(ctx) {
        if (!ctx.isCurrent()) return;  // 过期响应守卫
        const res = await fetch('/api/config?section=' + encodeURIComponent(ctx.section()));
        if (!res.ok || !ctx.isCurrent()) return;
        const data = await res.json();
        const html = String((data && data.ok) ? '已加载' : '加载失败');
        R.patch(document.getElementById('mypage-summary'), html, {
          source: 'mypage:poll',
          sig: html                    // 签名去重：内容不变则不写屏幕
        });
      }
    },
    live: {
      interval: 1000,                  // 实时帧：1000ms，只写变化的文本/变量
      async run(ctx) {
        if (!ctx.isCurrent()) return;
        const res = await fetch('/api/live?section=' + encodeURIComponent(ctx.section()));
        if (!res.ok || !ctx.isCurrent()) return;
        const data = await res.json();
        R.patchText(document.getElementById('mypage-rate'), data.rate ?? '--');
      }
    }
  });

  /* 可选：仅当有必须高频运行的任务时才用 interval，且必须标注 source */
  // const timer = R.interval(() => {}, 500, { source: 'mypage:tick', autoRefresh: true });

  /* 可选：页面写入后需要幂等装饰时统一挂到 onPatch */
  // R.onPatch(() => {}, { priority: 10, debounce: 0 });

  /* 派生状态示例（不直接改屏幕，仅参与计算） */
  void summary;
})();
