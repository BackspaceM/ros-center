#!/usr/bin/env python3
"""UI 运行时护栏：防止闪烁 / 漂移 / 滚动归零等重绘类问题回归。

硬规则（机制上保证同类问题不再产生）：
  1. 唯一调度器：setInterval / clearInterval 只允许出现在 page-runtime.js；
     高频任务用 PageRuntime.interval 且必须标注 source
  2. 唯一装饰观察器：new MutationObserver 只允许出现在 page-runtime.js 与两处非内容观察者
  3. 唯一滑块协调器：scrollLeft = 只允许出现在 page-runtime.js / tabs-nav.js / topology.js
  4. 唯一 DOM 写入口：innerHTML / outerHTML / insertAdjacentHTML 只允许出现在 page-runtime.js，
     业务页面一律使用 PageRuntime.patch / patchOuter / append / patchText / patchVar
  5. 新增前端文件涉及 DOM 写入或定时，必须接入 PageRuntime
  6. index.html 必须先加载 Vue 3 与 page-runtime.js
  7. 逐帧重绘的 SVG 图表清空必须带 force，避免 patch 签名去重跳过清空导致图层累积
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "data" / "public"

SET_INTERVAL_ALLOW = {"page-runtime.js"}
OBSERVER_ALLOW = {"page-runtime.js", "resizable.js", "shell-design.js"}
SCROLL_LEFT_ALLOW = {"page-runtime.js", "tabs-nav.js", "topology.js"}
DOM_WRITE_ALLOW = {"page-runtime.js"}

PATTERNS = {
    "setInterval": re.compile(r"\bsetInterval\s*\("),
    "clearInterval": re.compile(r"\bclearInterval\s*\("),
    "MutationObserver": re.compile(r"\bnew\s+MutationObserver\s*\("),
    "scrollLeft": re.compile(r"\.scrollLeft\s*=(?!=)"),
    "innerHTML": re.compile(r"\.innerHTML\s*=(?!=)"),
    "outerHTML": re.compile(r"\.outerHTML\s*=(?!=)"),
    "insertAdjacentHTML": re.compile(r"\binsertAdjacentHTML\s*\("),
}
WRITE_KEYS = ("innerHTML", "outerHTML", "insertAdjacentHTML")
LABELS = {
    "innerHTML": ".innerHTML =",
    "outerHTML": ".outerHTML =",
    "insertAdjacentHTML": "insertAdjacentHTML(",
}


def split_call_args(text: str, open_paren: int) -> list:
    """按顶层逗号切出一个函数调用的参数源码。"""
    depth = 0
    quote = None
    args = []
    start = open_paren + 1
    i = start
    while i < len(text):
        ch = text[i]
        if quote:
            if ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in "\"'`":
            quote = ch
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            if depth == 0:
                args.append(text[start:i])
                return args
            depth -= 1
        elif ch == "," and depth == 0:
            args.append(text[start:i])
            start = i + 1
        i += 1
    return args


def main() -> int:
    errors = []
    files = sorted(PUBLIC.glob("*.js"))
    for path in files:
        name = path.name
        text = path.read_text(encoding="utf-8")
        counts = {k: len(rx.findall(text)) for k, rx in PATTERNS.items()}

        if counts["setInterval"] and name not in SET_INTERVAL_ALLOW:
            errors.append(f"{name}: 检测到 {counts['setInterval']} 处 setInterval，必须使用 PageRuntime.register / PageRuntime.interval")
        if counts["clearInterval"] and name not in SET_INTERVAL_ALLOW:
            errors.append(f"{name}: 检测到 {counts['clearInterval']} 处 clearInterval，定时器停止必须由 PageRuntime 统一句柄管理")
        for m in re.finditer(r"PageRuntime\.interval\s*\(", text):
            args = split_call_args(text, m.end() - 1)
            if len(args) < 3 or not re.match(r"^\s*\d+\s*$", args[1]):
                errors.append(f"{name}: PageRuntime.interval 第二参数必须是毫秒数字，第三参数传 {{ source: '...' }}")
                break
            if "source:" not in args[2]:
                errors.append(f"{name}: PageRuntime.interval 调用必须标注 source（便于 __RENDER_TRACE__ 定位）")
                break
        if counts["MutationObserver"] and name not in OBSERVER_ALLOW:
            errors.append(f"{name}: 检测到 {counts['MutationObserver']} 处 MutationObserver，必须使用 PageRuntime.onPatch")
        if counts["scrollLeft"] and name not in SCROLL_LEFT_ALLOW:
            errors.append(f"{name}: 检测到 {counts['scrollLeft']} 处 scrollLeft 赋值，滑块滚动必须由 tabs-nav.js 统一协调")

        for k in WRITE_KEYS:
            if counts[k] and name not in DOM_WRITE_ALLOW:
                errors.append(f"{name}: 检测到 {counts[k]} 处裸 {LABELS[k]}，必须改用 PageRuntime.patch / patchOuter / append")

        if (counts["setInterval"] or any(counts[k] for k in WRITE_KEYS)) and "PageRuntime" not in text:
            errors.append(f"{name}: 涉及 DOM 写入或定时，但未接入 PageRuntime")

    vue = PUBLIC / "vendor" / "vue.global.prod.js"
    if not vue.exists() or vue.stat().st_size < 10000:
        errors.append("data/public/vendor/vue.global.prod.js 缺失或为空")
    index = (PUBLIC / "index.html").read_text(encoding="utf-8")
    v_pos = index.find("/vendor/vue.global.prod.js")
    r_pos = index.find("/page-runtime.js")
    if v_pos < 0 or r_pos < 0 or not (v_pos < r_pos < index.find("/app.js")):
        errors.append("index.html 必须按 Vue 3 → page-runtime.js → app.js 的顺序加载")
    if 'src="/page-runtime.js?v=__ROS_ASSETS__"' not in index:
        errors.append("index.html 中 page-runtime.js 未使用 ?v=__ROS_ASSETS__ 防缓存")

    # 新页面必须套用统一模板并注册到 PageRuntime，防止新页面复现重绘/漂移
    template = ROOT / "tools" / "page-template.js"
    if not template.exists() or not re.search(r"(PageRuntime|R)\.register\s*\(", template.read_text(encoding="utf-8")):
        errors.append("tools/page-template.js 缺失或未包含 PageRuntime.register 骨架")
    for path in files:
        name = path.name
        text = path.read_text(encoding="utf-8")
        if re.match(r"^.+-v[3-9]\.js$", name) and "PageRuntime.register(" not in text:
            errors.append(f"{name}: 页面文件必须按 tools/page-template.js 调用 PageRuntime.register")
        for m in re.finditer(r"PageRuntime\.register\s*\(\s*\{", text):
            head = text[m.end():m.end() + 400]
            if not re.search(r"\bid\s*:", head):
                errors.append(f"{name}: PageRuntime.register 必须提供 id（便于 __RENDER_TRACE__ 定位）")
            if not re.search(r"\b(poll|live)\s*:", head):
                errors.append(f"{name}: PageRuntime.register 必须提供 poll 或 live 任务")
    app_text = (PUBLIC / "app.js").read_text(encoding="utf-8")
    if app_text.count("PageRuntime.sync(") < 5:
        errors.append("app.js 必须在路由/自动刷新/切设备/主题/侧栏等处同步 PageRuntime.sync")

    # 侧栏分组折叠状态：app.js 与 nav-hub.js 共用 ros-traffic-groups，
    # 保存的是「已折叠」组 id。还原必须原样取回，取补集会每次刷新反转展开状态
    # （表现为「只展开系统 → 除系统外全展开」交替出现）。
    nav_text = (PUBLIC / "nav-hub.js").read_text(encoding="utf-8")
    m = re.search(r"state\.collapsedGroups\s*=\s*new Set\(NAV_GROUPS\.filter\(([^\n]*)\)", nav_text)
    if not m or "saved.includes(g.id)" not in m.group(1) or "!saved.includes" in m.group(1):
        errors.append("nav-hub.js 还原 ros-traffic-groups 时必须用 saved.includes(g.id)（已折叠集合），禁止取补集")
    if "localStorage.setItem('ros-traffic-groups'" not in app_text and "localStorage.setItem(GROUPS_KEY" not in nav_text:
        errors.append("侧栏折叠状态必须持久化到 ros-traffic-groups")

    # Vue 深化四层护栏：状态口径与孤岛挂载收口在 page-runtime.js，业务页不得自建 Vue app
    runtime_text = (PUBLIC / "page-runtime.js").read_text(encoding="utf-8")
    for key in ("defineComputed", "relTime", "watchGlobal", "watchPage", "resetPageScope", "mountIsland"):
        if key not in runtime_text:
            errors.append(f"page-runtime.js 缺少 {key} 原语")
    # 任务定义为 { interval, run }，runJob 必须取 spec.run 执行；曾经误读 job[kind] 本身
    # 导致所有 register 的 live/poll 任务静默不跑（速率/轮询全部停摆但无报错）。
    if not re.search(r"const\s+fn\s*=\s*spec\s*&&\s*typeof\s+spec\s*===\s*['\"]object['\"]\s*\?\s*spec\.run\s*:\s*spec", runtime_text):
        errors.append("page-runtime.js runJob 必须从 { interval, run } 对象取 spec.run 执行（否则所有定时任务静默不跑）")
    for path in files:
        if path.name == "page-runtime.js":
            continue
        if "Vue.createApp(" in path.read_text(encoding="utf-8"):
            errors.append(f"{path.name}: Vue 孤岛组件必须通过 PageRuntime.mountIsland 挂载")

    # v2Chart 每帧先清空再 appendChild；patch 的「同内容跳过」会让第 2 次起的 '' 清空失效，
    # 旧 path / 渐变 / 刻度文本逐帧累积，表现为波形变胖、填充变浓、坐标数字重影。
    dash_text = (PUBLIC / "dash-v2.js").read_text(encoding="utf-8")
    if "PageRuntime.patch(svg, '', { force: true })" not in dash_text:
        errors.append("dash-v2.js 清空 SVG 必须用 PageRuntime.patch(svg, '', { force: true })，否则逐帧累积图层")

    if errors:
        print("UI runtime check FAILED:")
        for e in errors:
            print("  - " + e)
        return 1
    print(f"UI runtime check OK: {len(files)} JS files, single DOM writer / scheduler / tab coordinator enforced")
    return 0


if __name__ == "__main__":
    sys.exit(main())
