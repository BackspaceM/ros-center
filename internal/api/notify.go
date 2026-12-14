package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/backspacem/ros-center-go/internal/datapath"
)

/*
通知渠道：把铃铛通知中心的事件推送到外部渠道。
- 渠道类型：企业微信应用(wecom，支持 http/socks5 代理)、Telegram(tg，支持 http/socks5 代理)、Webhook、Bark。
- 触发源：前端通知中心计算出的未读通知，经 /api/notify/dispatch 上报；
  后端按「通知规则」过滤类别、按渠道启用状态分发，并对同一事件去重节流。
- 配置落盘 notify.json（0600）；token/secret/webhook 全 URL 用 authdb 派生密钥加密，回显一律脱敏。
*/

// 推送失败日志脱敏：*url.Error 会回显含凭据的完整 URL（TG bot token / 企微 corpsecret、access_token），
// 直接打日志会泄漏凭据。统一在日志出口遮掉这些敏感片段。
var (
	notifyRedactBotToken = regexp.MustCompile(`(?i)/bot[^/"\s]+/`)                             // TG: /bot<token>/（token 含冒号）
	notifyRedactQueryKey = regexp.MustCompile(`(?i)(corpid|corpsecret|access_token)=[^&"\s]+`) // 企微 query
	notifyRedactQueryAny = regexp.MustCompile(`([?&][A-Za-z0-9_.-]+)=([^&"\s]+)`)              // 其他渠道 URL 上的 query 凭据（webhook key 等）
	notifyRedactCipher   = regexp.MustCompile(`enc:v1:[A-Za-z0-9+/=_-]+`)                      // 兜底：密文串
)

func redactNotifyErr(msg string) string {
	msg = notifyRedactBotToken.ReplaceAllString(msg, "/bot***/")
	msg = notifyRedactQueryKey.ReplaceAllString(msg, "${1}=***")
	msg = notifyRedactQueryAny.ReplaceAllString(msg, "${1}=***")
	msg = notifyRedactCipher.ReplaceAllString(msg, "enc:v1:***")
	return msg
}

// 通知类别注册表。分组：system = 铃铛通知中心；family = 家庭成员行为；enterprise = 企业员工行为（均由 DPI 洞察产生）。
// 每个 Kind 是稳定标识；audit / family / enterprise 用「前缀:子类型」形式上报，dispatch 归一到大类。
// 新增类别只需在此追加一行，GET /api/notify 会下发给前端渲染，无需改前端硬编码。
type notifyKindDef struct {
	Kind  string `json:"kind"`
	Group string `json:"group"` // system | family | enterprise
	Zh    string `json:"zh"`
	En    string `json:"en"`
	Level string `json:"level"` // 典型级别提示（info/recovered/warn/critical）
}

var notifyKindDefs = []notifyKindDef{
	// ---- 铃铛通知中心（system）----
	{Kind: "device-offline", Group: "system", Zh: "设备连接中断", En: "Device offline", Level: "critical"},
	{Kind: "link-quality", Group: "system", Zh: "链路质量异常", En: "Link quality", Level: "warn"},
	{Kind: "firmware-update", Group: "system", Zh: "固件更新", En: "Firmware update", Level: "info"},
	{Kind: "firewall-drop", Group: "system", Zh: "防火墙丢弃", En: "Firewall drop", Level: "critical"},
	{Kind: "audit", Group: "system", Zh: "审计事件", En: "Audit events", Level: "warn"},
	// ROS 日志分类（与日志中心「通知分类规则」卡片同源，卡片已并入本组）：红/黄/蓝/绿四类。
	{Kind: "log-error", Group: "system", Zh: "严重日志", En: "Critical logs", Level: "critical"},
	{Kind: "log-warn", Group: "system", Zh: "提醒日志", En: "Warning logs", Level: "warn"},
	{Kind: "log-info", Group: "system", Zh: "正常日志", En: "Normal logs", Level: "info"},
	{Kind: "log-recovered", Group: "system", Zh: "恢复事件", En: "Recovered", Level: "recovered"},
	// ---- 家庭成员行为（family）：由 DPI 洞察产生，kind 形如 family:screen_over ----
	// 规则里只需勾选 family 大类即可覆盖全部子类型；子类型单独列出便于将来细分开关。
	{Kind: "family", Group: "family", Zh: "家庭成员行为", En: "Family activity", Level: "warn"},
	{Kind: "family:late_night", Group: "family", Zh: "深夜上网", En: "Late-night use", Level: "warn"},
	{Kind: "family:screen_over", Group: "family", Zh: "屏幕超时", En: "Screen time exceeded", Level: "warn"},
	{Kind: "family:game_over", Group: "family", Zh: "游戏超时", En: "Game time exceeded", Level: "warn"},
	{Kind: "family:short_video_over", Group: "family", Zh: "短视频超时", En: "Short-video time exceeded", Level: "warn"},
	{Kind: "family:adult", Group: "family", Zh: "成人内容", En: "Adult content", Level: "critical"},
	{Kind: "family:study_leisure", Group: "family", Zh: "学习时段娱乐", En: "Leisure during study", Level: "warn"},
	// ---- 企业员工行为（enterprise）：由 DPI 洞察产生，kind 形如 enterprise:job ----
	// 对应 DPI tagRules["enterprise"] 的 job / stock_work / game_work / video_work / shop_work / late_night。
	{Kind: "enterprise", Group: "enterprise", Zh: "员工行为", En: "Employee activity", Level: "warn"},
	{Kind: "enterprise:job", Group: "enterprise", Zh: "求职倾向", En: "Job seeking", Level: "critical"},
	{Kind: "enterprise:stock_work", Group: "enterprise", Zh: "上班炒股", En: "Trading at work", Level: "warn"},
	{Kind: "enterprise:game_work", Group: "enterprise", Zh: "上班游戏", En: "Games at work", Level: "warn"},
	{Kind: "enterprise:video_work", Group: "enterprise", Zh: "上班刷视频", En: "Videos at work", Level: "warn"},
	{Kind: "enterprise:shop_work", Group: "enterprise", Zh: "上班购物", En: "Shopping at work", Level: "warn"},
	{Kind: "enterprise:late_night", Group: "enterprise", Zh: "深夜上网", En: "Late-night use", Level: "warn"},
}

// notifyKinds 是去重的「大类」列表，用于默认规则与规则匹配。
// family:xxx 子类型归一到 family，audit:xxx 归一到 audit，因此这里只放 family/audit 大类。
var notifyKinds = func() []string {
	seen := map[string]bool{}
	out := []string{}
	for _, d := range notifyKindDefs {
		base := d.Kind
		if i := strings.Index(base, ":"); i > 0 {
			base = base[:i]
		}
		if !seen[base] {
			seen[base] = true
			out = append(out, base)
		}
	}
	return out
}()

