package api

import (
	"strings"
	"testing"
)

func TestFormatNotifyRich(t *testing.T) {
	got := formatNotifyRich("log-warn", "warn", "提醒日志", "static dns entry added by api:Backspace@:: (*6177 = /ip dns")
	// MP 风格：类别 emoji + 加粗标题 + 正文挂 📌，无等级徽标、无分隔线。
	for _, want := range []string{"⚠️", "*提醒日志*", "📌 static dns entry"} {
		if !strings.Contains(got, want) {
			t.Errorf("rich 缺少 %q: %s", want, got)
		}
	}
	for _, bad := range []string{"━━", "🟠"} {
		if strings.Contains(got, bad) {
			t.Errorf("rich 不应含 %q: %s", bad, got)
		}
	}
	// 特殊字符应转义，避免 Markdown 解析错乱
	esc := formatNotifyRich("audit", "critical", "a*b_c", "x`y[z")
	if !strings.Contains(esc, `a\*b\_c`) || !strings.Contains(esc, "x\\`y\\[z") {
		t.Errorf("Markdown 未正确转义: %s", esc)
	}
}

func TestFormatNotifyPlain(t *testing.T) {
	got := formatNotifyPlain("log-recovered", "recovered", "恢复事件 · pppoe", "pppoe-out1: disconnected\nline two")
	for _, want := range []string{"✅", "恢复事件 · pppoe", "📌 pppoe-out1: disconnected", "📌 line two"} {
		if !strings.Contains(got, want) {
			t.Errorf("plain 缺少 %q: %s", want, got)
		}
	}
	if strings.Contains(got, "*") || strings.Contains(got, "━━") {
		t.Errorf("plain 不应含 Markdown 星号或分隔线: %s", got)
	}
}

func TestNotifyLevelBadgeAndIcon(t *testing.T) {
	if notifyLevelBadge("critical") == notifyLevelBadge("info") {
		t.Fatal("不同等级徽标应不同")
	}
	// 子类型归一到大类图标
	if notifyKindIcon("family:late_night") != notifyKindIcon("family") {
		t.Fatal("family 子类型应归一到同一图标")
	}
	if notifyKindIcon("test") == "" {
		t.Fatal("测试消息应有图标")
	}
}

func TestFormatBarkBody(t *testing.T) {
	got := formatBarkBody("warn", "正文")
	if !strings.HasPrefix(got, "🟠") || !strings.Contains(got, "正文") {
		t.Errorf("Bark body 格式错误: %s", got)
	}
}

func TestFormatTelegramCard(t *testing.T) {
	got := formatTelegramCard("log-warn", "warn", "提醒日志", "line <one> & two\nsecond line")
	for _, want := range []string{"<h2>⚠️ 提醒日志</h2>", "<hr/>", "<ul>", "<li>line &lt;one&gt; &amp; two</li>", "<li>second line</li>", "<footer>ROS Center · 外部推送</footer>"} {
		if !strings.Contains(got, want) {
			t.Errorf("卡片缺少 %q: %s", want, got)
		}
	}
	if strings.Contains(got, "<one>") {
		t.Errorf("正文未转义，存在注入风险: %s", got)
	}
}
