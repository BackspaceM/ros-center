'use strict';
/* ============================================================
   UI v2 · 共享弹窗 / 菜单 / Toast（设计稿交互）
   ============================================================ */
(function () {
  const esc = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  let backdrop = null, menuEl = null, menuFor = null, toastWrap = null;
  /* 最近一次指针坐标（含移动端触摸）：供表格行点击弹出的菜单定位到鼠标/触点，而不是锚点按钮。
     只在按下后的短时间窗口内视为「本次点击」，避免键盘/程序触发的菜单误用旧坐标。 */
  let lastPointer = { x: 0, y: 0, t: 0 };
  document.addEventListener('pointerdown', (e) => {
    if (e.isPrimary !== false) lastPointer = { x: e.clientX, y: e.clientY, t: Date.now() };
  }, true);

  function closeModal() {
    if (!backdrop) return;
    backdrop.remove();
    backdrop = null;
    document.body.classList.remove('ui-modal-open');
  }

  function openModal(opts) {
    closeMenu();
    closeModal();
    const o = opts || {};
    /* 兼容设计稿 actions:[{label,cls,primary,onClick}] 与现有 buttons:[{label,kind,...}] */
    const actionList = Array.isArray(o.actions)
      ? o.actions.map((a) => a && ({
          label: a.label,
          kind: a.cls || (a.danger ? 'danger' : a.primary ? 'primary' : ''),
          onClick: a.onClick,
          keepOpen: a.keepOpen,
        }))
      : Array.isArray(o.buttons) ? o.buttons : [];
    backdrop = document.createElement('div');
    backdrop.className = 'ui-backdrop';
    const buttons = actionList.map((b, i) => b
      ? `<button class="ui-btn ${esc(b.kind || '')}" type="button" data-btn="${i}">${esc(b.label || '')}</button>`
      : '').join('');
    PageRuntime.patch(backdrop, `<div class="ui-modal${o.wide ? ' wide' : ''}" role="dialog" aria-modal="true">
      <div class="ui-modal-head">
        <div><h3>${esc(o.title || '')}</h3>${o.sub ? `<p>${esc(o.sub)}</p>` : ''}</div>
        <button class="ui-x" type="button" data-ui-close data-close aria-label="Close">×</button>
      </div>
      <div class="ui-modal-body">${o.body || ''}</div>
      <div class="ui-modal-foot">${o.footLeft ? `<span class="ui-foot-left">${esc(o.footLeft)}</span>` : ''}${o.foot || ''}${buttons}</div>
    </div>`);
    document.body.appendChild(backdrop);
    document.body.classList.add('ui-modal-open');
    /* 点弹窗外（遮罩空白处）关闭；点弹窗内容不关闭；✕/取消/ESC 亦可关闭 */
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) { closeModal(); return; }
      if (e.target.closest('[data-ui-close]') || e.target.closest('[data-close]')) closeModal();
    });
    const modal = backdrop.querySelector('.ui-modal');
    const bodyEl = modal.querySelector('.ui-modal-body');
    if (actionList.length) {
      backdrop.querySelectorAll('[data-btn]').forEach((btn) => {
        btn.onclick = async () => {
          const def = actionList[Number(btn.dataset.btn)];
          if (!def) return;
          if (!def.keepOpen) closeModal();
          if (typeof def.onClick === 'function') await def.onClick(modal);
        };
      });
    }
    /* 返回值既是 DOM（兼容现有 onMount/querySelector），又带设计稿 api 形态 */
    modal.overlay = backdrop;
    modal.body = bodyEl;
    modal.close = closeModal;
    modal.api = { overlay: backdrop, body: bodyEl, close: closeModal };
    if (typeof o.onMount === 'function') o.onMount(modal);
    return modal;
  }

  /* ---------- 表单字段与校验（设计稿 actions.js 行为） ---------- */
  function fieldHtml(field) {
    const f = field || {};
    const key = esc(f.key || '');
    const numAttr = (n, name) => (n == null ? '' : ` ${name}="${esc(n)}"`);
    const attrs = `name="${key}" autocomplete="off"${f.required ? ' required' : ''}${f.disabled ? ' disabled' : ''}${numAttr(f.min, 'min')}${numAttr(f.max, 'max')}${numAttr(f.step, 'step')}`;
    let input = '';
    if (f.type === 'heading') {
      return `<div class="ui-field ui-heading full"><b>${esc(f.label || '')}</b>${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</div>`;
    }
    if (f.type === 'switch') {
      return `<label class="ui-field ui-switch-row">
        <span class="sw-txt"><b>${esc(f.label || '')}</b>${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</span>
        <input type="checkbox" name="${key}"${f.value === false ? '' : ' checked'}>
        <i class="sw-rail"></i></label>`;
    }
    if (f.type === 'static') {
      return `<label class="ui-field ui-static"><span>${esc(f.label || '')}</span><b>${esc(f.value == null || f.value === '' ? '—' : f.value)}</b>${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</label>`;
    }
    if (f.type === 'select') {
      const options = (f.options || []).map((op) => {
        const value = typeof op === 'object' ? op.value : op;
        const label = typeof op === 'object' ? op.label : op;
        return `<option value="${esc(value)}"${String(value) === String(f.value) ? ' selected' : ''}>${esc(label)}</option>`;
      }).join('');
      input = `<select ${attrs}>${options}</select>`;
    } else if (f.type === 'textarea') {
      input = `<textarea ${attrs} placeholder="${esc(f.placeholder || '')}">${esc(f.value == null ? '' : f.value)}</textarea>`;
    } else {
      input = `<input type="${esc(f.type || 'text')}" ${attrs} value="${esc(f.value == null ? '' : f.value)}" placeholder="${esc(f.placeholder || '')}">`;
    }
    return `<label class="ui-field${f.full ? ' full' : ''}${f.disabled ? ' is-disabled' : ''}"><span>${esc(f.label || '')}${f.required ? '<em>*</em>' : ''}</span>${input}${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</label>`;
  }

  function submitFields(host, fields, callback) {
    const root = (host && (host.overlay || host.querySelector)) ? (host.overlay || host) : document;
    const values = {};
    let firstInvalid = null;
    (fields || []).forEach((field) => {
      if (!field || !field.key) return;
      const input = root.querySelector(`[name="${field.key}"]`);
      const wrap = input ? input.closest('.ui-field') : null;
      if (wrap) wrap.classList.remove('is-invalid');
      if (!input) return;
      if (field.type === 'switch') { values[field.key] = input.checked; return; }
      const value = String(input.value == null ? '' : input.value).trim();
      values[field.key] = value;
      if (field.required && !value) {
        if (wrap) wrap.classList.add('is-invalid');
        if (!firstInvalid) firstInvalid = input;
      }
    });
    if (firstInvalid) {
      firstInvalid.focus();
      toast('请补全必填项', '标有 * 的字段不能为空。', 'warn');
      return false;
    }
    /* 透传 callback 的返回值：onSubmit async 返回 false 表示保存失败/校验失败，保留弹窗 */
    if (typeof callback === 'function') return callback(values, host);
    return true;
  }

  function openForm(opts) {
    const o = opts || {};
    const fields = o.fields || [];
    const body = (o.note ? `<div class="ui-form-note">${esc(o.note)}</div>` : '') +
      `<div class="ui-fields">${fields.map(fieldHtml).join('')}</div>`;
    const modal = openModal({
      title: o.title, sub: o.sub, body,
      actions: [
        { label: o.cancelLabel || '取消' },
        { label: o.submitLabel || '保存', cls: 'primary', primary: true, keepOpen: true, onClick: async (m) => {
          const btn = m.querySelector('[data-btn="1"]');
          const result = await submitFields(m, fields, (values) => {
            if (typeof o.onSubmit === 'function') return o.onSubmit(values, m);
            return true;
          });
          /* 校验失败（submitFields 返回 false）或 onSubmit 显式返回 false：保留弹窗让用户修改；否则关闭 */
          if (result !== false) closeModal();
          if (btn && btn.isConnected) { btn.disabled = false; }
        } },
      ],
      onMount: o.onMount,
    });
    modal.querySelectorAll('.ui-field input,.ui-field select,.ui-field textarea').forEach((input) => {
      const clear = () => { const w = input.closest('.ui-field'); if (w) w.classList.remove('is-invalid'); };
      input.addEventListener('input', clear);
      input.addEventListener('change', clear);
    });
    return modal;
  }

  function openConfirm(opts) {
    const o = opts || {};
    return openModal({
      title: o.title, sub: o.sub || '操作确认',
      body: `<div class="ui-warning"><b>${esc(o.warningTitle || '请确认')}</b>${esc(o.message || '')}</div>`,
      actions: [
        { label: o.cancelLabel || '取消' },
        { label: o.confirmLabel || '确认', cls: o.danger ? 'danger' : 'primary', onClick: () => {
          if (typeof o.onConfirm === 'function') o.onConfirm();
        } },
      ],
    });
  }

  function closeMenu() {
    if (menuEl) { menuEl.remove(); menuEl = null; menuFor = null; }
  }

  function openMenu(anchor, items, opts) {
    closeMenu();
    if (!anchor) return;
    const o = opts || {};
    menuFor = anchor;
    menuEl = document.createElement('div');
    menuEl.className = 'ui-menu' + (o.wide ? ' ui-menu-wide' : '');
    const rows = (items || []).map((it) => {
      if (!it) return '';
      if (it.sep) return '<div class="ui-menu-sep"></div>';
      if (it.label && it.head) return it.label;
      if (it.html) return it.html;
      const main = it.sub
        ? `<span class="ui-mi-main"><b${it.label ? ` title="${esc(it.label)}"` : ''}>${esc(it.label || '')}</b><small title="${esc(it.sub)}">${esc(it.sub)}</small></span>`
        : `<span>${esc(it.label || '')}</span>`;
      return `<button class="ui-menu-item${it.danger ? ' danger' : ''}${it.checked ? ' checked' : ''}${it.current ? ' is-current' : ''}" type="button"${it.disabled ? ' disabled' : ''}>
        ${it.checkSlot ? `<span class="ui-check">${it.checked ? '✓' : ''}</span>` : it.dot ? `<span class="ui-mi-dot ${esc(it.dot)}"></span>` : it.icon ? `<svg class="i" style="width:14px;height:14px"><use href="#${esc(it.icon)}"/></svg>` : ''}
        ${main}${it.badge ? `<span class="ui-k">${esc(it.badge)}</span>` : it.key ? `<span class="ui-k">${esc(it.key)}</span>` : ''}${it.checked && !it.checkSlot ? '<svg class="i ui-mi-check" style="width:14px;height:14px"><use href="#i-check"/></svg>' : ''}</button>`;
    }).join('');
    PageRuntime.patch(menuEl, (o.head || '') + rows);
    if (o.wide) menuEl.classList.add('ui-menu-wide');
    document.body.appendChild(menuEl);
    const mw = menuEl.offsetWidth, mh = menuEl.offsetHeight;
    const box = anchor.getBoundingClientRect();
    let left, top;
    const fresh = (Date.now() - lastPointer.t) < 600 && (lastPointer.x || lastPointer.y);
    if (o.followPointer !== false && fresh && !o.alignLeft && !o.wide) {
      /* 表格行点击：菜单跟随鼠标/触点，从点击处向右下展开；空间不足则向上/向左翻转 */
      const px = lastPointer.x, py = lastPointer.y;
      left = px + 4;
      top = py + 4;
      if (left + mw > window.innerWidth - 8) left = Math.max(8, px - mw - 4);
      if (top + mh > window.innerHeight - 8) top = Math.max(8, py - mh - 4);
    } else {
      /* 铃铛/头像/宽菜单等锚定型：保持对齐按钮的传统定位 */
      left = o.alignLeft ? box.left : box.right - mw;
      top = box.bottom + 5;
      if (top + mh > window.innerHeight - 8) top = Math.max(8, box.top - mh - 5);
      left = Math.max(8, Math.min(window.innerWidth - mw - 8, left));
    }
    menuEl.style.left = left + 'px';
    menuEl.style.top = top + 'px';
    if (typeof o.onMount === 'function') { try { o.onMount(menuEl); } catch (e) { /* ignore */ } }
    menuEl.querySelectorAll('.ui-menu-item').forEach((el, idx) => {
      const real = (items || []).filter((x) => x && !x.sep && !x.html && !x.head);
      const item = real[idx];
      if (!item) return;
      el.onclick = () => {
        if (item.keepOpen !== true) closeMenu();
        if (typeof item.action === 'function') item.action();
      };
    });
    const outside = (e) => {
      if (menuEl && !menuEl.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) {
        closeMenu();
        document.removeEventListener('pointerdown', outside, true);
      }
    };
    setTimeout(() => document.addEventListener('pointerdown', outside, true), 0);
  }

  /* 兼容 toast(msg, kind) 与 toast(title, desc, kind) 两种签名 */
  function toast(msg, descOrKind, maybeKind) {
    const KINDS = ['success', 'warn', 'danger', 'error', 'info', 'ok'];
    let title = msg, desc = '', kind = '';
    if (KINDS.indexOf(String(descOrKind || '')) >= 0) kind = String(descOrKind);
    else if (descOrKind != null && descOrKind !== '') { desc = String(descOrKind); kind = String(maybeKind || ''); }
    if (kind === 'ok') kind = 'success';
    if (kind === 'error') kind = 'danger';
    if (!toastWrap) {
      toastWrap = document.createElement('div');
      toastWrap.className = 'ui-toast-wrap';
      document.body.appendChild(toastWrap);
    }
    /* 与设计稿一致的 SVG 图标：成功 check、警告/危险 alert、信息 bell */
    const icon = { success: 'i-check', ok: 'i-check', warn: 'i-alert', danger: 'i-alert', error: 'i-alert', info: 'i-bell' }[kind] || 'i-bell';
    const el = document.createElement('div');
    el.className = 'ui-toast toast-' + (kind || 'info');
    PageRuntime.patch(el, `<span class="ui-toast-ico"><svg class="i" aria-hidden="true"><use href="#${icon}"/></svg></span>
      <div class="ui-toast-copy"><b>${esc(title)}</b>${desc ? `<p>${esc(desc)}</p>` : ''}</div>
      <button class="ui-toast-x" type="button" aria-label="Close">×</button>
      <span class="ui-toast-progress"></span>`);
    const dismiss = () => { if (!el.isConnected) return; el.classList.add('is-out'); setTimeout(() => el.remove(), 200); };
    el.querySelector('.ui-toast-x').onclick = dismiss;
    toastWrap.appendChild(el);
    const timer = setTimeout(dismiss, 3200);
    el.addEventListener('mouseenter', () => { clearTimeout(timer); });
    el.addEventListener('mouseleave', () => { setTimeout(dismiss, 900); });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (menuEl) closeMenu();
      else if (backdrop) closeModal();
    }
  });
  window.addEventListener('resize', closeMenu);
  window.addEventListener('scroll', closeMenu, true);
  window.closeMenu = closeMenu;

  window.UI = { openModal, closeModal, openMenu, closeMenu, toast, esc, fieldHtml, submitFields, openForm, openConfirm };
})();