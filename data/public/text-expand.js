'use strict';
/* ============================================================
   Text Expand · 长文本两行截断 + 展开/收起（全局）
   - 作用于所有 .rf-expand：日志消息、规则备注等长文本列
   - capture 阶段拦截按钮点击，阻止行点击展开详情
   - MutationObserver 监听 #content 变化，测量溢出后决定是否显示“展开”
   - 按钮文案由渲染时写入 data-more / data-less，不依赖全局 L
   ============================================================ */
(function () {
  const SEL = '.rf-expand';
  let timer = 0;

  function tune() {
    const c = document.getElementById('content');
    if (!c) return;
    c.querySelectorAll(SEL).forEach((box) => {
      const text = box.querySelector('.rf-expand-text');
      const more = box.querySelector('.rf-expand-more');
      if (!text || !more) return;
      const wasOpen = box.classList.contains('open');
      if (wasOpen) box.classList.remove('open'); /* 临时收起以测量真实高度 */
      const overflow = text.scrollHeight > text.clientHeight + 1;
      more.style.display = overflow ? '' : 'none';
      if (wasOpen) box.classList.add('open');
    });
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(tune, 60); /* 防抖：等 DOM 与样式稳定 */
  }

  /* 点击“展开/收起”：capture 阶段拦截，阻止行点击打开详情 */
  document.addEventListener('click', (e) => {
    const exp = e.target.closest && e.target.closest('[data-rf-expand]');
    if (!exp) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const box = exp.closest(SEL);
    if (!box) return;
    const open = box.classList.toggle('open');
    exp.textContent = open ? (exp.dataset.less || '收起') : (exp.dataset.more || '展开');
  }, true);

  function observe() {
    const c = document.getElementById('content');
    if (!c) { setTimeout(observe, 200); return; }
    const mo = new MutationObserver(schedule);
    mo.observe(c, { childList: true, subtree: true });
    schedule();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observe);
  else observe();

  window.tuneTextExpands = tune;
})();
