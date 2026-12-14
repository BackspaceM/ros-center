package api

import (
	"strings"
)

// 通知消息的可视化排版，采用 MoviePilot 风格的信息条目式布局：
// 标题行 = 一个类别 emoji + 标题（TG 加粗）；正文按行拆成 📌 条目逐条平铺。
// 不使用分隔线、缩进、落款等装饰，保持紧凑、信息密度高——这是 MP 通知的观感精髓。
//
// 两套输出：
//   - formatNotifyRich：TG Markdown，标题加粗、正文转义；
//   - formatNotifyPlain：企微纯文本，无 Markdown 符号。
//
// Bark 有独立 title/body 字段，仅对 body 加等级前缀，标题仍走系统推送横幅。

// notifyLevelBadge 等级 → emoji 徽标（Bark body 等纯文本场景保留）。
func notifyLevelBadge(level string) string {
	switch level {
	case "critical":
		return "🔴"
	case "warn":
		return "🟠"
	case "recovered":
		return "🟢"
	case "info":
		return "🔵"
	default:
		return "⚪"
	}
}

// notifyKindIcon 类别 → emoji 图标，按 kind 大类（family/enterprise 取冒号前）匹配。
func notifyKindIcon(kind string) string {
	base := kind
	if i := strings.IndexByte(base, ':'); i > 0 {
		base = base[:i]
	}
	switch base {
	case "test":
		return "🔔"
	case "device-offline":
		return "🔌"
	case "link-quality":
		return "📶"
	case "firmware-update":
		return "⬆️"
	case "firewall-drop":
		return "🛡️"
	case "audit":
		return "📋"
	case "log-error":
		return "🚨"
	case "log-warn":
		return "⚠️"
	case "log-info":
		return "ℹ️"
	case "log-recovered":
		return "✅"
	case "family":
		return "👨‍👩‍👧"
	case "enterprise":
		return "💼"
	case "system":
		return "🖥️"
	default:
		return "🔔"
	}
}

// notifyBodyPinned 把正文按换行拆成 📌 条目行；空行保留做自然分隔。
func notifyBodyPinned(text string) string {
	text = strings.TrimRight(text, "\n")
	if text == "" {
		return ""
	}
	lines := strings.Split(text, "\n")
	for i, ln := range lines {
		if strings.TrimSpace(ln) != "" {
			lines[i] = "📌 " + ln
		}
	}
	return strings.Join(lines, "\n")
}

// formatNotifyRich 生成 Telegram Markdown 版：类别 emoji + 加粗标题，正文逐行 📌。
func formatNotifyRich(kind, level, title, text string) string {
	icon := notifyKindIcon(kind)
	head := icon + " *" + escMarkdown(title) + "*"
	body := notifyBodyPinned(escMarkdown(text))
	if body == "" {
		return head
	}
	return head + "\n" + body
}

// formatNotifyPlain 生成企业微信/纯文本版：同 MP 结构，但不使用 Markdown 符号。
func formatNotifyPlain(kind, level, title, text string) string {
	icon := notifyKindIcon(kind)
	head := icon + " " + title
	body := notifyBodyPinned(text)
	if body == "" {
		return head
	}
	return head + "\n" + body
}

// formatBarkBody Bark body：简短的等级徽标前缀 + 正文（标题走独立横幅字段）。
func formatBarkBody(level, text string) string {
	return notifyLevelBadge(level) + " " + text
}

// escRichHTML 转义 Rich Message HTML 中的特殊字符，防止正文里的 < > & 破坏结构。
func escRichHTML(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
	return r.Replace(s)
}

// formatTelegramCard 生成 Telegram 原生富文本卡片的 HTML（Bot API 10.1+ sendRichMessage）。
// 结构：h2 标题（类别 emoji + 标题）→ hr 分隔线 → ul 列表（正文逐条）→ footer 品牌落款。
// 富文本卡片由 TG 客户端原生渲染，标题加大、有层次，区别于纯文本消息。
func formatTelegramCard(kind, level, title, text string) string {
	icon := notifyKindIcon(kind)
	var b strings.Builder
	b.WriteString("<h2>")
	b.WriteString(escRichHTML(icon + " " + title))
	b.WriteString("</h2><hr/>")
	body := strings.TrimRight(text, "\n")
	if body != "" {
		b.WriteString("<ul>")
		for _, ln := range strings.Split(body, "\n") {
			if strings.TrimSpace(ln) != "" {
				b.WriteString("<li>")
				b.WriteString(escRichHTML(ln))
				b.WriteString("</li>")
			}
		}
		b.WriteString("</ul>")
	}
	b.WriteString("<footer>ROS Center · 外部推送</footer>")
	return b.String()
}