// notifyChannel 是单个通知渠道。凭据字段在落盘时加密（enc:v1: 前缀），回显时不返回原文。
type notifyChannel struct {
	ID      string `json:"id"`
	Type    string `json:"type"` // wecom | tg | webhook | bark
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`

	// 企业微信应用
	CorpID   string `json:"corpId,omitempty"`
	Secret   string `json:"secret,omitempty"`
	AgentID  string `json:"agentId,omitempty"`
	ToUser   string `json:"toUser,omitempty"` // 默认 @all
	WeComAPI string `json:"wecomApi,omitempty"`

	// Telegram
	BotToken string `json:"botToken,omitempty"`
	ChatID   string `json:"chatId,omitempty"`
	// 代理：none | http | socks5
	ProxyType string `json:"proxyType,omitempty"`
	ProxyHost string `json:"proxyHost,omitempty"` // host:port
	ProxyUser string `json:"proxyUser,omitempty"`
	ProxyPass string `json:"proxyPass,omitempty"`

	// Webhook（通用 JSON POST）/ Bark
	URL      string `json:"url,omitempty"`      // webhook 完整地址，或 bark 推送地址
	Sound    string `json:"sound,omitempty"`    // bark 声音
	Metadata string `json:"metadata,omitempty"` // 预留扩展

	CreatedAt int64 `json:"createdAt"`
}

// notifyRules 决定哪些类别的通知会被推送。Enabled 为历史兼容字段，已不再作为总闸；
// 外部推送是否开启改由渠道自身启用状态聚合决定（任一渠道启用即推送）。
type notifyRules struct {
	Enabled bool            `json:"enabled"`
	Kinds   map[string]bool `json:"kinds"`
	// 最小严重级别：info < recovered < warn < critical；低于此级不推。
	MinLevel string `json:"minLevel"`
	// Levels 定义「每个通知类别属于什么等级」：用户可为每类选择 info/recovered/warn/critical。
	// 未配置的类别回落到 notifyKindDefs 里的默认 Level。
	Levels map[string]string `json:"levels"`
	// 通知中心（右上角铃铛）维度：BellKinds 决定哪些类别进入铃铛，
	// BellMinLevel 决定铃铛里展示的最低等级。与外部推送的 MinLevel/Kinds 相互独立。
	BellKinds    map[string]bool `json:"bellKinds"`
	BellMinLevel string          `json:"bellMinLevel"`
}

// 默认进入铃铛的类别：与历史上铃铛实际展示的 6 类保持一致，保证老用户视图不突变。
var defaultBellKinds = []string{"device-offline", "link-quality", "firmware-update", "firewall-drop", "audit", "log-recovered"}

// notifyDoc 是 notify.json 的完整结构。
// 去重记录（Sent）已从本结构迁到 SQLite 的 notify_sent 表，避免大 JSON 反复解析。
// 旧文件里的 sent 字段在 loadNotify 时一次性迁移到 SQLite，之后写回不再包含。
type notifyDoc struct {
	Channels []notifyChannel `json:"channels"`
	Rules    notifyRules     `json:"rules"`
}

// 通知配置的体积与字段上限：防止误把大段内容（图片/base64）粘进凭据导致 OOM。
const (
	notifyMaxFileBytes  = 2 << 20 // notify.json 超过 2MB 视为异常，拒绝解析并告警
	notifyMaxFieldBytes = 8 << 10 // 单个凭据字段上限 8KB
	notifyMaxSentKeep   = 2000    // SQLite 去重表保留上限
	notifySentTTL       = 7 * 24 * time.Hour
)

// notifySecretFieldList 需要长度校验的凭据/URL 字段（与 notifySecretFields 对齐并补充）。
var notifySecretFieldList = []string{
	"corpId", "secret", "agentId", "toUser", "wecomApi",
	"botToken", "chatId", "proxyType", "proxyHost", "proxyUser", "proxyPass",
	"url", "sound", "metadata",
}

// validateNotifyChannel 返回该渠道里超过长度上限的字段名列表。
func validateNotifyChannel(c notifyChannel) []string {
	var bad []string
	check := func(name, v string) {
		if len(v) > notifyMaxFieldBytes {
			bad = append(bad, name)
		}
	}
	check("corpId", c.CorpID)
	check("secret", c.Secret)
	check("agentId", c.AgentID)
	check("toUser", c.ToUser)
	check("wecomApi", c.WeComAPI)
	check("botToken", c.BotToken)
	check("chatId", c.ChatID)
	check("proxyType", c.ProxyType)
	check("proxyHost", c.ProxyHost)
	check("proxyUser", c.ProxyUser)
	check("proxyPass", c.ProxyPass)
	check("url", c.URL)
	check("sound", c.Sound)
	check("metadata", c.Metadata)
	return bad
}

// defaultNotifyLevels 从类别注册表取每类的默认等级（大类优先，子类型用自身定义）。
func defaultNotifyLevels() map[string]string {
	m := map[string]string{}
	for _, d := range notifyKindDefs {
		if _, exists := m[d.Kind]; !exists || !strings.Contains(d.Kind, ":") {
			m[d.Kind] = d.Level
		}
	}
	return m
}

func defaultNotifyRules() notifyRules {
	k := map[string]bool{}
	for _, x := range notifyKinds {
		k[x] = true
	}
	bk := map[string]bool{}
	for _, x := range defaultBellKinds {
		bk[x] = true
	}
	return notifyRules{Enabled: false, Kinds: k, MinLevel: "info", Levels: defaultNotifyLevels(), BellKinds: bk, BellMinLevel: "info"}
}

func (s *Server) notifyFile() string { return datapath.Path(s.cfg.DataDir, "notify.json") }

// notifyScene 返回当前成员场景。通知类别按它过滤：home 用 system+family，enterprise 用 system+enterprise。
// DPI 不可用时按 home 处理，保证铃铛等 system 类通知始终可见。
func (s *Server) notifyScene() string {
	if s.cfg.DPI != nil {
		sc := s.cfg.DPI.GetInsightConfig().Scenario
		if sc == "enterprise" {
			return "enterprise"
		}
	}
	return "home"
}

// sceneGroup 把场景值（home/enterprise）映射到通知类别分组（family/enterprise）。
func sceneGroup(scene string) string {
	if scene == "enterprise" {
		return "enterprise"
	}
	return "family"
}

// notifyKindsForScene 返回当前场景允许的通知类别定义：system 全量 + 当前成员场景组。
func (s *Server) notifyKindsForScene() []notifyKindDef {
	grp := sceneGroup(s.notifyScene())
	out := make([]notifyKindDef, 0, len(notifyKindDefs))
	for _, d := range notifyKindDefs {
		if d.Group == "system" || d.Group == grp {
			out = append(out, d)
		}
	}
	return out
}

// notifyKindAllowed 判断某事件类别是否属于当前场景。system 恒允许；family/enterprise 需匹配场景。
func (s *Server) notifyKindAllowed(kind string) bool {
	g := notifyGroupOf(kind)
	return g == "system" || g == sceneGroup(s.notifyScene())
}

// notifyGroupOf 返回 kind 所属分组（system / family / enterprise）。
func notifyGroupOf(kind string) string {
	base := kind
	if i := strings.Index(base, ":"); i > 0 {
		base = base[:i]
	}
	for _, d := range notifyKindDefs {
		if d.Kind == base {
			return d.Group
		}
	}
	// log-xxx 归 system；未知类别按 system 放行，避免漏推。
	if strings.HasPrefix(base, "log-") {
		return "system"
	}
	return "system"
}

// loadNotify 从磁盘读取通知配置。带文件体积守卫：异常大文件（历史上被误粘入大段凭据）
// 会被拒绝解析并告警，避免 OOM；此时返回默认配置，不阻塞服务启动。
// 旧文件里的 sent 字段会一次性迁移到 SQLite，写回时不再包含。
func (s *Server) loadNotify() notifyDoc {
	doc := notifyDoc{Channels: []notifyChannel{}, Rules: defaultNotifyRules()}
	info, err := os.Stat(s.notifyFile())
	if err != nil || info.Size() == 0 {
		return doc
	}
	if info.Size() > notifyMaxFileBytes {
		fmt.Fprintf(os.Stderr, "[notify] 配置文件 %s 体积 %d 字节超过上限 %d，拒绝解析（疑似凭据被粘入大段内容）；请检查/清理该文件\n",
			s.notifyFile(), info.Size(), notifyMaxFileBytes)
		return doc
	}
	b, err := os.ReadFile(s.notifyFile())
	if err != nil || len(b) == 0 {
		return doc
	}
	// 用带 sent 的临时结构解析，兼容旧文件里的去重记录。
	var raw struct {
		Channels []notifyChannel  `json:"channels"`
		Rules    notifyRules      `json:"rules"`
		Sent     map[string]int64 `json:"sent,omitempty"`
	}
	if json.Unmarshal(b, &raw) != nil {
		fmt.Fprintf(os.Stderr, "[notify] 配置文件 %s 解析失败，使用默认配置\n", s.notifyFile())
		return doc
	}
	// 一次性迁移旧 sent 到 SQLite：只在 SQLite 里没有记录时导入，避免覆盖新数据。
	if len(raw.Sent) > 0 && s.cfg.DB != nil {
		existing := s.cfg.DB.NotifySentLoad(1)
		if len(existing) == 0 {
			for k, ts := range raw.Sent {
				_ = s.cfg.DB.NotifySentSet(k, ts)
			}
			fmt.Fprintf(os.Stderr, "[notify] 已从 notify.json 迁移 %d 条去重记录到 SQLite\n", len(raw.Sent))
		}
	}
	if raw.Channels != nil {
		doc.Channels = raw.Channels
	}
	if raw.Rules.Kinds != nil {
		doc.Rules = raw.Rules
		// 补齐新增类别，保证老配置也能勾选新类别
		for _, k := range notifyKinds {
			if _, ok := doc.Rules.Kinds[k]; !ok {
				doc.Rules.Kinds[k] = true
			}
		}
	}
	if doc.Rules.MinLevel == "" {
		doc.Rules.MinLevel = "info"
	}
	// 补齐每类等级：老配置没有 levels 字段时用注册表默认值；已有配置补新增类别。
	if doc.Rules.Levels == nil {
		doc.Rules.Levels = map[string]string{}
	}
	for k, v := range defaultNotifyLevels() {
		if cur, ok := doc.Rules.Levels[k]; !ok || cur == "" {
			doc.Rules.Levels[k] = v
		}
	}
	// 补齐通知中心（铃铛）维度：老配置没有时给默认 6 类；已有配置补新增类别（默认不进铃铛）。
	if doc.Rules.BellKinds == nil {
		doc.Rules.BellKinds = map[string]bool{}
		for _, x := range defaultBellKinds {
			doc.Rules.BellKinds[x] = true
		}
	} else {
		for _, k := range notifyKinds {
			if _, ok := doc.Rules.BellKinds[k]; !ok {
				doc.Rules.BellKinds[k] = false
			}
		}
	}
	if doc.Rules.BellMinLevel == "" {
		doc.Rules.BellMinLevel = "info"
	}
	return doc
}

func (s *Server) saveNotify(d notifyDoc) error {
	b, err := json.MarshalIndent(d, "", "  ")
	if err != nil {
		return err
	}
	if len(b) > notifyMaxFileBytes {
		return fmt.Errorf("通知配置体积 %d 字节超过上限 %d，拒绝写入", len(b), notifyMaxFileBytes)
	}
	if err := os.MkdirAll(filepath.Dir(s.notifyFile()), 0700); err != nil {
		return err
	}
	// 原子写：先写临时文件再 rename，避免读者读到半截 JSON。
	// 临时文件必须用 os.CreateTemp 生成随机后缀，保证任何并发调用都不会争用同一路径。
	// 曾用 PID+纳秒拼名，但时钟分辨率不足时并发会拿到相同时间戳、互相删掉临时文件，
	// 导致 "rename ... no such file or directory"（对应前端速点报错）。
	tmpFile, err := os.CreateTemp(filepath.Dir(s.notifyFile()), ".notify-*.tmp")
	if err != nil {
		return err
	}
	tmp := tmpFile.Name()
	if _, err := tmpFile.Write(b); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, s.notifyFile()); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	// 配置已变更：清掉审计扫描器的 attempted 记忆，让修好渠道后能立即重推。
	s.resetAuditAttempted()
	return nil
}

// 凭据字段清单：这些字段落盘加密、回显脱敏。
var notifySecretFields = []string{"secret", "botToken", "proxyPass", "corpId", "url"}

func (s *Server) sealChannel(c notifyChannel) notifyChannel {
	if s.cfg.DB == nil {
		return c
	}
	seal := func(v string) string {
		// 已经是密文（编辑/保存规则时沿用的旧值）不能再加密一次，否则会套两层 enc:v1:，
		// 解一层后仍是密文，发送时就会把密文当 CorpID / Secret 发出去（企微报 40013）。
		if v == "" || strings.HasPrefix(v, "enc:v1:") {
			return v
		}
		if out, err := s.cfg.DB.EncryptSecret(v); err == nil {
			return out
		}
		return v
	}
	c.Secret = seal(c.Secret)
	c.BotToken = seal(c.BotToken)
	c.ProxyPass = seal(c.ProxyPass)
	c.CorpID = seal(c.CorpID)
	c.URL = seal(c.URL)
	return c
}

func (s *Server) unsealChannel(c notifyChannel) notifyChannel {
	if s.cfg.DB == nil {
		return c
	}
	open := func(v string) string {
		// 逐层解开，兼容历史上被重复加密的配置；解不开就返回空，绝不把密文当凭据发出去。
		for i := 0; i < 4 && strings.HasPrefix(v, "enc:v1:"); i++ {
			next := s.cfg.DB.DecryptSecret(v)
			if next == "" {
				return ""
			}
			v = next
		}
		return v
	}
	c.Secret = open(c.Secret)
	c.BotToken = open(c.BotToken)
	c.ProxyPass = open(c.ProxyPass)
	c.CorpID = open(c.CorpID)
	c.URL = open(c.URL)
	return c
}

// masked 常量：前端回显代表「已配置但隐藏」，保存时遇到它保留原值。
const notifyMask = "********"

type notifyChannelView struct {
	notifyChannel
	HasSecret map[string]bool `json:"hasSecret"`
}

// channelView 返回脱敏视图：凭据字段不回传，只给 hasSecret 布尔标记。
func (s *Server) channelView(c notifyChannel) notifyChannelView {
	has := map[string]bool{}
	clean := c
	if c.Secret != "" {
		has["secret"] = true
	}
	if c.BotToken != "" {
		has["botToken"] = true
	}
	if c.ProxyPass != "" {
		has["proxyPass"] = true
	}
	if c.CorpID != "" {
		has["corpId"] = true
	}
	if c.URL != "" {
		has["url"] = true
	}
	clean.Secret, clean.BotToken, clean.ProxyPass, clean.CorpID, clean.URL = "", "", "", "", ""
	return notifyChannelView{notifyChannel: clean, HasSecret: has}
}

// ---------- API ----------

func (s *Server) handleNotify(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case "GET":
		d := s.loadNotify()
		views := make([]notifyChannelView, 0, len(d.Channels))
		for _, c := range d.Channels {
			views = append(views, s.channelView(c))
		}
		sentCount := 0
		if s.cfg.DB != nil {
			sentCount = len(s.cfg.DB.NotifySentLoad(0))
		}
		s.json(w, 200, map[string]any{
			"channels": views, "rules": d.Rules,
			"kinds": notifyKinds, "kindDefs": s.notifyKindsForScene(), "allKindDefs": notifyKindDefs, "scene": s.notifyScene(),
			"sent": sentCount, "go": true,
		})
	case "POST":
		b, _ := s.readBody(r, 1<<20)
		action := s.str(b["action"])
		switch action {
		case "save":
			// 串行化整段 load→改→save：多个并发保存（含前端速点）曾因共用
			// notify.json.tmp 而在 rename 时报 no such file or directory。
			s.notifyMu.Lock()
			s.saveNotifyLocked(w, b)
			s.notifyMu.Unlock()
		case "clear-sent":
			if s.cfg.DB != nil {
				if err := s.cfg.DB.NotifySentClear(); err != nil {
					s.err(w, 400, err.Error())
					return
				}
			}
			s.json(w, 200, map[string]any{"ok": true})
		default:
			s.err(w, 400, "未知操作 / unknown action")
		}
	default:
		s.err(w, 405, "method not allowed")
	}
}

// saveNotifyLocked 完成"读取当前配置→合并回传→落盘"。调用方须持有 s.notifyMu。
func (s *Server) saveNotifyLocked(w http.ResponseWriter, b map[string]any) {
	d := s.loadNotify()
	// 整体保存规则 + 渠道（前端编辑单个渠道后回传完整 channels）。
	if rulesRaw, ok := b["rules"]; ok {
		if m, ok := rulesRaw.(map[string]any); ok {
			nr := defaultNotifyRules()
			if v, ok := m["enabled"].(bool); ok {
				nr.Enabled = v
			}
			if v, ok := m["minLevel"].(string); ok && v != "" {
				nr.MinLevel = v
			}
			if km, ok := m["kinds"].(map[string]any); ok {
				for k, vv := range km {
					if bv, ok := vv.(bool); ok {
						nr.Kinds[k] = bv
					}
				}
			}
			// 每类等级：只接受合法取值，避免脏数据影响过滤。
			if lm, ok := m["levels"].(map[string]any); ok {
				for k, vv := range lm {
					if sv, ok := vv.(string); ok {
						if _, valid := notifyLevelRank[sv]; valid {
							nr.Levels[k] = sv
						}
					}
				}
			}
			// 通知中心（铃铛）：类别开关整体以回传为准（先清空默认，再写入回传值）。
			if bm, ok := m["bellKinds"].(map[string]any); ok {
				nr.BellKinds = map[string]bool{}
				for k, vv := range bm {
					if bv, ok := vv.(bool); ok {
						nr.BellKinds[k] = bv
					}
				}
			}
			if v, ok := m["bellMinLevel"].(string); ok {
				if _, valid := notifyLevelRank[v]; valid {
					nr.BellMinLevel = v
				}
			}
			d.Rules = nr
		}
	}
	if arr, ok := b["channels"].([]any); ok {
		merged, err := s.mergeChannelsChecked(d.Channels, arr)
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		d.Channels = merged
	}
	if err := s.saveNotify(d); err != nil {
		s.err(w, 400, "通知配置写入失败: "+err.Error())
		return
	}
	s.json(w, 200, map[string]any{"ok": true, "saved": len(d.Channels)})
}

// mergeChannelsChecked 用前端回传的渠道覆盖本地；遇到掩码凭据保留原密文，避免编辑时被清空。
// 落盘前对每个字段做长度校验，防止大段内容写入 notify.json 导致 OOM。
func (s *Server) mergeChannelsChecked(old []notifyChannel, arr []any) ([]notifyChannel, error) {
	prev := map[string]notifyChannel{}
	for _, c := range old {
		prev[c.ID] = c
	}
	out := make([]notifyChannel, 0, len(arr))
	for _, raw := range arr {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		var c notifyChannel
		buf, _ := json.Marshal(m)
		_ = json.Unmarshal(buf, &c)
		if c.ID == "" {
			c.ID = fmt.Sprintf("ch-%d", time.Now().UnixNano())
		}
		if c.CreatedAt == 0 {
			c.CreatedAt = time.Now().UnixMilli()
		}
		if c.Type == "" {
			c.Type = "webhook"
		}
		if c.ToUser == "" {
			c.ToUser = "@all"
		}
		// 掩码或空凭据：沿用旧值（仍是密文），不重复加密。
		keep := prev[c.ID]
		if c.Secret == "" || c.Secret == notifyMask {
			c.Secret = keep.Secret
		}
		if c.BotToken == "" || c.BotToken == notifyMask {
			c.BotToken = keep.BotToken
		}
		if c.ProxyPass == "" || c.ProxyPass == notifyMask {
			c.ProxyPass = keep.ProxyPass
		}
		if c.CorpID == "" || c.CorpID == notifyMask {
			c.CorpID = keep.CorpID
		}
		if c.URL == "" || c.URL == notifyMask {
			c.URL = keep.URL
		}
		// 长度校验：拒绝超长字段（含从旧值继承的密文）。
		if bad := validateNotifyChannel(c); len(bad) > 0 {
			return nil, fmt.Errorf("渠道 %q 字段过长（上限 %d 字节）: %s", c.Name, notifyMaxFieldBytes, strings.Join(bad, ", "))
		}
		out = append(out, s.sealChannel(c))
	}
	return out, nil
}

// handleNotifyTest 对指定渠道（可临时不落盘）发送一条测试消息。
func (s *Server) handleNotifyTest(w http.ResponseWriter, r *http.Request) {
	b, _ := s.readBody(r, 1<<20)
	var c notifyChannel
	// 支持传 id（用已存渠道）或直接传 channel 对象（保存前预览）。
	if id := s.str(b["id"]); id != "" {
		for _, x := range s.loadNotify().Channels {
			if x.ID == id {
				c = x
				break
			}
		}
		if c.ID == "" {
			s.err(w, 404, "渠道不存在")
			return
		}
		c = s.unsealChannel(c)
	} else if raw, ok := b["channel"]; ok {
		buf, _ := json.Marshal(raw)
		_ = json.Unmarshal(buf, &c)
		// 临时对象里的掩码凭据用已存渠道补全
		if c.ID != "" {
			for _, x := range s.loadNotify().Channels {
				if x.ID == c.ID {
					x = s.unsealChannel(x)
					if c.Secret == "" || c.Secret == notifyMask {
						c.Secret = x.Secret
					}
					if c.BotToken == "" || c.BotToken == notifyMask {
						c.BotToken = x.BotToken
					}
					if c.ProxyPass == "" || c.ProxyPass == notifyMask {
						c.ProxyPass = x.ProxyPass
					}
					if c.CorpID == "" || c.CorpID == notifyMask {
						c.CorpID = x.CorpID
					}
					if c.URL == "" || c.URL == notifyMask {
						c.URL = x.URL
					}
					break
				}
			}
		}
	} else {
		s.err(w, 400, "缺少渠道")
		return
	}
	if !c.Enabled && s.str(b["id"]) == "" {
		// 预览未启用的渠道也允许测试，不强制 enabled
		_ = c
	}
	msg := notifyMessage{
		Kind: "test", Level: "info",
		Title: "ROS Center 测试消息 / Test",
		Text:  "如果你收到这条消息，说明通知渠道配置成功。\nIf you see this, the notification channel works.",
		Time:  time.Now(),
	}
	if err := s.pushToChannel(c, msg); err != nil {
		s.json(w, 200, map[string]any{"ok": false, "error": redactNotifyErr(err.Error())})
		return
	}
	s.json(w, 200, map[string]any{"ok": true})
}

// ---------- 分发引擎 ----------

type notifyMessage struct {
	Kind  string
	Level string // info | recovered | warn | critical
	Title string
	Text  string
	Time  time.Time
}

var notifyLevelRank = map[string]int{"info": 0, "recovered": 1, "warn": 2, "critical": 3}

// notifyEvent 是前端上报的单条通知（只含可序列化字段）。
type notifyEvent struct {
	Key   string `json:"key"`
	Kind  string `json:"kind"`
	Level string `json:"level"`
	Title string `json:"title"`
	Text  string `json:"text"`
	TS    int64  `json:"ts"`
	// Sticky 表示按 key 永久去重（直到 notify_sent 的 7 天 TTL 清理），不受 30 分钟窗口限制。
	// 成员行为标签用它在"刚达标"那天只推一次，天数跃升时因 key 变化才再推。
	Sticky bool `json:"-"`
}

// handleNotifyDispatch 接收铃铛通知中心的未读事件，按规则过滤后推送到启用渠道。
// 外部推送是否开启由渠道自身启用状态聚合决定：任一渠道启用即推送，全部停用则不推。
func (s *Server) handleNotifyDispatch(w http.ResponseWriter, r *http.Request) {
	d := s.loadNotify()
	b, _ := s.readBody(r, 1<<16)
	raw, _ := b["events"].([]any)
	events := make([]notifyEvent, 0, len(raw))
	for _, item := range raw {
		buf, _ := json.Marshal(item)
		var ev notifyEvent
		if json.Unmarshal(buf, &ev) == nil {
			events = append(events, ev)
		}
	}
	pushed := s.dispatchNotifyEvents(&d, events)
	s.json(w, 200, map[string]any{"ok": true, "pushed": pushed, "channels": len(d.Channels)})
}

// notifyEffectiveLevel 解析某类通知的实际等级：用户在「规则」里为每类指定的等级优先，
// 子类型（如 family:adult）先查自身，未配置则回落到大类（family），再回落到事件自带等级。
func notifyEffectiveLevel(rules notifyRules, kind, baseKind, fallback string) string {
	if rules.Levels != nil {
		if lv, ok := rules.Levels[kind]; ok && lv != "" {
			if _, valid := notifyLevelRank[lv]; valid {
				return lv
			}
		}
		if kind != baseKind {
			if lv, ok := rules.Levels[baseKind]; ok && lv != "" {
				if _, valid := notifyLevelRank[lv]; valid {
					return lv
				}
			}
		}
	}
	if _, valid := notifyLevelRank[fallback]; valid && fallback != "" {
		return fallback
	}
	return "info"
}

// dispatchNotifyEvents 是分发引擎：按规则过滤 + 30 分钟去重 + 推送到所有启用渠道，并回写去重记录。
// 返回实际推送成功的事件数。去重记录写入 SQLite（notify_sent），不再回写 notify.json。
func (s *Server) dispatchNotifyEvents(d *notifyDoc, events []notifyEvent) int {
	now := time.Now()
	minRank := notifyLevelRank[d.Rules.MinLevel]
	pushed := 0
	for _, ev := range events {
		baseKind := ev.Kind
		if i := strings.Index(baseKind, ":"); i > 0 {
			baseKind = baseKind[:i]
		}
		// 场景过滤：家庭场景只推 system+family，企业场景只推 system+enterprise。
		// 避免切到企业后还收到家庭成员行为推送（反之亦然）。
		if !s.notifyKindAllowed(ev.Kind) {
			continue
		}
		// 外部推送类别开关：用户在「规则」里勾选的类别才推送；缺省（老配置/新类别）视为允许。
		// 这样可对所有类型（system 各类 + family/enterprise 行为事件）按类别精确选择。
		if allowed, ok := d.Rules.Kinds[baseKind]; ok && !allowed {
			continue
		}
		// 规则：用「每类通知的等级」覆盖事件自带等级，再按最低级别过滤。
		effLevel := notifyEffectiveLevel(d.Rules, ev.Kind, baseKind, ev.Level)
		if notifyLevelRank[effLevel] < minRank {
			continue
		}
		ev.Level = effLevel
		if ev.Key == "" {
			ev.Key = baseKind + "|" + ev.Title
		}
		// 去重 + 节流：普通事件同一 key 30 分钟内只推一次；
		// Sticky 事件（成员行为标签）按 key 永久去重——当天达标后不再重复，
		// 直到达标值变化产生新 key（如深夜上网从 2 天升到 3 天）才再推一次。
		if s.cfg.DB != nil {
			if last, ok := s.cfg.DB.NotifySentHas(ev.Key); ok {
				if ev.Sticky || now.UnixMilli()-last < 30*60*1000 {
					continue
				}
			}
		}
		msg := notifyMessage{Kind: ev.Kind, Level: ev.Level, Title: ev.Title, Text: ev.Text}
		if ev.TS > 0 {
			msg.Time = time.UnixMilli(ev.TS)
		} else {
			msg.Time = now
		}
		anyOK := false
		for _, c := range d.Channels {
			if !c.Enabled {
				continue
			}
			if err := s.pushToChannel(s.unsealChannel(c), msg); err == nil {
				anyOK = true
			} else {
				fmt.Fprintf(os.Stderr, "[notify] push %s(%s) failed: %s\n", c.Name, c.Type, redactNotifyErr(err.Error()))
			}
		}
		if anyOK {
			if s.cfg.DB != nil {
				_ = s.cfg.DB.NotifySentSet(ev.Key, now.UnixMilli())
			}
			pushed++
		}
	}
	// 清理过期与超限的去重记录，避免无限增长（TTL 7 天 + 最多 2000 条）。
	if s.cfg.DB != nil && pushed > 0 {
		n := s.cfg.DB.NotifySentPrune(now.Add(-notifySentTTL).UnixMilli(), notifyMaxSentKeep)
		if n > 0 {
			fmt.Fprintf(os.Stderr, "[notify] 去重表清理 %d 条过期/超限记录\n", n)
		}
	}
	return pushed
}

// memberTagDedupKey 构造成员行为标签的稳定去重 key（配合 Sticky 使用）：
//   - 天数类（unit=days，如深夜上网）：按达标天数分档，天数每次跃升（2 天→3 天）
//     视为新的一次达标，再推一次；同一天数当天及之后重复扫描都不再推。
//   - 秒数类（unit=seconds，如工作时段炒股）：数值每轮扫描都在微增，若按数值分档会
//     反复推送，故按自然日聚合——当天首次达标推一次，当天不再重复。
func memberTagDedupKey(kind, member string, value int64, unit string) string {
	if unit == "days" {
		return fmt.Sprintf("%s|%s|d%d", kind, member, value)
	}
	return fmt.Sprintf("%s|%s|%s", kind, member, time.Now().Format("20060102"))
}

// PushMemberEvent 供 DPI 洞察等后端模块直接推送成员/员工事件（不依赖前端铃铛在线）。
// scene 取 "home"（家庭成员）或 "enterprise"（企业员工），决定归一到 family / enterprise 大类做规则匹配；
// subType 是行为子类型，如 late_night / screen_over / job；空 scene 按 home 兼容旧调用。
// 示例：s.PushMemberEvent("enterprise", "job", "critical", "员工求职倾向", "张三近 7 天有 3 天访问招聘网站")
func (s *Server) PushMemberEvent(scene, subType, level, title, text string) int {
	return s.pushMemberEventTag(scene, subType, level, title, text, "", 0, false)
}

// pushMemberEventTag 是成员事件的统一推送入口。sticky=true 时按 tagValue/tagUnit 生成的
// 档位 key 做永久去重（当天达标只推一次，档位跃升才再推），用于后端定时扫描与页面即时推送。
func (s *Server) pushMemberEventTag(scene, subType, level, title, text, member string, tagValue int64, sticky bool, unit ...string) int {
	if scene != "enterprise" {
		scene = "home"
	}
	base := "family"
	if scene == "enterprise" {
		base = "enterprise"
	}
	d := s.loadNotify()
	kind := base
	if subType != "" {
		kind = base + ":" + subType
	}
	if level == "" {
		level = "warn"
	}
	key := ""
	if sticky {
		u := ""
		if len(unit) > 0 {
			u = unit[0]
		}
		key = memberTagDedupKey(kind, member, tagValue, u)
	}
	ev := notifyEvent{Kind: kind, Level: level, Title: title, Text: text, Key: key, Sticky: sticky}
	return s.dispatchNotifyEvents(&d, []notifyEvent{ev})
}

// PushFamilyEvent 是 PushMemberEvent 的家庭场景兼容入口（保留旧调用签名）。
func (s *Server) PushFamilyEvent(subType, level, title, text string) int {
	return s.PushMemberEvent("home", subType, level, title, text)
}

// 行为子类型 → 通知标题 / 单位文案（家庭与企业共用，措辞按场景微调）。
var memberTagCopy = map[string][2]string{
	"late_night":       {"深夜上网", "深夜时段上网 %d 天"},
	"screen_over":      {"屏幕超时", "屏幕使用超过每日上限 %d 天"},
	"game_over":        {"游戏超时", "游戏时长超过每日上限 %d 天"},
	"short_video_over": {"短视频超时", "短视频时长超过每日上限 %d 天"},
	"adult":            {"成人内容", "访问成人内容 %d 天"},
	"study_leisure":    {"学习时段娱乐", "学习时段娱乐 %d 秒"},
	"job":              {"求职倾向", "访问招聘网站 %d 天"},
	"stock_work":       {"上班炒股", "工作时段炒股 %d 秒"},
	"game_work":        {"上班游戏", "工作时段游戏 %d 秒"},
	"video_work":       {"上班刷视频", "工作时段看视频 %d 秒"},
	"shop_work":        {"上班购物", "工作时段购物 %d 秒"},
}

// onDPIMemberTag 由 DPI 服务回调：把 high 级行为标签转成通知事件。
// 用 goroutine 异步推送，避免通知渠道网络等待拖慢洞察接口。
func (s *Server) onDPIMemberTag(scene, member, subType, level string, value int64, unit string) {
	who := "家庭成员"
	if scene == "enterprise" {
		who = "员工"
	}
	copy := memberTagCopy[subType]
	label, tmpl := copy[0], copy[1]
	if label == "" {
		label = subType
	}
	if tmpl == "" {
		tmpl = "%d " + unit
	}
	title := who + "·" + label + " · " + member
	text := member + " " + fmt.Sprintf(tmpl, value)
	if level == "" {
		level = "warn"
	}
	// 走 sticky 档位去重：当天达标只推一次，档位跃升（天数+1）才再推，
	// 避免后端定时扫描每 10 分钟把同一件事重复推给渠道。
	go s.pushMemberEventTag(scene, subType, level, title, text, member, value, true, unit)
}

// pushToChannel 按渠道类型发送消息。
func (s *Server) pushToChannel(c notifyChannel, m notifyMessage) error {
	// 按渠道做可视化排版：TG 用 Markdown 富文本、企微用 emoji + 分隔线的纯文本，
	// Bark 仅给 body 加等级徽标（title 走系统横幅）。webhook 保持原始结构化字段。
	switch c.Type {
	case "wecom":
		return s.pushWecom(c, m.Title, formatNotifyPlain(m.Kind, m.Level, m.Title, m.Text))
	case "tg":
		return s.pushTelegram(c, m)
	case "webhook":
		return s.pushWebhook(c, m)
	case "bark":
		return s.pushBark(c, m.Title, formatBarkBody(m.Level, m.Text))
	default:
		return fmt.Errorf("不支持的渠道类型 %q", c.Type)
	}
}

// ---- 企业微信应用 ----
func (s *Server) pushWecom(c notifyChannel, title, text string) error {
	corpID, secret, agentID := c.CorpID, c.Secret, c.AgentID
	if corpID == "" || secret == "" || agentID == "" {
		return errors.New("企业微信应用缺少 CorpID / Secret / AgentID")
	}
	apiBase := strings.TrimRight(c.WeComAPI, "/")
	if apiBase == "" {
		apiBase = "https://qyapi.weixin.qq.com/cgi-bin"
	}
	// 企业微信「可信 IP」要求固定公网出口，无静态 IP 时有两种方案：
	//  1) 推荐：VPS 上用 Nginx 反代 qyapi.weixin.qq.com，把 WeComAPI 填成 https://VPS/cgi-bin，
	//     VPS 真实 IP 加入企微可信 IP —— 请求直接打到 VPS，由 VPS 出口（MoviePilot 同款）。
	//  2) 兼容：历史渠道若仍配了 http/socks5 代理字段，继续按代理出口（下方 client）。
	// 注意：企微表单已不再暴露代理字段，仅保留对旧配置兼容。
	client := notifyHTTPClientWithProxy(c, 8*time.Second)
	// 取 access_token
	tokURL := fmt.Sprintf("%s/gettoken?corpid=%s&corpsecret=%s", apiBase,
		url.QueryEscape(corpID), url.QueryEscape(secret))
	resp, err := client.Get(tokURL)
	if err != nil {
		return err
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	var tok struct {
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
		Token   string `json:"access_token"`
	}
	if json.Unmarshal(body, &tok) != nil || tok.Token == "" {
		return fmt.Errorf("获取 access_token 失败: %s", string(body))
	}
	toUser := c.ToUser
	if toUser == "" {
		toUser = "@all"
	}
	payload := map[string]any{
		"touser": toUser, "msgtype": "text", "agentid": toAInt(agentID),
		"text": map[string]string{"content": title + "\n" + text},
	}
	buf, _ := json.Marshal(payload)
	sendURL := fmt.Sprintf("%s/message/send?access_token=%s", apiBase, url.QueryEscape(tok.Token))
	r, err := client.Post(sendURL, "application/json", bytes.NewReader(buf))
	if err != nil {
		return err
	}
	defer r.Body.Close()
	out, _ := io.ReadAll(r.Body)
	var res struct {
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
	}
	if json.Unmarshal(out, &res) != nil || res.ErrCode != 0 {
		return fmt.Errorf("企业微信发送失败: %s", string(out))
	}
	return nil
}

// ---- Telegram ----
func (s *Server) pushTelegram(c notifyChannel, m notifyMessage) error {
	if c.BotToken == "" || c.ChatID == "" {
		return errors.New("Telegram 缺少 Bot Token / Chat ID")
	}
	client := notifyHTTPClientWithProxy(c, 10*time.Second)
	// 优先发 Bot API 10.1+ 的原生富文本卡片（h2 标题 + hr 分隔线 + 列表 + footer）。
	// 旧客户端/不支持时自动回退到 Markdown 文本，确保通知不丢。
	if err := s.pushTelegramRich(client, c, m); err == nil {
		return nil
	} else {
		fmt.Fprintf(os.Stderr, "[notify] telegram rich message failed, fallback to text: %s\n", redactNotifyErr(err.Error()))
	}
	return s.pushTelegramText(client, c, m)
}

// pushTelegramRich 发送 Telegram 原生富文本卡片（sendRichMessage + html）。
func (s *Server) pushTelegramRich(client *http.Client, c notifyChannel, m notifyMessage) error {
	payload := map[string]any{
		"chat_id": c.ChatID,
		"rich_message": map[string]any{
			"html": formatTelegramCard(m.Kind, m.Level, m.Title, m.Text),
		},
	}
	buf, _ := json.Marshal(payload)
	endpoint := fmt.Sprintf("https://api.telegram.org/bot%s/sendRichMessage", c.BotToken)
	resp, err := client.Post(endpoint, "application/json", bytes.NewReader(buf))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	var res struct {
		OK          bool   `json:"ok"`
		Description string `json:"description"`
	}
	if json.Unmarshal(out, &res) != nil || !res.OK {
		return fmt.Errorf("sendRichMessage: %s", res.Description)
	}
	return nil
}

// pushTelegramText 回退路径：传统的 Markdown 文本消息（sendMessage）。
func (s *Server) pushTelegramText(client *http.Client, c notifyChannel, m notifyMessage) error {
	message := formatNotifyRich(m.Kind, m.Level, m.Title, m.Text)
	if message == "" {
		message = "*" + escMarkdown(m.Title) + "*"
	}
	endpoint := fmt.Sprintf("https://api.telegram.org/bot%s/sendMessage", c.BotToken)
	form := url.Values{}
	form.Set("chat_id", c.ChatID)
	form.Set("text", message)
	form.Set("parse_mode", "Markdown")
	resp, err := client.PostForm(endpoint, form)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	var res struct {
		OK          bool   `json:"ok"`
		Description string `json:"description"`
	}
	if json.Unmarshal(out, &res) != nil || !res.OK {
		return fmt.Errorf("Telegram 发送失败: %s", string(out))
	}
	return nil
}

func escMarkdown(s string) string {
	r := strings.NewReplacer("*", "\\*", "_", "\\_", "`", "\\`", "[", "\\[")
	return r.Replace(s)
}

// ---- Webhook（通用 JSON POST）----
func (s *Server) pushWebhook(c notifyChannel, m notifyMessage) error {
	if c.URL == "" {
		return errors.New("Webhook 缺少 URL")
	}
	payload := map[string]any{
		"title": m.Title, "text": m.Text, "kind": m.Kind,
		"level": m.Level, "time": m.Time.UnixMilli(),
	}
	buf, _ := json.Marshal(payload)
	resp, err := notifyHTTPClient("", 10*time.Second).Post(c.URL, "application/json", bytes.NewReader(buf))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		out, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("Webhook 返回 %d: %s", resp.StatusCode, string(out))
	}
	return nil
}

// ---- Bark ----
func (s *Server) pushBark(c notifyChannel, title, text string) error {
	if c.URL == "" {
		return errors.New("Bark 缺少推送 URL")
	}
	base := strings.TrimRight(c.URL, "/")
	payload := map[string]string{"title": title, "body": text}
	if c.Sound != "" {
		payload["sound"] = c.Sound
	}
	buf, _ := json.Marshal(payload)
	resp, err := notifyHTTPClient("", 10*time.Second).Post(base, "application/json", bytes.NewReader(buf))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		out, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("Bark 返回 %d: %s", resp.StatusCode, string(out))
	}
	return nil
}

// ---- HTTP 客户端与代理 ----

// notifyHTTPClient 使用独立 transport，显式禁用环境代理（避免构建/运行环境的代理干扰），
// 需要代理时由 notifyHTTPClientWithProxy 单独设置。
func notifyHTTPClient(_ string, timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy: nil, // 不走环境变量代理；TG 的代理由 WithProxy 精确控制
		},
	}
}

func notifyHTTPClientWithProxy(c notifyChannel, timeout time.Duration) *http.Client {
	client := notifyHTTPClient("", timeout)
	pt := strings.ToLower(strings.TrimSpace(c.ProxyType))
	if pt == "" || pt == "none" || c.ProxyHost == "" {
		return client
	}
	tr := &http.Transport{}
	switch pt {
	case "http":
		proxyURL := c.ProxyHost
		if !strings.Contains(proxyURL, "://") {
			proxyURL = "http://" + proxyURL
		}
		if u, err := url.Parse(proxyURL); err == nil {
			if c.ProxyUser != "" {
				u.User = url.UserPassword(c.ProxyUser, c.ProxyPass)
			}
			tr.Proxy = http.ProxyURL(u)
		}
	case "socks5":
		addr := c.ProxyHost
		user, pass := c.ProxyUser, c.ProxyPass
		tr.DialContext = func(ctx context.Context, network, target string) (net.Conn, error) {
			return socks5Dial(ctx, addr, target, user, pass)
		}
	default:
		return client
	}
	client.Transport = tr
	return client
}

// socks5Dial 用标准库实现 SOCKS5 CONNECT（含用户名/密码认证 RFC 1929），供 Telegram 走 socks5 代理。
// proxyAddr 是代理地址 host:port，target 是最终目标 host:port（由 http.Transport 传入）。
func socks5Dial(ctx context.Context, proxyAddr, target, user, pass string) (net.Conn, error) {
	d := net.Dialer{}
	conn, err := d.DialContext(ctx, "tcp", proxyAddr)
	if err != nil {
		return nil, err
	}
	success := false
	defer func() {
		if !success {
			conn.Close()
		}
	}()

	// 1) 方法协商：有账号密码则声明 0x02，否则 0x00
	methods := []byte{0x05, 0x01, 0x00}
	if user != "" {
		methods = []byte{0x05, 0x02, 0x00, 0x02}
	}
	if _, err := conn.Write(methods); err != nil {
		return nil, err
	}
	greeting := make([]byte, 2)
	if _, err := io.ReadFull(conn, greeting); err != nil {
		return nil, err
	}
	if greeting[0] != 0x05 {
		return nil, errors.New("SOCKS5 版本不匹配")
	}
	if greeting[1] == 0x02 && user != "" {
		// 2) 用户名/密码认证 (RFC 1929)
		auth := []byte{0x01, byte(len(user))}
		auth = append(auth, []byte(user)...)
		auth = append(auth, byte(len(pass)))
		auth = append(auth, []byte(pass)...)
		if _, err := conn.Write(auth); err != nil {
			return nil, err
		}
		ar := make([]byte, 2)
		if _, err := io.ReadFull(conn, ar); err != nil {
			return nil, err
		}
		if ar[1] != 0x00 {
			return nil, errors.New("SOCKS5 认证失败")
		}
	} else if greeting[1] != 0x00 {
		return nil, fmt.Errorf("SOCKS5 不支持的认证方式 0x%02x", greeting[1])
	}

	// 3) CONNECT 请求：把 target 拆成 host + port，构造请求体
	host, portStr, err := net.SplitHostPort(target)
	if err != nil {
		return nil, err
	}
	port := 0
	for _, r := range portStr {
		if r < '0' || r > '9' {
			return nil, errors.New("SOCKS5 目标端口无效")
		}
		port = port*10 + int(r-'0')
	}
	if port <= 0 || port > 65535 {
		return nil, fmt.Errorf("SOCKS5 目标端口越界")
	}
	req := []byte{0x05, 0x01, 0x00, 0x03, byte(len(host))}
	req = append(req, []byte(host)...)
	req = append(req, byte(port>>8), byte(port&0xff))
	if _, err := conn.Write(req); err != nil {
		return nil, err
	}
	// 4) 读取 reply：VER REP RSV ATYP ...，REP=0x00 表示成功
	rep := make([]byte, 4)
	if _, err := io.ReadFull(conn, rep); err != nil {
		return nil, err
	}
	if rep[1] != 0x00 {
		return nil, fmt.Errorf("SOCKS5 CONNECT 失败 REP=0x%02x", rep[1])
	}
	// 消费绑定地址（ATYP 决定后续长度），使连接状态干净
	var addrLen int
	switch rep[3] {
	case 0x01:
		addrLen = 4
	case 0x03:
		ln := make([]byte, 1)
		if _, err := io.ReadFull(conn, ln); err != nil {
			return nil, err
		}
		addrLen = int(ln[0])
	case 0x04:
		addrLen = 16
	default:
		return nil, fmt.Errorf("SOCKS5 未知地址类型 0x%02x", rep[3])
	}
	if rep[3] != 0x03 {
		addrLen += 2 // IPv4/IPv6 还有 2 字节端口
	}
	if _, err := io.CopyN(io.Discard, conn, int64(addrLen)); err != nil {
		return nil, err
	}
	success = true
	return conn, nil
}

func toAInt(s string) int {
	n := 0
	for _, r := range s {
		if r < '0' || r > '9' {
			continue
		}
		n = n*10 + int(r-'0')
	}
	return n
}
