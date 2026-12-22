'use strict';
/* 检查更新：一屏总览（状态 + 操作 + 进度）、按运行方式收敛内容 */
(function () {
  const MARK_KEY = 'ros-self-updating';
  const ic = (id) => `<svg class="i" aria-hidden="true"><use href="#i-${id}"/></svg>`;
  let applyingTimer = null;
  let runCheck = null;   // 由 mount 注入，合并页重绘后重新绑定「立即检查」

  function fmtTime(s) {
    if (!s) return '—';
    const d = new Date(s);
    return isNaN(d.getTime()) ? '—' : d.toLocaleString();
  }
  function fmtSize(n) {
    const v = Number(n) || 0;
    return v > 1024 * 1024 ? (v / 1024 / 1024).toFixed(1) + ' MB' : (v / 1024).toFixed(0) + ' KB';
  }
  function badge(text, kind) {
    return `<span class="upd-badge ${kind || ''}">${esc(text)}</span>`;
  }
  function kindLabel(kind) {
    return { docker: 'Docker', desktop: L('桌面版', 'Desktop app'), source: L('源码运行', 'Source') }[kind] || kind || '—';
  }
  function scanRow(label, value, tag) {
    return `<div class="ui-scan-row"><span>${esc(label)}</span>${tag ? `<span class="tag">${esc(tag)}</span>` : `<b>${esc(value)}</b>`}</div>`;
  }

  /* ---------- 检查更新弹窗：复刻「设备与固件 · 检查更新」的扫描卡设计 ---------- */
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  async function checkUpdatesModal() {
    if (!window.UI || !UI.openModal) return;
    const cache = window.__updCache || {};
    const rt = cache.runtime || {}, cfg = cache.config || {};
    const kind = rt.selfUpdate || (cache.limits && cache.limits.selfUpdateKind) || rt.runtime || 'source';
    const kindDefault = kind === 'docker' ? 'dockerhub' : 'github';
    const src = (cache.limits && cache.limits.source) || cfg.effectiveSource
      || (cfg.source && cfg.source !== 'auto' ? cfg.source : kindDefault);
    const srcLabel = src === 'dockerhub' ? 'Docker Hub' : 'GitHub Releases';
    const curVer = rt.version || '—';
    const customEp = !!(cfg.endpoint || '');
    const spin = `<span class="scan-spin">${ic('refresh')}</span>`;
    const steps = [
      ['mode', L('识别运行方式', 'Detect runtime')],
      ['conn', L('连接更新源', 'Connect update source')],
      ['fetch', L('获取最新发布', 'Fetch latest release')],
      ['cmp', L('对比版本', 'Compare versions')]
    ];
    const labelOf = (id) => (steps.find((s) => s[0] === id) || ['', ''])[1];
    const stepRow = (id, busy) => `<div class="ui-scan-row${busy ? ' is-busy' : ''}" data-upd-step="${id}"><span class="scan-name">${esc(labelOf(id))}</span><b>${spin}${esc(L('等待中…', 'Waiting…'))}</b></div>`;
    const modal = UI.openModal({
      title: L('检查更新', 'Check updates'), sub: L('ROS Center · 扫描控制台版本', 'ROS Center · scan console version'),
      body: `<div class="ui-scan">
        <div class="ui-scan-head"><b id="updScanTitle">${esc(L('正在检查更新…', 'Checking for updates…'))}</b><span id="updScanPct">0 / ${steps.length}</span></div>
        <div class="ui-scan-bar" id="updScanBar"><i></i></div>
        <div class="ui-scan-results" id="updScanRows">${steps.map((s) => stepRow(s[0], false)).join('')}</div>
      </div>`,
      actions: [{ label: L('关闭', 'Close') }]
    });
    const bodyEl = modal.body || modal;
    const rowsBox = bodyEl.querySelector('#updScanRows');
    const titleEl = bodyEl.querySelector('#updScanTitle');
    const pctEl = bodyEl.querySelector('#updScanPct');
    const barEl = bodyEl.querySelector('#updScanBar');
    let done = 0;
    const stepDone = (id, html) => {
      const row = rowsBox && rowsBox.querySelector('[data-upd-step="' + id + '"]');
      if (row) {
        row.classList.remove('is-busy');
        PageRuntime.patch(row, `<span class="scan-name">${esc(labelOf(id))}</span>` + html);
      }
      done++; if (pctEl) pctEl.textContent = done + ' / ' + steps.length;
    };
    const stepBusy = (id, html) => {
      const row = rowsBox && rowsBox.querySelector('[data-upd-step="' + id + '"]');
      if (!row) return;
      row.classList.add('is-busy');
      PageRuntime.patch(row, `<span class="scan-name">${esc(labelOf(id))}</span>` + (html || `<b>${spin}${esc(L('检测中…', 'Checking…'))}</b>`));
    };

    stepDone('mode', `<b>${esc(kindLabel(kind) + (rt.platform ? ' · ' + rt.platform : ''))}</b>`);
    const pending = api('/api/update/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then((r) => ({ r, err: '' }))
      .catch((e) => ({ r: null, err: (e && e.message) || L('检查失败', 'Check failed') }));
    await sleepMs(360);
    stepBusy('conn', `<b>${spin}${esc(srcLabel + (customEp ? ' · ' + L('自定义端点', 'custom endpoint') : ''))}</b>`);
    const { r, err } = await pending;
    const st = (r && r.status) || {};
    const latest = st.latest || {};
    const latestV = latest.version || '';
    const hasUp = !!st.hasUpdate;
    const failMsg = err || st.error || '';
    const cfgNow = (r && r.config) || cfg;
    const effSrc = st.source || cfgNow.effectiveSource || (cfgNow.source !== 'auto' ? cfgNow.source : '') || kindDefault;
    const srcShown = cfgNow.endpoint ? L('自定义端点', 'Custom endpoint')
      : effSrc === 'dockerhub' ? 'Docker Hub' : 'GitHub Releases';
    if (failMsg) {
      stepDone('conn', `<span class="badge neutral">${esc(L('连接失败', 'Connect failed'))}</span>`);
      stepDone('fetch', `<span class="scan-ver"><span>—</span></span>`);
      stepDone('cmp', `<span class="badge neutral">${esc(L('未比较', 'Skipped'))}</span>`);
    } else {
      stepDone('conn', `<b>${esc(srcShown)}</b>`);
      stepDone('fetch', `<span class="scan-ver">${esc(latestV || '—')}${latest.publishedAt ? '<span>·</span>' + esc(fmtTime(latest.publishedAt)) : ''}</span>`);
      stepDone('cmp', hasUp
        ? `<span class="badge reject">${esc(L('可更新', 'Update'))}</span>`
        : st.comparable === false ? `<span class="badge neutral">${esc(L('无法直接比较', 'Not comparable'))}</span>`
          : `<span class="badge allow">${esc(L('已是最新', 'Up to date'))}</span>`);
    }
    if (barEl) barEl.classList.add('is-done');
    if (titleEl) titleEl.textContent = failMsg ? L('更新检查失败', 'Update check failed') : L('扫描完成', 'Scan complete');
    await sleepMs(220);
    if (!document.body.contains(modal.overlay)) return;
    const fbNote = st.fallbackFrom
      ? (st.fallbackFrom === 'dockerhub'
        ? L('Docker Hub 不可达，已自动改用 GitHub Releases 检查；可在「更新设置 → 网络与高级选项」配置镜像源或代理后重试。', 'Docker Hub was unreachable; checked via GitHub Releases instead. Configure a mirror or proxy under "Update settings → Network & advanced" to retry Docker Hub.')
        : L('GitHub 不可达，已自动改用 Docker Hub 检查；可在「更新设置 → 网络与高级选项」配置镜像源或代理后重试。', 'GitHub was unreachable; checked via Docker Hub instead. Configure a mirror or proxy under "Update settings → Network & advanced" to retry GitHub.'))
      : '';
    const note = failMsg
      ? L('可在「更新设置 → 网络与高级选项」填写代理或镜像源后重试。', 'Set a proxy or mirror under "Update settings → Network & advanced" and retry.')
      : fbNote || (hasUp
        ? (st.edition === 'desktop' || kind === 'desktop'
          ? L('桌面版：下载对应系统的最新安装包替换程序文件即可，数据目录保留。', 'Desktop edition: download the installer for your OS and replace the program files; the data folder is kept.')
          : L('Docker 版：在宿主机拉取新镜像并重建容器即可，配置与数据保留。', 'Docker edition: pull the new image on the host and recreate the container; config and data are kept.'))
        : st.comparable === false
          ? L('当前构建与发布的版本号序列不同，无法直接比较，仅展示最新发布信息。', 'The current build and the release use different version sequences; only the latest release is shown.')
          : L('当前运行的就是最新公开发布版本。', 'This is the newest public release.'));
    if (rowsBox) {
      const extra = [scanRow(L('当前版本', 'Current version'), curVer)];
      if (!failMsg && latest.publishedAt) extra.push(scanRow(L('发布时间', 'Published'), fmtTime(latest.publishedAt)));
      if (!failMsg && st.checkedAt) extra.push(scanRow(L('检查时间', 'Checked'), fmtTime(st.checkedAt)));
      extra.push(`<div class="ui-warning" style="margin-top:6px"><b>${esc(failMsg ? L('检查失败', 'Check failed') : L('说明', 'Note'))}</b>${esc(failMsg || note)}</div>`);
      PageRuntime.append(rowsBox, extra.join(''));
    }
    toast(failMsg ? L('更新检查失败', 'Update check failed') : L('版本检查完成', 'Version check complete'), failMsg ? 'err' : 'ok');
    if (r) {
      window.__updCache = {
        ...(window.__updCache || {}),
        config: r.config || (window.__updCache || {}).config,
        status: st,
        runtime: r.runtime || (window.__updCache || {}).runtime,
        limits: r.limits || (window.__updCache || {}).limits
      };
      paint(window.__updCache);
      await loadSelf();
    }
  }

  /* ---------- 进度条：与「设备与固件 · 检查更新」弹窗一致的扫描卡样式 ---------- */
  function progressHtml(p) {
    if (!p || !p.stage) return '';
    const stage = String(p.stage);
    const busy = ['download', 'pull', 'prepare', 'restart', 'switch'].includes(stage);
    if (!busy && stage !== 'error') {
      return `<div class="notice green" style="margin-top:12px">${ic('check')}<div>${esc(stage)} · ${esc(p.message || '')} · ${esc(fmtTime(p.at))}</div></div>`;
    }
    const pct = Number(p.percent);
    const known = Number.isFinite(pct) && pct >= 0 && (stage === 'download' || stage === 'pull');
    const width = known ? Math.max(2, Math.min(100, pct)) : 38;
    const label = stage === 'error' ? L('更新失败', 'Update failed')
      : stage === 'download' || stage === 'pull' ? L('下载更新', 'Downloading') : stage === 'prepare' || stage === 'switch' ? L('切换版本', 'Switching') : L('等待服务恢复', 'Waiting for restart');
    const detail = known && Number(p.total) > 0
      ? `${fmtSize(p.loaded)} / ${fmtSize(p.total)} · ${pct}%`
      : (Number(p.loaded) > 0 ? fmtSize(p.loaded) : '');
    return `<div class="ui-scan" style="margin-top:12px">
      <div class="ui-scan-head"><b>${esc(label)}${p.layer ? ' · ' + esc(String(p.layer).slice(0, 14)) : ''}</b><span>${esc(detail || (stage === 'error' ? '' : p.message || ''))}</span></div>
      <div class="ui-scan-bar"><i style="width:${width}%${known ? ';animation:none' : ''}"></i></div>
      <div class="ui-scan-results"><div class="ui-scan-row"><span>${esc(p.message || '')}${p.at ? ' · ' + esc(fmtTime(p.at)) : ''}</span>${known ? `<b>${pct}%</b>` : ''}</div></div>
    </div>`;
  }
  function setSelfProgress(text, kind, p) {
    const el = $('updSelfProgress');
    if (!el) return;
    PageRuntime.patch(el, progressHtml(p || { stage: kind === 'bad' ? 'error' : 'restart', message: text, percent: -1 }));
  }

  /* ---------- 状态焦点卡 ---------- */
  function stateIcon(kind) {
    const p = {
      ok: '<path d="M20 6 9 17l-5-5"/>',
      new: '<path d="M12 3v12m0 0 4-4m-4 4-4-4"/><path d="M4 17v3h16v-3"/>',
      bad: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3h.01"/>',
      idle: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>'
    }[kind] || '<circle cx="12" cy="12" r="9"/>';
    return `<svg class="upd-sic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  }
  function paint(d) {
    window.__updCache = d;
    const s = d.status || {}, cfg = d.config || {}, rt = d.runtime || {};
    const box = $('updStatus');
    if (!box) return;
    const kind = rt.selfUpdate || (d.limits && d.limits.selfUpdateKind) || 'source';
    const page = $('updStatusCard');
    if (page) page.dataset.kind = kind;
    const chip = $('updKindChip');
    if (chip) chip.textContent = kindLabel(kind);
    /* 自动更新行的显示 / 禁用 / 文案由 paintSelf 统一控制（含 socket 探测结果） */
    const kindDefault = kind === 'docker' ? 'dockerhub' : 'github';
    const usedFallback = !!(s.fallbackFrom && s.source);
    const src = usedFallback ? s.source
      : (d.limits && d.limits.source) || cfg.effectiveSource
      || (cfg.source && cfg.source !== 'auto' ? cfg.source : kindDefault);
    const srcLabel = cfg.endpoint ? L('自定义端点', 'Custom endpoint')
      : (src === 'dockerhub' ? 'Docker Hub' : 'GitHub Releases') + (usedFallback ? L('（回退）', ' (fallback)') : '');
    const latestV = (s.latest && s.latest.version) || '—';
    const reason = s.reason || '';
    const setTxt = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    const compactCard = !!(page && page.classList.contains('upd-card-compact'));
    /* 紧凑卡副标题直接说明更新策略：服务端定时检查，默认发现更新后由用户确认再更新 */
    setTxt('updStatusSub', compactCard
      ? `${cfg.enabled === false ? L('自动检查已关闭', 'Auto-check off') : L('自动检查', 'Auto-check') + ' ' + (cfg.intervalHours || 24) + L('小时', 'h')} · ${cfg.autoApply ? L('发现即更新', 'Auto-apply on') : L('更新需确认', 'Confirm before update')}`
      : latestV !== '—'
        ? `${L('当前', 'Current')} ${rt.version || '—'} · ${L('最新', 'Latest')} ${latestV}`
        : `${L('当前', 'Current')} ${rt.version || '—'} · ${L('尚未检查', 'Not checked')}`);

    let st = 'idle', title = '', desc = '';
    if (!s.checkedAt) {
      st = 'idle'; title = L('尚未检查', 'Not checked');
      desc = L('点击「立即检查」查看是否有新版本。', 'Click "Check now" to look for a new version.');
    } else if (!s.ok) {
      st = 'bad'; title = L('检查失败', 'Check failed');
      desc = s.error || '';
    } else if (s.hasUpdate) {
      st = 'new'; title = L('发现新版本', 'Update available');
      desc = L('发布于', 'Published') + ' ' + fmtTime(s.latest && s.latest.publishedAt);
    } else if (reason === 'baseline') {
      st = 'idle'; title = L('已记录基线', 'Baseline recorded');
      desc = L('已记录当前镜像标签，下次检查可判断是否有新构建。', 'Image tag baseline saved; the next check detects new builds.');
    } else if (reason === 'unparsable-version') {
      st = 'idle'; title = L('无法比较版本', 'Not comparable');
      desc = L('当前构建与发布的版本号格式不同，仅展示最新发布信息。', 'Version formats differ; the latest release is shown for reference.');
    } else {
      st = 'ok'; title = L('已是最新版本', 'You are up to date');
      desc = L('当前运行的就是最新公开发布版本。', 'This is the newest public release.');
    }
    const badge = $('updStateBadge');
    if (badge) {
      badge.className = 'badge ' + ({ ok: 'allow', new: 'reject', bad: 'drop', idle: 'neutral' }[st] || 'neutral');
      badge.textContent = { ok: L('最新', 'Latest'), new: L('有更新', 'Update'), bad: L('检查失败', 'Failed'), idle: L('未检查', 'Not checked') }[st] || st;
    }
    setTxt('updMetaVer', rt.version || '—');
    setTxt('updMetaKind', kindLabel(rt.runtime));
    setTxt('updMetaSrc', srcLabel);
    setTxt('updFootLeft', s.checkedAt ? L('上次检查', 'Last check') + ' ' + fmtTime(s.checkedAt) : L('尚未检查', 'Not checked yet'));
    const proxyPill = $('updProxyToggle');
    if (proxyPill) {
      const on = !!(cfg.proxy || '').trim();
      proxyPill.textContent = on ? L('代理 · 已配置', 'Proxy · on') : L('代理 · 未配置', 'Proxy · off');
      proxyPill.classList.toggle('is-on', on);
    }
    const isCompact = compactCard;
    /* 关于页紧凑卡：版本对比为主视觉，状态与操作收在同一区域，避免平铺 6 行 kv */
    const kvHtml = isCompact
      ? `<div class="upd-ver-compare">
          <div class="upd-ver-col"><small>${esc(L('当前版本', 'Current'))}</small><b class="mono">${esc(rt.version || '—')}</b></div>
          ${ic('chevron', 'upd-ver-arrow')}
          <div class="upd-ver-col${s.hasUpdate ? ' is-new' : ''}"><small>${esc(L('最新版本', 'Latest'))}</small><b class="mono">${esc(latestV)}</b></div>
        </div>
        <div class="upd-ver-state ${st}">
          <b>${esc(title)}</b>
          <small class="${st === 'bad' ? 'is-err' : ''}">${esc(desc)}</small>
        </div>
        <div class="pg-btn-row">
          ${canEditNow() ? `<button class="btn ghost" id="updCheck" type="button">${ic('refresh')}${esc(L('立即检查', 'Check now'))}</button>` : ''}
          <button class="btn primary" id="updCta" type="button" hidden>${esc(L('立即更新', 'Update now'))}</button>
        </div>`
      : `<div class="kv"><span>${esc(L('当前版本', 'Current version'))}</span><b class="mono">${esc(rt.version || '—')}</b></div>
      <div class="kv"><span>${esc(L('最新版本', 'Latest version'))}</span><b class="mono${s.hasUpdate ? ' upd-new' : ''}">${esc(latestV)}</b></div>
      ${s.hasUpdate && s.latest && s.latest.publishedAt ? `<div class="kv"><span>${esc(L('发布时间', 'Published'))}</span><b>${esc(fmtTime(s.latest.publishedAt))}</b></div>` : ''}
      <div class="kv"><span>${esc(L('运行方式', 'Runtime'))}</span><b>${esc(kindLabel(rt.runtime))}</b></div>
      <div class="kv"><span>${esc(L('检测源', 'Source'))}</span><b>${esc(srcLabel)}</b></div>
      <div class="kv"><span>${esc(L('上次检查', 'Last check'))}</span><b>${esc(fmtTime(s.checkedAt))}</b></div>
      ${s.proxyUsed ? `<div class="kv"><span>${esc(L('网络', 'Network'))}</span><b>${esc(L('经代理', 'via proxy'))}</b></div>` : ''}`;
    const heroHtml = isCompact ? '' : `
      <div class="upd-hero ${st}">
        <span class="upd-hero-ico ${st}">${stateIcon(st)}</span>
        <div class="upd-hero-copy">
          <b>${esc(title)}</b>
          <small class="${st === 'bad' ? 'is-err' : ''}">${esc(desc)}</small>
        </div>
        <button class="btn primary" id="updCta" type="button" hidden>${esc(L('立即更新', 'Update now'))}</button>
      </div>`;
    PageRuntime.patch(box, `
      ${heroHtml}
      ${kvHtml}
      ${s.downloaded ? `<div class="notice blue">${ic('download')}<div>${esc(L('已下载', 'Downloaded'))}: <b>${esc(s.downloaded.name)}</b> · ${esc(fmtSize(s.downloaded.size))}</div></div>` : ''}
      ${st === 'bad' ? `<div class="notice">${ic('alert')}<div>${esc(L('网络受限时，可在「网络与高级选项」填写代理或镜像源后重试。', 'If network is blocked, set a proxy or mirror under "Network & advanced" and retry.'))}</div></div>` : ''}`);

    const cta = $('updCta');
    if (cta) {
      cta.onclick = applySelf;   // 显示 / 禁用由 paintSelf 统一控制
    }
    const chk = $('updCheck');
    if (chk && runCheck) chk.onclick = () => runCheck(chk);
    const cmd = $('updDockerCmd');
    if (cmd) cmd.textContent = (d.limits && d.limits.dockerCommand) || '';
  }

  /* ---------- 更新能力：主按钮 + 自动更新开关联动 + 自检说明 + 进度 ---------- */
  function paintSelf(d) {
    window.__updSelfCache = d;
    const dk = d.docker || {};
    const kind = d.kind || 'source';
    const r = d.result;
    const cache = window.__updCache || {};
    const status = cache.status || {};
    const hasUpdate = !!status.hasUpdate;
    const canUpdate = can('update:apply') && kind !== 'source' && !!d.available;
    /* 后端旧版本可能只返回 docker.reason，顶层 reason 为空时在这里兜底，避免提示成泛化的“不支持” */
    const reasonText = (d.reason || (kind === 'docker' && (dk.inplaceReason || dk.reason)) || '').split('\n')[0];

    /* 主按钮：能力可用即常驻显示（升级到最新版后仍可手动拉取重建）；未映射 socket / 无权限时隐藏，忙时禁用 */
    const cta = $('updCta');
    if (cta) {
      cta.hidden = !canUpdate;
      cta.disabled = !d.available || !!d.busy;
      cta.textContent = kind === 'docker' ? L('下载并更新', 'Download & update') : L('立即更新', 'Update now');
      const why = !d.available
        ? (reasonText || L('当前环境不支持一键更新', 'Auto-update unavailable here'))
        : (d.busy ? L('正在更新…', 'Updating…')
          : kind === 'docker' ? L('下载新版本程序，替换后自动重启，配置与数据保留', 'Download the new build, replace and restart; config and data kept')
          : L('下载更新并替换程序文件，配置与数据保留', 'Download and replace program files; config and data kept'));
      cta.title = why;
    }

    /* 自动更新开关：Docker 依赖程序目录可写 + 容器自动重启策略，源码隐藏 */
    const autoRow = $('updAutoApplyRow');
    const autoChk = $('updAutoApply');
    const autoHint = $('updAutoApplyHint');
    if (autoRow) autoRow.style.display = kind === 'source' ? 'none' : '';
    if (autoChk) {
      autoChk.disabled = !canUpdate;
      autoChk.title = canUpdate ? '' : (reasonText || L('当前环境不支持自动更新', 'Auto-update unavailable here'));
    }
    if (autoHint) {
      autoHint.textContent = !canUpdate && kind === 'docker'
        ? (reasonText || L('当前环境不支持自动更新', 'Auto-update unavailable here'))
        : L('服务端定时检查，发现新版本自动更新（无需人工操作）', 'Server-side check; apply new versions automatically');
    }

    /* 自检说明：不可用时给原因，有结果时给上次结果 */
    const note = $('updSelfNote');
    if (note) {
      let html = '';
      if (!d.available) {
        const reason = reasonText || L('当前环境不支持一键更新', 'Auto-update unavailable here');
        html = `<div class="notice">${ic('alert')}<div><b>${esc(L('一键更新不可用', 'Auto-update unavailable'))}</b>：${esc(reason)}</div></div>`;
      } else if (r) {
        html = r.ok
          ? `<div class="notice green">${ic('check')}<div><b>${esc(L('上次更新成功', 'Last update succeeded'))}</b> · ${esc(r.mode || '')} ${esc(r.version || '')} · ${esc(fmtTime(r.finishedAt || r.verifiedAt || r.at))}${r.message ? ' · ' + esc(r.message) : ''}</div></div>`
          : `<div class="notice">${ic('alert')}<div><b>${esc(L('上次更新失败', 'Last update failed'))}</b> · ${esc(r.error || (r.rolledBack ? 'rolled back' : ''))}</div></div>`;
      }
      PageRuntime.patch(note, html);
    }

    /* 运行环境 rail：与 DHCP/DNS 卡片一致的 kv 行 */
    const env = $('updEnvBody');
    if (env) {
      PageRuntime.patch(env, `
        <div class="kv"><span>${esc(L('运行方式', 'Runtime'))}</span><b>${esc(kindLabel(kind))}</b></div>
        <div class="kv"><span>${esc(L('一键更新', 'Auto-update'))}</span><b>${d.available ? esc(L('可用', 'Available')) : esc(L('不可用', 'Unavailable'))}</b></div>
        ${kind === 'docker' ? `<div class="kv"><span>Docker socket</span><b class="mono">${dk.socketExists ? esc(L('已映射', 'Mounted')) : esc(L('未映射', 'Missing'))}</b></div>
        <div class="kv"><span>${esc(L('数据卷', 'Data volume'))}</span><b>${dk.dataMounted ? esc(L('已挂载', 'Mounted')) : esc(L('未挂载', 'Missing'))}</b></div>` : ''}
        <div class="kv"><span>${esc(L('数据目录', 'Data directory'))}</span><b class="mono">${kind === 'docker' ? '/app/data' : './data'}</b></div>
        <div class="kv"><span>${esc(L('配置与数据', 'Config & data'))}</span><b>${esc(L('更新时保留', 'Kept on update'))}</b></div>`);
    }

    /* 旧的进度不要一直挂着：15 分钟以上，或已有更新的完成时间晚于进度时间，就忽略 */
    let progress = d.progress || null;
    if (progress && progress.at) {
      const age = Date.now() - Date.parse(progress.at);
      const doneAt = r && Date.parse(r.finishedAt || r.verifiedAt || r.at || '');
      if ((Number.isFinite(age) && age > 15 * 60 * 1000) || (Number.isFinite(doneAt) && doneAt > Date.parse(progress.at))) progress = null;
    }
    const prog = $('updSelfProgress');
    if (prog && !applyingTimer) PageRuntime.patch(prog, progressHtml(progress));
  }
  async function loadSelf(force = false) {
    try { paintSelf(await api('/api/update/self/status' + (force ? '?refresh=1' : ''))); }
    catch (e) { setSelfProgress(e.message, 'bad'); }
  }

  async function reload(fillForm = false) {
    try {
      const d = await loadUpdateStatus(true); // 手动刷新：绕过共享源 TTL，立即取最新状态
      paint(d);
      if (fillForm) fill(d.config);
    } catch (e) { toast(e.message, 'err'); }
  }

  /* ---------- 应用更新：前置进度轮询 + 完成后自动重连 ---------- */
  function startProgressPolling() {
    stopProgressPolling();
    applyingTimer = window.PageRuntime.interval(async () => {
      try {
        const d = await api('/api/update/self/status');
        paintSelf(d);
        const el = $('updSelfProgress');
        if (el) window.PageRuntime.patch(el, progressHtml(d.progress), { source: 'updates:progress' });
      } catch (e) { /* 服务已停，等待重连 */ }
    }, 800, { source: 'updates:applying' });
  }
  function stopProgressPolling() {
    if (applyingTimer) { applyingTimer.stop(); applyingTimer = null; }
  }
  async function waitReconnect() {
    const t0 = Date.now();
    let back = false;
    setSelfProgress('', '', { stage: 'restart', message: L('服务重启中，页面自动重连…', 'Restarting — reconnecting…'), percent: -1 });
    while (Date.now() - t0 < 150000) {
      await new Promise((r) => setTimeout(r, 1600));
      try { if ((await fetch('/api/health', { cache: 'no-store' })).ok) { back = true; break; } } catch (e) { /* 还没起来 */ }
      setSelfProgress('', '', { stage: 'restart', message: L('正在重启…', 'Restarting…') + ' ' + Math.round((Date.now() - t0) / 1000) + 's', percent: -1 });
    }
    stopProgressPolling();
    if (!back) {
      setSelfProgress('', 'bad', { stage: 'error', message: L('等待超时，请手动刷新或检查程序/容器状态', 'Timed out — refresh manually or check the service') });
      return;
    }
    try { localStorage.removeItem(MARK_KEY); } catch (e) { /* ignore */ }
    try {
      await reload(true);
      await loadSelf();
      setSelfProgress('', 'ok', { stage: 'done', message: L('更新完成，正在刷新页面…', 'Update finished — refreshing…') });
      /* 更新完成后整页刷新：确保前端静态资源也换到新版本，而不只是数据重载 */
      setTimeout(() => location.reload(), 400);
    } catch (e) { location.reload(); }
  }
  function checkResume() {
    let mark = null;
    try { mark = JSON.parse(localStorage.getItem(MARK_KEY) || 'null'); } catch (e) { /* ignore */ }
    if (!mark) return;
    if (Date.now() - mark.at > 180000) { try { localStorage.removeItem(MARK_KEY); } catch (e) { /* ignore */ } return; }
    startProgressPolling();
    waitReconnect();
  }
  async function applySelf() {
    const d = window.__updSelfCache || {};
    if (!d.available) { toast(d.reason || L('当前环境不支持', 'Not available here'), 'err'); return; }
    const s = (window.__updCache && window.__updCache.status) || {};
    const force = !s.hasUpdate;
    const msg = d.kind === 'docker'
      ? L('将拉取最新镜像并按原配置重建容器，服务中断约 10~30 秒，页面会自动重连。继续？', 'Pull the new image and recreate the container (~10–30s downtime). Continue?')
      : L('将下载更新包、替换程序文件并自动重启，配置与数据完全保留。继续？', 'Download the bundle, swap files and restart. Config and data are kept. Continue?');
    if (!window.confirm((force ? L('当前未检测到新版本，仍要重新应用该版本吗？', 'No newer version detected — re-apply anyway?') + '\n' : '') + msg)) return;
    const btn = $('updCta'); if (btn) btn.disabled = true;
    try {
      setSelfProgress('', '', { stage: 'download', message: L('正在准备更新…', 'Preparing…'), percent: -1 });
      startProgressPolling();
      const r = await api('/api/update/self/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force }) });
      /* 桌面前端资源增量：无需重启，直接刷新页面即可生效 */
      if (r && r.mode === 'desktop-assets') {
        stopProgressPolling();
        toast(r.message || L('前端资源已更新，正在刷新…', 'Assets updated — refreshing…'), 'ok');
        setTimeout(() => location.reload(), 500);
        return;
      }
      try { localStorage.setItem(MARK_KEY, JSON.stringify({ mode: r.mode, version: r.version, at: Date.now() })); } catch (e) { /* ignore */ }
      stopProgressPolling();
      await waitReconnect();
    } catch (e) {
      stopProgressPolling();
      toast(e.message, 'err');
      setSelfProgress('', 'bad', { stage: 'error', message: e.message });
      if (btn) btn.disabled = false;
      try { localStorage.removeItem(MARK_KEY); } catch (x) { /* ignore */ }
    }
  }

  function fill(cfg) {
    const set = (id, v) => { const el = $(id); if (el) el.value = v; };
  const chk = (id, v) => { const el = $(id); if (el) el.checked = !!v; };
  chk('updEnabled', cfg.enabled);
  chk('updAutoApply', cfg.autoApply);
    set('updSource', cfg.source || 'auto');
    set('updInterval', String(cfg.intervalHours || 24));
    set('updChannel', cfg.channel || 'stable');
    set('updEndpoint', cfg.endpoint || '');
    set('updProxy', cfg.proxy || '');
    set('updImage', cfg.image || '');
    set('updTag', cfg.tag || 'latest');
    const note = $('updSourceNote');
    if (note) {
      const src = cfg.configSource === 'webui' ? L('WebUI（当前生效）', 'WebUI (active)')
        : cfg.configSource === 'env' ? L('部署环境变量（WebUI 保存后将被覆盖）', 'Deployment env (overridden once saved in WebUI)')
        : L('默认值', 'Default');
      const ep = cfg.effectiveEndpoint || (cfg.endpoint || '');
      PageRuntime.patch(note, `<b>${esc(L('配置来源', 'Config source'))}：</b>${esc(src)}<br><b>${esc(L('生效端点', 'Active endpoint'))}：</b>${esc(ep || '—')}`);
    }
    toggleSource();
  }
  function toggleSource() {
    let src = $('updSource') ? $('updSource').value : 'auto';
    if (src === 'auto') {
      const rt = (window.__updCache && window.__updCache.runtime) || {};
      const kind = rt.runtime || rt.selfUpdate || 'desktop';
      src = kind === 'docker' ? 'dockerhub' : 'github';
    }
    const hub = src === 'dockerhub';
    const row = $('updHubRow'); if (row) row.style.display = hub ? '' : 'none';
    const ch = $('updChannelRow'); if (ch) ch.style.display = hub ? 'none' : '';
  }

  /* ---------- 卡片区：版本状态 + 更新设置合并为一张卡 ---------- */
  function updatesCardHtml(spanClass, compact) {
    const cls = spanClass == null ? 'span12' : spanClass;
    /* 关于页紧凑版：版本状态 / 立即检查 / 右上徽标为主；
       代理入口收成底栏状态胶囊，点击弹窗编辑，默认不占正文空间 */
    if (compact) {
      return `<section class="card upd-card upd-card-compact" id="updStatusCard">
        <div class="card-head upd-head">
          <div><h2 class="card-title">${esc(L('版本状态', 'Version status'))}</h2>
            <div class="card-sub" id="updStatusSub">${esc(L('加载中…', 'Loading…'))}</div></div>
          <div class="card-head-actions">
            <span class="badge neutral" id="updStateBadge">${esc(L('加载中', 'Loading'))}</span>
          </div>
        </div>
        <div class="upd-body" id="updStatusFold">
          <div class="rail-body" id="updStatus"><div class="pg-empty">${esc(L('加载中…', 'Loading…'))}</div></div>
          <div class="pg-upd-note" id="updSelfNote"></div>
          <div class="pg-upd-note" id="updSelfProgress"></div>
          <div class="table-foot"><span id="updFootLeft">—</span>${canEditNow() ? `<button class="upd-proxy-pill" id="updProxyToggle" type="button">${esc(L('代理 · 未配置', 'Proxy · off'))}</button>` : ''}</div>
        </div>
      </section>`;
    }
    return `<section class="card${cls ? ' ' + cls : ''} upd-card" id="updStatusCard">
      <div class="card-head upd-head">
        <div><h2 class="card-title">${esc(L('版本状态', 'Version status'))}</h2>
          <div class="card-sub" id="updStatusSub">${esc(L('加载中…', 'Loading…'))}</div></div>
        <div class="card-head-actions">
          ${canEditNow() ? `<button class="btn ghost" id="updCheck" type="button">${ic('refresh')}${esc(L('立即检查', 'Check now'))}</button>` : ''}
          <span class="badge neutral" id="updStateBadge">${esc(L('加载中', 'Loading'))}</span>
        </div>
      </div>
      <div class="upd-body" id="updStatusFold">
        <div class="rail-body" id="updStatus"><div class="pg-empty">${esc(L('加载中…', 'Loading…'))}</div></div>
        <div class="pg-upd-note" id="updSelfNote"></div>
        <div class="pg-upd-note" id="updSelfProgress"></div>
        ${canEditNow() ? `<div class="upd-cfg-block" id="updCfgBlock">
          <details class="pg-webui-detail upd-cfg-detail">
            <summary>${ic('chevron')}${esc(L('更新设置', 'Update settings'))}</summary>
            <div class="pg-webui-detail-body upd-cfg-body">
              <div class="kv"><span>${esc(L('自动检查', 'Auto-check'))}<small>${esc(L('服务端定时检查，无需保持浏览器打开', 'Server-side schedule; no browser needed'))}</small></span>
                <b style="display:flex;align-items:center;gap:8px">
                  <label class="upd-switch"><input type="checkbox" id="updEnabled"><i></i></label>
                  <select id="updInterval" class="upd-inline-sel" aria-label="${esc(L('检查周期', 'Interval'))}">
                    <option value="1">1 ${esc(L('小时', 'h'))}</option><option value="6">6 ${esc(L('小时', 'h'))}</option>
                    <option value="12">12 ${esc(L('小时', 'h'))}</option><option value="24">24 ${esc(L('小时', 'h'))}</option>
                    <option value="168">7 ${esc(L('天', 'd'))}</option><option value="720">30 ${esc(L('天', 'd'))}</option></select>
                </b></div>
              <div class="kv" id="updAutoApplyRow"><span><b id="updAutoApplyLabel" style="font-size:11px;color:var(--v2-ink-2)">${esc(L('发现新版本时自动更新', 'Auto-update on new version'))}</b><small id="updAutoApplyHint">${esc(L('服务端定时检查，发现新版本自动更新（无需人工操作）', 'Server-side check; apply new versions automatically'))}</small></span>
                <b><label class="upd-switch"><input type="checkbox" id="updAutoApply"><i></i></label></b></div>
              <div class="kv"><span>${esc(L('检测源', 'Source'))}<small>${esc(L('自动识别：Docker 版查 Docker Hub 镜像，桌面版查 GitHub Releases', 'Auto: Docker Hub images for Docker edition, GitHub releases for desktop'))}</small></span>
                <b><select id="updSource" class="upd-inline-sel"><option value="auto">${esc(L('自动识别', 'Auto'))}</option><option value="github">GitHub Releases</option><option value="dockerhub">Docker Hub</option></select></b></div>
              <details class="upd-advanced">
                <summary>${esc(L('网络与高级选项', 'Network & advanced'))}</summary>
                <div class="form-row" id="updChannelRow"><label>${esc(L('发布通道', 'Channel'))}</label><div><select id="updChannel">
                  <option value="stable">${esc(L('正式版', 'Stable'))}</option><option value="all">${esc(L('包含预发布', 'Include pre-releases'))}</option></select></div></div>
                <div class="form-row" id="updHubRow"><label>${esc(L('镜像仓库 / 标签', 'Image / tag'))}</label><div class="upd-inline">
                  <input type="text" id="updImage" placeholder="backspacem/ros-center" style="flex:2;min-width:0">
                  <input type="text" id="updTag" placeholder="latest" style="flex:1;min-width:0"></div></div>
                <div class="form-row"><label>${esc(L('镜像源 / 加速站', 'Mirror / accelerator'))}</label><div>
                  <input type="text" id="updEndpoint" placeholder="https://mirror.example.com/..." autocomplete="off">
                  <div class="form-hint">${esc(L('可选。GitHub API 反代或 Docker Hub API 镜像的完整 URL，需返回与官方相同结构的 JSON；留空用官方接口。', 'Optional. Full URL of a GitHub API proxy or Docker Hub API mirror returning the same JSON shape; blank = official API.'))}</div></div></div>
                <div class="upd-source-note" id="updSourceNote"></div>
                <div class="form-row"><label>${esc(L('HTTP 代理', 'HTTP proxy'))}</label><div>
                  <input type="text" id="updProxy" placeholder="http://[user:pass@]host:port" autocomplete="off">
                  <div class="form-hint">${esc(L('服务端检查请求经此 CONNECT 代理；密码读取时以 *** 显示。', 'Server checks via this CONNECT proxy; stored password is masked on read.'))}</div></div></div>
              </details>
              <div class="pg-btn-row"><button class="btn primary" id="updSave" type="button">${esc(L('保存设置', 'Save'))}</button>
                <button class="btn" id="updCheck2" type="button">${esc(L('保存并检查', 'Save & check'))}</button></div>
            </div>
          </details>
        </div>` : ''}
        <div class="table-foot"><span id="updFootLeft">—</span></div>
      </div>
    </section>`;
  }

  /* 绑定卡片事件并加载数据；合并页每次重绘后都要重新调用 */
  function mount() {
    if (!$('updStatus')) return;
    const srcSel = $('updSource');
    if (srcSel) srcSel.onchange = toggleSource;
    const proxyToggle = $('updProxyToggle');
    if (proxyToggle) proxyToggle.onclick = () => {
      if (!window.UI || typeof window.UI.openModal !== 'function') return;
      const cur = (window.__updCache && window.__updCache.config && window.__updCache.config.proxy) || '';
      window.UI.openModal({
        title: L('代理设置', 'Proxy settings'),
        sub: L('服务端检查更新请求经此 CONNECT 代理', 'Server update checks go through this CONNECT proxy'),
        body: `<label class="ui-field"><span>${esc(L('HTTP 代理', 'HTTP proxy'))}</span>
            <input type="text" id="updProxyModalInput" placeholder="http://[user:pass@]host:port" autocomplete="off" value="${esc(cur)}"></label>
          <div class="form-hint">${esc(L('密码读取时以 *** 显示；留空并保存可清除代理。', 'Saved password is masked as ***; clear the field and save to remove the proxy.'))}</div>`,
        actions: [
          { label: L('取消', 'Cancel') },
          { label: L('保存', 'Save'), primary: true, onClick: async (modal) => {
            const el = modal.querySelector('#updProxyModalInput');
            const proxy = el ? el.value.trim() : '';
            try {
              const r = await api('/api/update/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proxy }) });
              fill(r.config);
              toast(L('代理已保存', 'Proxy saved'), 'ok');
              await reload(true);
            } catch (e) { toast(e.message, 'err'); }
          } },
        ],
      });
    };
    const val = (id) => { const el = $(id); return el ? el.value.trim() : undefined; };
    const on = (id) => { const el = $(id); return el ? !!el.checked : undefined; };
    const collect = () => ({
      enabled: on('updEnabled'),
      autoApply: on('updAutoApply'),
      source: val('updSource'),
      intervalHours: $('updInterval') ? Number($('updInterval').value) : undefined,
      channel: val('updChannel'),
      endpoint: val('updEndpoint'),
      proxy: val('updProxy'),
      image: val('updImage'),
      tag: val('updTag'),
    });
    const save = async () => {
      const r = await api('/api/update/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collect()) });
      fill(r.config);
      return r;
    };
    const check = async (btn) => {
      if (btn) btn.disabled = true;
      try { await checkUpdatesModal(); }
      catch (e) { toast((e && e.message) || L('检查失败', 'Check failed'), 'err'); await reload(); }
      if (btn) btn.disabled = false;
    };
    runCheck = check;
    const saveBtn = $('updSave');
    if (saveBtn) saveBtn.onclick = async () => { try { await save(); toast(L('设置已保存', 'Settings saved'), 'ok'); } catch (e) { toast(e.message, 'err'); } };
    const check2Btn = $('updCheck2');
    if (check2Btn) check2Btn.onclick = async () => { try { await save(); await check(check2Btn, true); } catch (e) { toast(e.message, 'err'); } };
    reload(true).then(loadSelf);
    checkResume();
  }

  window.updatesCardHtml = updatesCardHtml;
  window.updatesMount = mount;
})();
