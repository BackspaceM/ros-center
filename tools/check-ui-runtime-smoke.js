/* UI 运行时冒烟测试：验证 PageRuntime.register 的 live/poll 任务真的会执行。
   背景：曾因 runJob 把 { interval, run } 对象当作函数，导致全部定时任务静默不跑，
   静态检查与"无 JS 错误"均无法发现。此测试在真实浏览器 DOM 环境跑心跳，直接断言计数递增。
   运行：node tools/check-ui-runtime-smoke.js
   依赖：data/public/_sim/node_modules/playwright-core（本地验证环境，不进发布包）。 */
'use strict';
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const RUNTIME = path.join(ROOT, 'data', 'public', 'page-runtime.js');
const EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
const PW = path.join(ROOT, 'data', 'public', '_sim', 'node_modules', 'playwright-core');

async function main() {
  if (!fs.existsSync(PW)) {
    console.log('SKIP: playwright-core 未安装，跳过运行时冒烟（CI 静态检查仍生效）');
    return;
  }
  const { chromium } = require(PW);
  const launch = { headless: true, args: ['--no-sandbox'] };
  if (fs.existsSync(EDGE)) launch.executablePath = EDGE;
  const browser = await chromium.launch(launch);
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    /* 只加载 page-runtime.js，用最小 DOM 验证调度器本身，不依赖后端/登录。 */
    await page.goto('data:text/html,<html><body><div id="content"></div></body></html>');
    await page.addScriptTag({ path: RUNTIME });
    const result = await page.evaluate(async () => {
      let liveCount = 0, pollCount = 0;
      window.PageRuntime.register({
        id: 'smoke',
        live: { interval: 100, run: () => { liveCount++; } },
        poll: { interval: 100, run: () => { pollCount++; } }
      });
      window.PageRuntime.start();
      await new Promise((r) => setTimeout(r, 700));
      return { liveCount, pollCount, tick: window.PageRuntime.state.tick };
    });
    if (errors.length) throw new Error('页面 JS 错误: ' + errors.join('; '));
    /* 无头页可能被判定为 hidden，此时心跳只跑 start() 的首次 tick；
       关键是 live/poll 必须至少各执行一次——这正是 runJob 误读 job[kind] 时为 0 的情形。 */
    if (result.liveCount < 1 || result.pollCount < 1) {
      throw new Error('register 的 live/poll 任务未执行（runJob 可能把 {interval,run} 当函数）: ' + JSON.stringify(result));
    }
    console.log(`UI runtime smoke OK: live=${result.liveCount} poll=${result.pollCount} tick=${result.tick}`);
  } finally {
    await browser.close();
  }
}

main().catch((e) => { console.error('UI runtime smoke FAILED:', e.message); process.exit(1); });
