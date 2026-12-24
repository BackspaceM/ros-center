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
  function kindLabel(kind) {
    return { docker: 'Docker', desktop: L('桌面版', 'Desktop app'), source: L('源码运行', 'Source') }[kind] || kind || '—';
  }
  /* 后端原因文案为中文，英文模式下按常见前缀转成英文，避免状态卡混排中文 */
  const REASON_EN = [
    [/容器内找不到.*请在 compose 的 volumes 里映射/, 'Docker socket not mounted: add - /var/run/docker.sock:/var/run/docker.sock to compose volumes and recreate'],
    [/存在但不是 Unix socket/, 'Docker socket path is not a Unix socket; check the volume mapping'],
    [/无法定位当前容器|定位容器失败/, 'Cannot locate the current container; set ROS_DOCKER_CONTAINER=<name or ID>'],
    [/读取.*容器配置失败/, 'Failed to read container configuration'],
    [/数据目录.*未挂载到宿主机/, 'Data directory /app/data is not mounted from the host; add a volume mapping'],
    [/无法定位当前程序文件/, 'Cannot locate the current executable'],
    [/暂不支持的架构/, 'Unsupported architecture'],
    [/程序目录不可读/, 'Program directory is not readable'],
    [/程序目录不可写|应用目录不可写/, 'Program directory is not writable; use a writable directory or run as administrator'],
    [/无法读取容器 restart 策略/, 'Cannot read container restart policy; set ROS_RESTART_POLICY=unless-stopped in compose or mount /var/run/docker.sock'],
    [/容器未设置 restart/, 'Container restart policy must be unless-stopped/always for in-place replacement'],
    [/无法启动后台自更新/, 'Cannot start background self-update'],
    [/无法获得 compose 配置/, 'Cannot resolve compose configuration; set ROS_RESTART_POLICY=unless-stopped'],
  ];
  function localizeReason(s) {
    if (!s || L('中', 'EN') !== 'EN') return s;
    const hit = REASON_EN.find(([re]) => re.test(s));
    return hit ? hit[1] : s;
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
        ? L('Docker Hub 不可达，已自动改用 GitHub Releases 检查；可在「代理设置」配置代理后重试。', 'Docker Hub was unreachable; checked via GitHub Releases instead. Configure a proxy under "Proxy settings" to retry Docker Hub.')
        : L('GitHub 不可达，已自动改用 Docker Hub 检查；可在「代理设置」配置代理后重试。', 'GitHub was unreachable; checked via Docker Hub instead. Configure a proxy under "Proxy settings" to retry GitHub.'))
      : '';
    const note = failMsg
      ? L('可在「代理设置」填写 HTTP 代理后重试。', 'Set an HTTP proxy under "Proxy settings" and retry.')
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

  /* ---------- 状态紧凑卡 ---------- */
  function paint(d) {
    window.__updCache = d;
    const s = d.status || {}, cfg = d.config || {}, rt = d.runtime || {};
    const box = $('updStatus');
    if (!box) return;
    const kind = rt.selfUpdate || (d.limits && d.limits.selfUpdateKind) || 'source';
    const page = $('updStatusCard');
    if (page) page.dataset.kind = kind;
    const latestV = (s.latest && s.latest.version) || '—';
    const reason = s.reason || '';
    const setTxt = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    /* 副标题直接说明更新策略：服务端定时检查，默认发现更新后由用户确认再更新 */
    setTxt('updStatusSub', `${cfg.enabled === false ? L('自动检查已关闭', 'Auto-check off') : L('自动检查', 'Auto-check') + ' ' + (cfg.intervalHours || 24) + L('小时', 'h')} · ${cfg.autoApply ? L('发现即更新', 'Auto-apply on') : L('更新需确认', 'Confirm before update')}`);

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
    setTxt('updFootLeft', s.checkedAt ? L('上次检查', 'Last check') + ' ' + fmtTime(s.checkedAt) : L('尚未检查', 'Not checked yet'));
    const proxyPill = $('updProxyToggle');
    if (proxyPill) {
      const on = !!(cfg.proxy || '').trim();
      proxyPill.textContent = on ? L('代理 · 已配置', 'Proxy · on') : L('代理 · 未配置', 'Proxy · off');
      proxyPill.classList.toggle('is-on', on);
    }
    /* 版本对比为主视觉，状态与操作收在同一区域，避免平铺多行 kv */
    PageRuntime.patch(box, `
      <div class="upd-ver-compare">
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
      </div>
      ${s.downloaded ? `<div class="notice blue">${ic('download')}<div>${esc(L('已下载', 'Downloaded'))}: <b>${esc(s.downloaded.name)}</b> · ${esc(fmtSize(s.downloaded.size))}</div></div>` : ''}
      ${st === 'bad' ? `<div class="notice">${ic('alert')}<div>${esc(L('网络受限时，可在「代理设置」填写 HTTP 代理后重试。', 'If network is blocked, set an HTTP proxy under "Proxy settings" and retry.'))}</div></div>` : ''}`);

    const cta = $('updCta');
    if (cta) {
      cta.onclick = applySelf;   // 显示 / 禁用由 paintSelf 统一控制
    }
    const chk = $('updCheck');
    if (chk && runCheck) chk.onclick = () => runCheck(chk);
  }

  /* ---------- 更新能力：主按钮 + 自动更新开关联动 + 自检说明 + 进度 ---------- */
  function paintSelf(d) {
    window.__updSelfCache = d;
    const dk = d.docker || {};
    const kind = d.kind || 'source';
    const r = d.result;
    const canUpdate = can('update:apply') && kind !== 'source' && !!d.available;
    /* 后端旧版本可能只返回 docker.reason，顶层 reason 为空时在这里兜底，避免提示成泛化的“不支持” */
    const reasonText = localizeReason((d.reason || (kind === 'docker' && (dk.inplaceReason || dk.reason)) || '').split('\n')[0]);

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
    if (autoRow) autoRow.style.display = kind === 'source' ? 'none' : '';
    if (autoChk) {
      autoChk.disabled = !canUpdate;
      autoChk.title = canUpdate ? '' : (reasonText || L('当前环境不支持自动更新', 'Auto-update unavailable here'));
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
  }

  /* ---------- 卡片区：版本状态 + 更新设置合并为一张卡 ---------- */
  function updatesCardHtml() {
    /* 唯一渲染形态：版本状态 / 立即检查 / 右上徽标为主；
       更新设置与代理均由底栏胶囊弹窗承载，默认不占正文空间。 */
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
          <div class="table-foot"><span id="updFootLeft">—</span>${canEditNow() ? `<span class="upd-foot-actions">
            <button class="upd-proxy-pill" id="updSettingsToggle" type="button">${esc(L('更新设置', 'Update settings'))}</button>
            <button class="upd-proxy-pill" id="updProxyToggle" type="button">${esc(L('代理 · 未配置', 'Proxy · off'))}</button>
          </span>` : ''}</div>
        </div>
      </section>`;
  }

  /* 绑定卡片事件并加载数据；合并页每次重绘后都要重新调用 */
  function mount() {
    if (!$('updStatus')) return;
    /* 更新设置：底栏胶囊 -> 弹窗，复用 fill/save/collect 与 /api/update/config */
    const settingsToggle = $('updSettingsToggle');
    if (settingsToggle) settingsToggle.onclick = () => {
      if (!window.UI || typeof window.UI.openModal !== 'function') return;
      const cfg = (window.__updCache && window.__updCache.config) || {};
      window.UI.openModal({
        title: L('更新设置', 'Update settings'),
        sub: L('自动检查 · 检测源', 'Auto-check · source'),
        body: `<div class="upd-modal-form">
          <div class="upd-modal-row">
            <div class="upd-modal-copy"><b>${esc(L('自动检查', 'Auto-check'))}</b><small>${esc(L('服务端定时检查，无需保持浏览器打开', 'Server-side schedule; no browser needed'))}</small></div>
            <div class="upd-modal-ctl"><label class="upd-switch"><input type="checkbox" id="updEnabled"><i></i></label>
              <select id="updInterval" class="upd-inline-sel" aria-label="${esc(L('检查周期', 'Interval'))}">
                <option value="1">1 ${esc(L('小时', 'h'))}</option><option value="6">6 ${esc(L('小时', 'h'))}</option>
                <option value="12">12 ${esc(L('小时', 'h'))}</option><option value="24">24 ${esc(L('小时', 'h'))}</option>
                <option value="168">7 ${esc(L('天', 'd'))}</option><option value="720">30 ${esc(L('天', 'd'))}</option></select></div>
          </div>
          <div class="upd-modal-row" id="updAutoApplyRow">
            <div class="upd-modal-copy"><b>${esc(L('发现新版本时自动更新', 'Auto-update on new version'))}</b><small>${esc(L('默认关闭；更新会短暂中断服务，建议手动确认', 'Off by default; updates briefly interrupt the service'))}</small></div>
            <div class="upd-modal-ctl"><label class="upd-switch"><input type="checkbox" id="updAutoApply"><i></i></label></div>
          </div>
          <div class="upd-modal-row">
            <div class="upd-modal-copy"><b>${esc(L('检测源', 'Source'))}</b><small>${esc(L('自动识别：Docker 版查 Docker Hub，桌面版查 GitHub Releases', 'Auto: Docker Hub for Docker, GitHub Releases for desktop'))}</small></div>
            <div class="upd-modal-ctl"><select id="updSource" class="upd-inline-sel">
              <option value="auto">${esc(L('自动识别', 'Auto'))}</option><option value="github">GitHub Releases</option><option value="dockerhub">Docker Hub</option></select></div>
          </div>
        </div>`,
        actions: [
          { label: L('取消', 'Cancel') },
          { label: L('保存设置', 'Save'), primary: true, onClick: async () => {
            try { await save(); toast(L('设置已保存', 'Settings saved'), 'ok'); await reload(true); }
            catch (e) { toast(e.message, 'err'); }
          } },
          { label: L('保存并检查', 'Save & check'), onClick: async () => {
            try { await save(); await check(null); } catch (e) { toast(e.message, 'err'); }
          } },
        ],
        onMount: () => fill(cfg),
      });
    };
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
    reload(true).then(loadSelf);
    checkResume();
  }

  window.updatesCardHtml = updatesCardHtml;
  window.updatesMount = mount;
})();
