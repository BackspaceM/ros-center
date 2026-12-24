package dpi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// 原生 /api/dpi/* 处理器：JSON 形状与 ros-dpi 的 FastAPI 接口保持一致（前端 dpi-insight.js 不用改）。
// 由 ros-center 的 API 路由在完成会话 / 权限校验后转进来。

var (
	domainRuleRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)
	portRuleRe   = regexp.MustCompile(`^(tcp|udp)/\d{1,5}(-\d{1,5})?$`)
	appIDRe      = regexp.MustCompile(`^[a-z0-9_]{1,48}$`)
	macKeyRe     = regexp.MustCompile(`^[0-9a-fA-F]{2}([:-][0-9a-fA-F]{2}){5}$`)
)

func looksLikeMAC(s string) bool {
	return macKeyRe.MatchString(strings.TrimSpace(s))
}

func writeJSON(w http.ResponseWriter, code int, v interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]interface{}{"error": msg})
}

func (s *Service) readJSON(w http.ResponseWriter, r *http.Request, v interface{}) bool {
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	if err := dec.Decode(v); err != nil {
		writeErr(w, 400, "请求格式不正确")
		return false
	}
	return true
}

func (s *Service) rangeParam(r *http.Request) string {
	rng := r.URL.Query().Get("range")
	if !s.TU.ValidRange(rng) {
		return "today"
	}
	return rng
}

func strOrNil(v string) interface{} {
	if v == "" {
		return nil
	}
	return v
}

// scene 返回当前成员场景（home / enterprise），成员与部门的增删改查全部按它隔离。
func (s *Service) scene() string {
	return normScene(s.GetInsightConfig().Scenario)
}

func arrOf(v []map[string]interface{}) []map[string]interface{} {
	if v == nil {
		return []map[string]interface{}{}
	}
	return v
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// ---------------------------------------------------------------- 路由

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p := strings.TrimPrefix(r.URL.Path, "/api/dpi")
	if p == "" {
		p = "/"
	}
	// 写操作通常改变统计结果（规则/识别库/人员/绑定/重算/设置），
	// 立即清空响应快照，保证保存后 UI 立刻看到新数据，不受 3s TTL 延迟影响。
	// /admin/router/setup 只是幂等探测/校正采集地址，不改统计表；
	// 每次进洞察页都会调它，不能让它打散首屏统计的 30s 快照。
	if r.Method != http.MethodGet && r.Method != http.MethodHead && p != "/admin/router/setup" {
		InvalidateRespCache()
	}
	switch {
	case p == "/admin/meta" && r.Method == http.MethodGet:
		s.apiMeta(w)
	case p == "/admin/settings" && r.Method == http.MethodGet:
		writeJSON(w, 200, s.SettingsView())
	case p == "/admin/settings" && r.Method == http.MethodPut:
		s.apiSettingsPut(w, r)
	case p == "/admin/integrations/test" && r.Method == http.MethodPost:
		s.Proxy.Poll()
		writeJSON(w, 200, map[string]interface{}{"singbox": s.Proxy.Status()})
	case p == "/admin/router/setup" && r.Method == http.MethodPost:
		s.apiRouterSetup(w, r)
	case p == "/admin/rules" && r.Method == http.MethodGet:
		s.cached(w, r, p, func(ww http.ResponseWriter, rr *http.Request) { s.apiRulesList(ww) })
	case p == "/admin/rules/all" && r.Method == http.MethodGet:
		s.apiRulesAll(w, r)
	case p == "/admin/rules" && r.Method == http.MethodPost:
		s.apiRuleAdd(w, r)
	case p == "/admin/rules/classify" && r.Method == http.MethodPost:
		s.apiRulesClassify(w, r)
	case p == "/admin/rules/reclassify" && r.Method == http.MethodPost:
		res, err := s.Reclassify(nil, 0, 0)
		if err != nil {
			writeErr(w, 500, "重算失败："+err.Error())
			return
		}
		writeJSON(w, 200, res)
	case p == "/admin/rules/ignore" && r.Method == http.MethodPost:
		s.apiRulesIgnore(w, r)
	case p == "/admin/rules/test" && r.Method == http.MethodGet:
		s.apiRulesTest(w, r)
	case p == "/admin/rules/unknown-domains" && r.Method == http.MethodGet:
		s.cached(w, r, p, s.apiRulesUnknown)
	case p == "/admin/rules/stats" && r.Method == http.MethodGet:
		s.cached(w, r, p, func(ww http.ResponseWriter, rr *http.Request) { s.apiRulesStats(ww) })
	case p == "/admin/app/rename" && r.Method == http.MethodPut:
		s.apiAppRename(w, r)
	case p == "/admin/library" && r.Method == http.MethodGet:
		s.apiLibList(w, r)
	case p == "/admin/icons" && r.Method == http.MethodGet:
		s.apiIconsList(w)
	case p == "/admin/icons" && r.Method == http.MethodPost:
		s.apiIconUpload(w, r)
	case p == "/admin/icons/delete" && r.Method == http.MethodPost:
		s.apiIconDelete(w, r)
	case strings.HasPrefix(p, "/icon/") && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		s.serveAppIcon(w, r)
	case p == "/admin/library" && r.Method == http.MethodPost:
		s.apiLibAdd(w, r)
	case p == "/admin/library/upload" && r.Method == http.MethodPost:
		s.apiLibUpload(w, r)
	case p == "/admin/library/priority" && r.Method == http.MethodPut:
		s.apiLibPriority(w, r)
	case p == "/admin/library/auto" && r.Method == http.MethodPut:
		s.apiLibAuto(w, r)
	case p == "/admin/library/check" && r.Method == http.MethodPost:
		writeJSON(w, 200, map[string]interface{}{"ok": true, "result": s.libAutoCheck(true)})
	case p == "/admin/asn/download" && r.Method == http.MethodPost:
		s.apiAsnDownload(w, r)
	case p == "/admin/asn/progress" && r.Method == http.MethodGet:
		writeJSON(w, 200, s.Asn.Progress())
	case p == "/admin/asn/source" && r.Method == http.MethodPut:
		s.apiAsnSource(w, r)
	case strings.HasPrefix(p, "/admin/library/") && strings.HasSuffix(p, "/refresh") && r.Method == http.MethodPost:
		s.apiLibRefresh(w, r, p)
	case strings.HasPrefix(p, "/admin/library/") && r.Method == http.MethodPut:
		s.apiLibUpdate(w, r, p)
	case strings.HasPrefix(p, "/admin/library/") && r.Method == http.MethodDelete:
		s.apiLibDelete(w, r, p)
	case strings.HasPrefix(p, "/admin/rules/") && r.Method == http.MethodPut:
		s.apiRuleEdit(w, r, strings.TrimPrefix(p, "/admin/rules/"))
	case strings.HasPrefix(p, "/admin/rules/") && r.Method == http.MethodDelete:
		s.apiRuleDelete(w, r, strings.TrimPrefix(p, "/admin/rules/"))
	case p == "/stats/apps" && r.Method == http.MethodGet:
		s.cached(w, r, p, s.apiApps)
	case strings.HasPrefix(p, "/stats/apps/") && strings.HasSuffix(p, "/detail") && r.Method == http.MethodGet:
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/stats/apps/"), "/detail")
		if v, err := url.PathUnescape(id); err == nil {
			id = v
		}
		appID := id
		s.cached(w, r, p, func(ww http.ResponseWriter, rr *http.Request) { s.apiAppDetail(ww, rr, appID) })
	case p == "/stats/hosts" && r.Method == http.MethodGet:
		s.cached(w, r, p, func(ww http.ResponseWriter, rr *http.Request) { s.apiHosts(ww) })
	case p == "/stats/destinations" && r.Method == http.MethodGet:
		s.cached(w, r, p, s.apiDestinations)
	case p == "/stats/destinations/hosts" && r.Method == http.MethodGet:
		s.cached(w, r, p, s.apiDestinationHosts)
	case p == "/stats/proxy/routes" && r.Method == http.MethodGet:
		s.apiProxyRoutes(w)
	case p == "/people" && r.Method == http.MethodGet:
		s.cached(w, r, p, s.apiPeopleList)
	case p == "/people" && r.Method == http.MethodPost:
		s.apiPersonAdd(w, r)
	case strings.HasPrefix(p, "/people/") && strings.HasSuffix(p, "/detail") && r.Method == http.MethodGet:
		idStr := strings.TrimSuffix(strings.TrimPrefix(p, "/people/"), "/detail")
		s.apiPersonDetail(w, r, idStr)
	case strings.HasPrefix(p, "/people/") && r.Method == http.MethodPut:
		s.apiPersonEdit(w, r, strings.TrimPrefix(p, "/people/"))
	case p == "/devices/bind" && r.Method == http.MethodPut:
		s.apiDeviceBind(w, r)
	case p == "/departments" && r.Method == http.MethodPost:
		s.apiDeptAdd(w, r)
	case strings.HasPrefix(p, "/departments/") && r.Method == http.MethodPut:
		s.apiDeptEdit(w, r, strings.TrimPrefix(p, "/departments/"))
	case strings.HasPrefix(p, "/departments/") && r.Method == http.MethodDelete:
		s.apiDeptDelete(w, r, strings.TrimPrefix(p, "/departments/"))
	default:
		writeErr(w, 404, "接口不存在")
	}
}

// ---------------------------------------------------------------- 元数据 / 设置

func (s *Service) apiMeta(w http.ResponseWriter) {
	cl := s.Classifier()
	groups := make([]map[string]interface{}, 0, len(cl.Groups()))
	for k, v := range cl.Groups() {
		groups = append(groups, map[string]interface{}{"id": k, "name": v.Name, "name_en": v.NameEN})
	}
	sort.Slice(groups, func(i, j int) bool { return groups[i]["id"].(string) < groups[j]["id"].(string) })
	cats := make([]map[string]interface{}, 0, len(cl.Categories()))
	for k, v := range cl.Categories() {
		cats = append(cats, map[string]interface{}{"id": k, "group": v.Group, "name": v.Name, "name_en": v.NameEN})
	}
	sort.Slice(cats, func(i, j int) bool { return cats[i]["id"].(string) < cats[j]["id"].(string) })
	apps := cl.Apps()
	list := make([]map[string]interface{}, 0, len(apps))
	for _, a := range apps {
		kind, src := cl.AppSource(a.ID)
		list = append(list, map[string]interface{}{"id": a.ID, "name": a.Name, "name_en": a.NameEN,
			"category": a.Category, "custom": a.Custom, "source_kind": kind, "source": src})
	}
	writeJSON(w, 200, map[string]interface{}{"groups": groups, "categories": cats, "apps": list})
}

func (s *Service) apiSettingsPut(w http.ResponseWriter, r *http.Request) {
	var body map[string]interface{}
	if !s.readJSON(w, r, &body) {
		return
	}
	view, err := s.SaveSettings(body)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, view)
}

// ResolveSetupDst 解析自动接入的采集端地址：拒绝回环 / 组播 / 链路本地地址，
// 桌面版通过 127.0.0.1 打开时改用注入的本机局域网 IPv4，避免把 RouterOS
// 的 IPFIX/TZSP 目标误配成路由器自身的 127.0.0.1。
func ResolveSetupDst(host string, lanIP func() string) (string, bool) {
	valid := func(a netip.Addr) bool {
		return a.IsValid() && a.Is4() && !a.IsLoopback() && !a.IsUnspecified() &&
			!a.IsMulticast() && !a.IsLinkLocalUnicast()
	}
	dst := strings.TrimSpace(host)
	if a, err := netip.ParseAddr(dst); err == nil && a.Is4() && (a.IsLoopback() || a.IsUnspecified()) {
		if lanIP != nil {
			if lan := strings.TrimSpace(lanIP()); lan != "" {
				if la, e := netip.ParseAddr(lan); e == nil && valid(la) {
					dst = lan
				}
			}
		}
	}
	a, err := netip.ParseAddr(dst)
	if err != nil || !valid(a) {
		return "", false
	}
	return dst, true
}

// apiRouterSetup 让 ros-center 直接把 RouterOS 的流量采集配置创建好：
// 目标地址来自浏览器访问地址（即采集端本机 LAN IPv4），保存后调用注入的
// EnsureRouter 幂等应用配置；后台同步任务也会按保存的地址定期校正。
func (s *Service) apiRouterSetup(w http.ResponseWriter, r *http.Request) {
	if !s.RouterAutoSetupEnabled() {
		writeJSON(w, 200, map[string]interface{}{"ok": true, "disabled": true, "actions": []string{}})
		return
	}
	var body struct {
		Host string `json:"host"`
	}
	if !s.readJSON(w, r, &body) {
		return
	}
	dst, ok := ResolveSetupDst(body.Host, s.LANIP)
	if !ok {
		writeJSON(w, 200, map[string]interface{}{"ok": false, "error": "采集端地址不是局域网 IPv4，跳过自动接入"})
		return
	}
	// 同一采集地址已应用过就跳过：前端每次进洞察页都会调本接口，
	// 重复写 SQLite 与调 RouterOS API 既占写锁又拖慢首屏统计查询。
	s.routerSetupMu.Lock()
	done := s.routerSetupDoneDst == dst
	s.routerSetupMu.Unlock()
	if done {
		writeJSON(w, 200, map[string]interface{}{"ok": true, "dst": dst, "actions": []string{}})
		return
	}
	if err := s.DB.PutSetting("router_setup_dst", dst); err != nil {
		writeErr(w, 500, "保存设置失败")
		return
	}
	if s.EnsureRouter == nil {
		writeJSON(w, 200, map[string]interface{}{"ok": false, "error": "no router connection"})
		return
	}
	actions, err := s.EnsureRouter(dst)
	if err != nil {
		writeJSON(w, 200, map[string]interface{}{"ok": false, "dst": dst, "error": err.Error()})
		return
	}
	s.routerSetupMu.Lock()
	s.routerSetupDoneDst = dst
	s.routerSetupMu.Unlock()
	writeJSON(w, 200, map[string]interface{}{"ok": true, "dst": dst, "actions": actions})
}

// ---------------------------------------------------------------- 识别规则

func (s *Service) ruleDict(r CustomRule) map[string]interface{} {
	share := r.Share != nil && *r.Share != 0
	return map[string]interface{}{"id": r.ID, "kind": r.Kind, "pattern": r.Pattern, "app_id": r.AppID,
		"app_name": strOrNil(r.AppName), "category": strOrNil(r.Category), "created": r.Created, "share": share}
}

type ruleBody struct {
	AppID    string   `json:"app_id"`
	AppName  string   `json:"app_name"`
	Category string   `json:"category"`
	Share    bool     `json:"share"`
	Kind     string   `json:"kind"`
	Pattern  string   `json:"pattern"`
	Patterns []string `json:"patterns"`
}

// checkRuleApp 校验目标应用并返回 share 列的值（新应用 / 自定义应用只允许 0）
func (s *Service) checkRuleApp(req *ruleBody) (int, string) {
	cl := s.Classifier()
	var info *App
	if cl.HasApp(req.AppID) {
		info = cl.AppInfo(req.AppID)
	}
	if info == nil || info.Custom {
		if !appIDRe.MatchString(req.AppID) {
			return 0, "新应用 ID 只能包含小写字母、数字和下划线"
		}
		if info == nil && req.AppName == "" {
			return 0, "新应用需要填写名称"
		}
		if info == nil && !cl.HasCategory(req.Category) {
			return 0, "请选择分类"
		}
		if info != nil {
			req.AppName, req.Category = info.Name, info.Category
		}
		return 0, ""
	}
	if req.Share && info.Category != "selfhost" {
		return 1, ""
	}
	return 0, ""
}

func normPattern(kind, pattern string) (string, error) {
	p := strings.ToLower(strings.TrimSpace(pattern))
	switch kind {
	case "domain":
		p = strings.Trim(p, ".")
		if !domainRuleRe.MatchString(p) {
			head := pattern
			if len(head) > 64 {
				head = head[:64]
			}
			return "", fmt.Errorf("域名格式不正确：%s", head)
		}
	case "cidr":
		pref, err := netip.ParsePrefix(p)
		if err != nil {
			return "", fmt.Errorf("IP 段格式不正确，例如 1.2.3.0/24")
		}
		p = pref.Masked().String()
	case "port":
		if !portRuleRe.MatchString(p) {
			return "", fmt.Errorf("端口格式不正确，例如 tcp/8080 或 udp/3000-3010")
		}
	default:
		return "", fmt.Errorf("规则类型不正确")
	}
	return p, nil
}

func (s *Service) findRule(id int64) (CustomRule, bool) {
	rules, err := s.DB.ListRules()
	if err != nil {
		return CustomRule{}, false
	}
	for _, r := range rules {
		if r.ID == id {
			return r, true
		}
	}
	return CustomRule{}, false
}

// queueReclass 规则写完后在后台重算它涉及的历史（端口规则历史行没有端口，跳过）
func (s *Service) queueReclass(kind, pattern string, fromApp *string) string {
	if kind == "port" {
		return "none"
	}
	go s.ReclassifyRule(kind, pattern, fromApp)
	return "queued"
}

func (s *Service) queueReclassItems(items []ruleItem) string {
	var real []ruleItem
	for _, it := range items {
		if it.kind != "port" {
			real = append(real, it)
		}
	}
	if len(real) == 0 {
		return "none"
	}
	go s.ReclassifyRules(real)
	return "queued"
}

func (s *Service) apiRulesList(w http.ResponseWriter) {
	rules, err := s.DB.ListRules()
	if err != nil {
		writeErr(w, 500, "读取规则失败："+err.Error())
		return
	}
	out := make([]map[string]interface{}, 0, len(rules))
	for _, r := range rules {
		out = append(out, s.ruleDict(r))
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["id"].(int64) > out[j]["id"].(int64) })
	writeJSON(w, 200, out)
}

func (s *Service) apiRuleAdd(w http.ResponseWriter, r *http.Request) {
	var req ruleBody
	if !s.readJSON(w, r, &req) {
		return
	}
	if req.Kind != "domain" && req.Kind != "cidr" && req.Kind != "port" {
		writeErr(w, 400, "规则类型不正确")
		return
	}
	pattern, err := normPattern(req.Kind, req.Pattern)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	share, msg := s.checkRuleApp(&req)
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	rule := CustomRule{Kind: req.Kind, Pattern: pattern, AppID: req.AppID, AppName: req.AppName,
		Category: req.Category, Created: time.Now().Unix(), Share: &share}
	id, err := s.DB.AddRule(rule)
	if err != nil {
		writeErr(w, 500, "保存规则失败："+err.Error())
		return
	}
	rule.ID = id
	if err := s.ReloadClassifier(); err != nil {
		writeErr(w, 500, "加载识别库失败："+err.Error())
		return
	}
	dict := s.ruleDict(rule)
	dict["reclass"] = s.queueReclass(rule.Kind, rule.Pattern, nil)
	writeJSON(w, 200, dict)
}

func (s *Service) apiRuleEdit(w http.ResponseWriter, r *http.Request, idStr string) {
	id, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "规则不存在")
		return
	}
	old, ok := s.findRule(id)
	if !ok {
		writeErr(w, 404, "规则不存在")
		return
	}
	var req ruleBody
	if !s.readJSON(w, r, &req) {
		return
	}
	share, msg := s.checkRuleApp(&req)
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	if err := s.DB.UpdateRule(id, req.AppID, req.AppName, req.Category, &share); err != nil {
		writeErr(w, 500, "保存规则失败："+err.Error())
		return
	}
	if err := s.ReloadClassifier(); err != nil {
		writeErr(w, 500, "加载识别库失败："+err.Error())
		return
	}
	changed := old.AppID != req.AppID
	fromApp := old.AppID
	pattern, kind := old.Pattern, old.Kind
	old.AppID, old.AppName, old.Category, old.Share = req.AppID, req.AppName, req.Category, &share
	dict := s.ruleDict(old)
	if changed {
		dict["reclass"] = s.queueReclass(kind, pattern, &fromApp)
	} else {
		dict["reclass"] = "none"
	}
	writeJSON(w, 200, dict)
}

func (s *Service) apiRuleDelete(w http.ResponseWriter, r *http.Request, idStr string) {
	id, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "规则不存在")
		return
	}
	rule, err := s.DB.DeleteRule(id)
	if err != nil {
		writeErr(w, 404, "规则不存在")
		return
	}
	if err := s.ReloadClassifier(); err != nil {
		writeErr(w, 500, "加载识别库失败："+err.Error())
		return
	}
	oldApp := rule.AppID
	writeJSON(w, 200, map[string]interface{}{"ok": true, "reclass": s.queueReclass(rule.Kind, rule.Pattern, &oldApp)})
}

func (s *Service) apiRulesClassify(w http.ResponseWriter, r *http.Request) {
	var req ruleBody
	if !s.readJSON(w, r, &req) {
		return
	}
	if len(req.Patterns) == 0 || len(req.Patterns) > 50 {
		writeErr(w, 400, "请选择要归类的域名")
		return
	}
	share, msg := s.checkRuleApp(&req)
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	var pats []string
	seen := map[string]bool{}
	for _, p := range req.Patterns {
		norm, err := normPattern("domain", p)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if !seen[norm] {
			seen[norm] = true
			pats = append(pats, norm)
		}
	}
	rules, err := s.DB.ListRules()
	if err != nil {
		writeErr(w, 500, "读取规则失败："+err.Error())
		return
	}
	byPattern := map[string]CustomRule{}
	for _, rl := range rules {
		if rl.Kind == "domain" {
			byPattern[rl.Pattern] = rl
		}
	}
	now := time.Now().Unix()
	var changed []ruleItem
	for _, p := range pats {
		if old, ok := byPattern[p]; ok {
			if old.AppID != req.AppID {
				from := old.AppID
				changed = append(changed, ruleItem{kind: "domain", pattern: p, fromApp: &from})
			}
			if err := s.DB.UpdateRule(old.ID, req.AppID, req.AppName, req.Category, &share); err != nil {
				writeErr(w, 500, "保存规则失败："+err.Error())
				return
			}
		} else {
			if _, err := s.DB.AddRule(CustomRule{Kind: "domain", Pattern: p, AppID: req.AppID,
				AppName: req.AppName, Category: req.Category, Created: now, Share: &share}); err != nil {
				writeErr(w, 500, "保存规则失败："+err.Error())
				return
			}
			changed = append(changed, ruleItem{kind: "domain", pattern: p})
		}
	}
	if err := s.ReloadClassifier(); err != nil {
		writeErr(w, 500, "加载识别库失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"patterns": pats, "app": s.Eng.AppMeta(req.AppID),
		"reclass": s.queueReclassItems(changed)})
}

func (s *Service) apiRulesIgnore(w http.ResponseWriter, r *http.Request) {
	var req ruleBody
	if !s.readJSON(w, r, &req) {
		return
	}
	if len(req.Patterns) == 0 || len(req.Patterns) > 50 {
		writeErr(w, 400, "请选择要忽略的域名")
		return
	}
	var pats []string
	seen := map[string]bool{}
	for _, p := range req.Patterns {
		norm, err := normPattern("domain", p)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if !seen[norm] {
			seen[norm] = true
			pats = append(pats, norm)
		}
	}
	if err := s.DB.Ignore(pats); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"ok": true})
}

func (s *Service) apiRulesTest(w http.ResponseWriter, r *http.Request) {
	domain := r.URL.Query().Get("domain")
	app := s.Classifier().MatchDomain(strings.Trim(domain, ". "))
	var appOut interface{}
	if app != "" {
		appOut = s.Eng.AppMeta(app)
	}
	writeJSON(w, 200, map[string]interface{}{"domain": domain, "app": appOut})
}

func (s *Service) apiRulesUnknown(w http.ResponseWriter, r *http.Request) {
	rng := r.URL.Query().Get("range")
	switch rng {
	case "today", "week", "month", "last7", "last30":
	default:
		rng = "week"
	}
	start, end := s.Bounds(rng)
	ignored := s.DB.Ignored()
	cl := s.Classifier()
	/* 已经由用户归类过的域名（自定义域名规则）不再算“未识别”。
	   以前只看当前识别结果是否笼统，若用户把域名归到「网页 / 网络」这类
	   笼统分类、或历史流量还没重算完，域名仍会留在这张卡片里。 */
	custom, _ := s.DB.ListRules()
	classified := make([]string, 0, len(custom))
	for _, rl := range custom {
		if rl.Kind == "domain" && rl.Pattern != "" {
			classified = append(classified, strings.ToLower(strings.Trim(rl.Pattern, ".")))
		}
	}
	skip := func(d string) bool {
		for _, it := range ignored {
			if ignoreMatches(it.Pattern, d) {
				return true
			}
		}
		for _, p := range classified {
			if d == p || strings.HasSuffix(d, "."+p) {
				return true
			}
		}
		return !cl.Vague(cl.MatchDomain(d))
	}
	rows := s.Eng.UnknownDomains(start, end, 100, skip)
	if rows == nil {
		rows = []map[string]interface{}{}
	}
	writeJSON(w, 200, rows)
}

// ---------------------------------------------------------------- 应用 / 终端

func (s *Service) apiApps(w http.ResponseWriter, r *http.Request) {
	rng := s.rangeParam(r)
	start, end := s.Bounds(rng)
	apps := arrOf(s.Eng.TopApps(start, end, nil, 0))
	total := s.Eng.Total(start, end, nil, "").Map()
	/* mihomo 代理流量被 Clash API 接管后不再走 IPFIX，为避免重复计数，原先不进入应用排行。
	   这里把它作为 “mihomo” 一项补进今天的应用排行；其他区间没有代理历史明细，保持原样。 */
	if rng == "today" {
		if row, up, down, conns, hosts := s.mihomoAppRow(); row != nil {
			merged := false
			for _, a := range apps {
				if a["id"] != "mihomo" {
					continue
				}
				addInt(a, "up", up)
				addInt(a, "down", down)
				addInt(a, "total", up+down)
				addInt(a, "flows", conns)
				a["hosts"] = hosts
				merged = true
				break
			}
			if !merged {
				apps = append(apps, row)
			}
			addInt(total, "up", up)
			addInt(total, "down", down)
			addInt(total, "total", up+down)
			addInt(total, "flows", conns)
			sort.Slice(apps, func(i, j int) bool { return numI64(apps[i]["total"]) > numI64(apps[j]["total"]) })
		}
	}
	cats := arrOf(TopCategories(apps))
	writeJSON(w, 200, map[string]interface{}{"apps": apps, "categories": cats,
		"groups": arrOf(s.Eng.TopGroups(cats)), "range_total": total})
}

func addInt(m map[string]interface{}, key string, delta int64) {
	v, _ := m[key].(int64)
	m[key] = v + delta
}

func numI64(v interface{}) int64 {
	n, _ := v.(int64)
	return n
}

// mihomoAppRow 把当前代理采集结果包装成应用排行的一行。
func (s *Service) mihomoAppRow() (map[string]interface{}, int64, int64, int64, int64) {
	up, down, conns, hosts := s.Eng.ProxySummary()
	if up+down <= 0 {
		return nil, 0, 0, 0, 0
	}
	row := s.Eng.AppMeta("mihomo")
	row["up"], row["down"], row["total"] = up, down, up+down
	row["flows"], row["hosts"] = conns, hosts
	row["rate_up"], row["rate_down"] = 0.0, 0.0
	return row, up, down, conns, hosts
}

func (s *Service) apiAppDetail(w http.ResponseWriter, r *http.Request, id string) {
	rng := s.rangeParam(r)
	start, end := s.Bounds(rng)
	if id == "mihomo" {
		out := s.Eng.AppMeta("mihomo")
		var up, down, conns int64
		if rng == "today" {
			up, down, conns, _ = s.Eng.ProxySummary()
		}
		zero := map[string]interface{}{"up": int64(0), "down": int64(0), "total": int64(0)}
		out["totals"] = map[string]interface{}{
			"today": map[string]interface{}{"up": up, "down": down, "total": up + down},
			"week":  zero, "month": zero,
		}
		out["range_total"] = map[string]interface{}{"up": up, "down": down, "total": up + down, "flows": conns}
		out["hosts"] = arrOf(s.Eng.ProxyHostList())
		out["trend"] = []interface{}{}
		writeJSON(w, 200, out)
		return
	}
	out := s.Eng.AppMeta(id)
	out["totals"] = s.Eng.Totals3(nil, id)
	out["range_total"] = s.Eng.Total(start, end, nil, id).Map()
	hosts := s.Eng.TopHosts(start, end, id, 0)
	out["hosts"] = arrOf(hosts)
	out["trend"] = arrOf(s.Eng.Trend(TrendGran(s.rangeParam(r)), start, end, nil, id))
	writeJSON(w, 200, out)
}

func (s *Service) apiHosts(w http.ResponseWriter) {
	rows := s.Eng.AllHosts()
	if rows == nil {
		rows = []map[string]interface{}{}
	}
	todayStart, todayEnd := s.Bounds("today")
	top := s.Eng.TopAppPerHost(todayStart, todayEnd)
	for _, row := range rows {
		if key, ok := row["key"].(string); ok {
			if ta, ok := top[key]; ok {
				row["top_app"] = ta
			}
		}
	}
	writeJSON(w, 200, rows)
}

// ---------------------------------------------------------------- 访问目标

// destRemoteIPs 从访问日志按流量取每个域名目标对应的 Top 公网远端 IP。
// 访问日志里 dest 存域名、remote 存真实 IP；用它给访问目标补上 IP 与国家（DNS 缓存失效时的兜底）。
func (s *Service) destRemoteIPs(ctx context.Context, start, end int64, dests []string) map[string]string {
	out := map[string]string{}
	if len(dests) == 0 {
		return out
	}
	db := s.DB.DB()
	for i := 0; i < len(dests); i += 400 {
		chunk := dests[i:]
		if len(chunk) > 400 {
			chunk = chunk[:400]
		}
		ph := strings.TrimSuffix(strings.Repeat("?,", len(chunk)), ",")
		args := []interface{}{start, end}
		for _, d := range chunk {
			args = append(args, d)
		}
		rows, err := db.QueryContext(ctx, `SELECT dest, remote, SUM(up+down) AS b FROM access_log
			WHERE ts_start>=? AND ts_start<? AND dest IN (`+ph+`) AND remote IS NOT NULL AND remote<>''
			GROUP BY dest, remote ORDER BY b DESC`, args...)
		if err != nil {
			continue
		}
		for rows.Next() {
			var dest, remote string
			var b int64
			if rows.Scan(&dest, &remote, &b) != nil {
				continue
			}
			if _, ok := out[dest]; ok {
				continue // 已按流量取到第一条（最大）
			}
			if isGlobalIP(remote) {
				out[dest] = remote
			}
		}
		rows.Close()
	}
	return out
}

func (s *Service) asnInfo(ip string) interface{} {
	if ip == "" {
		return nil
	}
	asn, cc, name, ok := s.Asn.Lookup(ip)
	if !ok {
		return nil
	}
	return map[string]interface{}{"asn": asn, "country": cc, "name": name}
}

func (s *Service) apiDestinations(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	start, end := s.Bounds(s.rangeParam(r))
	kind := q.Get("kind")
	if kind != "ip" && kind != "domain" {
		kind = "all"
	}
	merge := q.Get("merge") == "1" || q.Get("merge") == "true"
	rows := s.Eng.Destinations(r.Context(), start, end, q.Get("q"), merge, kind, 300)
	if rows == nil {
		rows = []map[string]interface{}{}
	}

	var want []string
	wantSet := map[string]bool{}
	for _, row := range rows {
		if ip, _ := row["ip"].(bool); ip {
			continue
		}
		dest := row["dest"].(string)
		if !wantSet[dest] {
			wantSet[dest] = true
			want = append(want, dest)
		}
		if nl, ok := row["name_list"].([]string); ok {
			for _, n := range nl {
				if !wantSet[n] {
					wantSet[n] = true
					want = append(want, n)
				}
			}
		}
	}
	geo := map[string]string{}
	geoIP := map[string]string{}
	if len(want) > 0 {
		db := s.DB.DB()
		for i := 0; i < len(want); i += 500 {
			chunk := want[i:]
			if len(chunk) > 500 {
				chunk = chunk[:500]
			}
			ph := strings.TrimSuffix(strings.Repeat("?,", len(chunk)), ",")
			args := make([]interface{}, len(chunk))
			for j, d := range chunk {
				args[j] = d
			}
			rs, err := db.QueryContext(r.Context(), `SELECT domain, COALESCE(cc,''), COALESCE(ip,'') FROM domain_geo WHERE domain IN (`+ph+`)`, args...)
			if err != nil {
				break
			}
			for rs.Next() {
				var d, cc, ip string
				if rs.Scan(&d, &cc, &ip) == nil {
					if cc != "" {
						geo[d] = cc
					}
					/* mihomo 代理流量的域名→IP 由 /connections 上报后落在这里（TZSP 抓不到其 DNS）
					   作为访问目标补 IP 的又一个来源 */
					if ip != "" && isGlobalIP(ip) {
						geoIP[d] = ip
					}
				}
			}
			rs.Close()
		}
	}
	idx := s.Eng.DNS.NameIndex()
	// 域名 → 实际连接的远端 IP：优先 DNS 缓存；缓存已失效时从访问日志按流量取 Top IP。
	// 这样即使加密 DNS / DNS 缓存过期，访问目标也能显示 IP 并据此查到国家。
	remoteIP := s.destRemoteIPs(r.Context(), start, end, want)
	countries := map[string]int64{}
	for _, row := range rows {
		dest := row["dest"].(string)
		isIP, _ := row["ip"].(bool)
		var cc string
		if isIP {
			row["asn"] = s.asnInfo(dest)
			row["remote_ip"] = dest
			if m, ok := row["asn"].(map[string]interface{}); ok {
				cc, _ = m["country"].(string)
			}
		} else {
			row["asn"] = nil
			ip := idx[dest]
			if ip == "" {
				ip = geoIP[dest]
			}
			if ip == "" {
				ip = remoteIP[dest]
			}
			if ip == "" {
				if nl, ok := row["name_list"].([]string); ok {
					for _, n := range nl {
						if v := idx[n]; v != "" {
							ip = v
							break
						}
						if v := geoIP[n]; v != "" {
							ip = v
							break
						}
						if v := remoteIP[n]; v != "" {
							ip = v
							break
						}
					}
				}
			}
			row["remote_ip"] = strOrNil(ip)
			cc = geo[dest]
			if cc == "" {
				if nl, ok := row["name_list"].([]string); ok {
					for _, n := range nl {
						if c := geo[n]; c != "" {
							cc = c
							break
						}
					}
				}
			}
			if cc == "" && ip != "" {
				if _, c, _, ok := s.Asn.Lookup(ip); ok {
					cc = c
				}
			}
		}
		row["country"] = strOrNil(cc)
		/* 目标应用：host_domain_day.app 在落库时可能为空（历史数据、代理流量未带归类），
		   导致访问目标排行的「应用」列一直是 —。这里按当前识别库对目标域名（含归并的
		   子域名）实时兜底匹配，既让历史数据显示应用，也让识别库更新后立即生效。 */
		if row["app"] == nil && !isIP {
			appID := ""
			if nl, ok := row["name_list"].([]string); ok {
				for _, n := range nl {
					if a := s.Classifier().MatchDomain(n); a != "" {
						appID = a
						break
					}
				}
			}
			if appID == "" {
				appID = s.Classifier().MatchDomain(dest)
			}
			if appID != "" {
				row["app"] = s.Eng.AppMeta(appID)
			}
		}
		delete(row, "name_list")
		key := cc
		if key == "" {
			key = "-"
		}
		if b, ok := row["bytes"].(int64); ok {
			countries[key] += b
		}
	}
	type ccRow struct {
		cc    string
		bytes int64
	}
	var ccList []ccRow
	for cc, b := range countries {
		ccList = append(ccList, ccRow{cc, b})
	}
	sort.Slice(ccList, func(i, j int) bool { return ccList[i].bytes > ccList[j].bytes })
	countriesOut := make([]map[string]interface{}, 0, len(ccList))
	for _, c := range ccList {
		countriesOut = append(countriesOut, map[string]interface{}{"cc": c.cc, "bytes": c.bytes})
	}
	writeJSON(w, 200, map[string]interface{}{"range_total": s.Eng.Total(start, end, nil, "").Map(),
		"rows": rows, "countries": countriesOut, "home": "CN"})
}

func (s *Service) apiDestinationHosts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	dest := q.Get("dest")
	if dest == "" {
		writeErr(w, 400, "缺少目标")
		return
	}
	start, end := s.Bounds(s.rangeParam(r))
	merge := q.Get("merge") == "1" || q.Get("merge") == "true"
	rows := s.Eng.DestinationHosts(dest, start, end, merge)
	if rows == nil {
		rows = []map[string]interface{}{}
	}
	writeJSON(w, 200, rows)
}

// ---------------------------------------------------------------- 代理分流

func (s *Service) apiProxyRoutes(w http.ResponseWriter) {
	st := s.Proxy.Status()
	rows := s.Eng.ProxyRouteList()
	if rows == nil {
		rows = []map[string]interface{}{}
	}
	var up, down int64
	for _, row := range rows {
		if apps, ok := row["apps"].([]map[string]interface{}); ok {
			out := make([]map[string]interface{}, 0, len(apps))
			for _, a := range apps {
				meta := s.Eng.AppMeta(a["id"].(string))
				meta["bytes"] = a["bytes"]
				out = append(out, meta)
			}
			row["apps"] = out
		}
		if v, ok := row["up"].(int64); ok {
			up += v
		}
		if v, ok := row["down"].(int64); ok {
			down += v
		}
	}
	// 注意：不能叫 "error"——前端 api() 见到顶层 error 字段会整体抛错
	writeJSON(w, 200, map[string]interface{}{"enabled": st["enabled"], "ok": st["ok"], "last_error": st["error"],
		"rows": rows, "up": up, "down": down})
}

// ---------------------------------------------------------------- 人员 / 部门

type personBody struct {
	Name   string   `json:"name"`
	DeptID int64    `json:"dept_id"`
	Note   string   `json:"note"`
	Hosts  []string `json:"hosts"`
}

type bindBody struct {
	Host     string `json:"host"`
	PersonID *int64 `json:"person_id"`
}

func (s *Service) checkPerson(scene string, req *personBody, pid int64) string {
	ok, err := s.DB.DeptExists(scene, req.DeptID)
	if err != nil || !ok {
		return "请选择分组 / 部门"
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return "请填写名称"
	}
	dup, err := s.DB.PersonNameDup(scene, req.DeptID, name, pid)
	if err != nil {
		return "读取人员失败"
	}
	if dup {
		return fmt.Sprintf("这个分组 / 部门里已经有“%s”了", name)
	}
	req.Name = name
	return ""
}

func (s *Service) personDict(scene string, p Person) map[string]interface{} {
	snap, _ := s.DB.LoadPeople(scene)
	var dept interface{}
	if name, ok := snap.Depts[p.DeptID]; ok {
		dept = name
	}
	return map[string]interface{}{"id": p.ID, "name": p.Name, "dept_id": p.DeptID, "dept": dept,
		"note": strOrNil(p.Note), "created": p.Created}
}

func (s *Service) apiPersonAdd(w http.ResponseWriter, r *http.Request) {
	sc := s.scene()
	var req personBody
	if !s.readJSON(w, r, &req) {
		return
	}
	if msg := s.checkPerson(sc, &req, 0); msg != "" {
		writeErr(w, 400, msg)
		return
	}
	id, err := s.DB.AddPerson(sc, req.Name, req.DeptID, req.Note)
	if err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	if req.Hosts != nil {
		_ = s.DB.SetPersonDevices(sc, id, req.Hosts)
	}
	p, _, _ := s.DB.GetPerson(sc, id)
	writeJSON(w, 200, s.personDict(sc, p))
}

func (s *Service) apiPersonEdit(w http.ResponseWriter, r *http.Request, idStr string) {
	sc := s.scene()
	pid, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "人员不存在")
		return
	}
	if _, ok, _ := s.DB.GetPerson(sc, pid); !ok {
		writeErr(w, 404, "人员不存在")
		return
	}
	var req personBody
	if !s.readJSON(w, r, &req) {
		return
	}
	if msg := s.checkPerson(sc, &req, pid); msg != "" {
		writeErr(w, 400, msg)
		return
	}
	if err := s.DB.UpdatePerson(sc, pid, req.Name, req.DeptID, req.Note); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	if req.Hosts != nil {
		_ = s.DB.SetPersonDevices(sc, pid, req.Hosts)
	}
	p, _, _ := s.DB.GetPerson(sc, pid)
	writeJSON(w, 200, s.personDict(sc, p))
}

func (s *Service) apiDeviceBind(w http.ResponseWriter, r *http.Request) {
	sc := s.scene()
	var req bindBody
	if !s.readJSON(w, r, &req) {
		return
	}
	host := strings.TrimSpace(req.Host)
	if host == "" {
		writeErr(w, 400, "缺少设备")
		return
	}
	if req.PersonID != nil {
		if _, ok, _ := s.DB.GetPerson(sc, *req.PersonID); !ok {
			writeErr(w, 404, "人员不存在")
			return
		}
	}
	if err := s.DB.BindDevice(sc, host, req.PersonID); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	var person interface{}
	if req.PersonID != nil {
		if p, ok, _ := s.DB.GetPerson(sc, *req.PersonID); ok {
			person = s.personDict(sc, p)
		}
	}
	writeJSON(w, 200, map[string]interface{}{"ok": true, "person": person})
}

type deptBody struct {
	Name string `json:"name"`
	Kind string `json:"kind"` // general / study；学习组成员按独立学习时段判定 study_leisure
}

func (s *Service) apiDeptAdd(w http.ResponseWriter, r *http.Request) {
	sc := s.scene()
	var req deptBody
	if !s.readJSON(w, r, &req) {
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		writeErr(w, 400, "请填写名称")
		return
	}
	snap, _ := s.DB.LoadPeople(sc)
	for _, v := range snap.Depts {
		if v == name {
			writeErr(w, 400, "名称已存在")
			return
		}
	}
	kind := req.Kind
	if sc != "home" {
		kind = "general" // 企业场景没有「学习」用途
	}
	id, err := s.DB.AddDept(sc, name, kind)
	if err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"id": id, "name": name, "kind": normDeptKind(kind)})
}

func (s *Service) apiDeptEdit(w http.ResponseWriter, r *http.Request, idStr string) {
	sc := s.scene()
	id, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "部门不存在")
		return
	}
	ok, _ := s.DB.DeptExists(sc, id)
	if !ok {
		writeErr(w, 404, "部门不存在")
		return
	}
	var req deptBody
	if !s.readJSON(w, r, &req) {
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		writeErr(w, 400, "请填写名称")
		return
	}
	snap, _ := s.DB.LoadPeople(sc)
	for did, v := range snap.Depts {
		if v == name && did != id {
			writeErr(w, 400, "名称已存在")
			return
		}
	}
	kind := strings.TrimSpace(req.Kind)
	if kind == "" {
		kind = snap.DeptKinds[id] // 兼容未传 kind 的旧客户端，保留原用途
	}
	if sc != "home" {
		kind = "general" // 企业场景没有「学习」用途
	}
	if err := s.DB.RenameDept(sc, id, name, kind); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"id": id, "name": name, "kind": normDeptKind(kind)})
}

func (s *Service) apiDeptDelete(w http.ResponseWriter, r *http.Request, idStr string) {
	sc := s.scene()
	id, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "部门不存在")
		return
	}
	snap, _ := s.DB.LoadPeople(sc)
	name, ok := snap.Depts[id]
	if !ok {
		writeErr(w, 404, "部门不存在")
		return
	}
	n, err := s.DB.CountPeopleInDept(sc, id)
	if err != nil {
		writeErr(w, 500, "删除失败："+err.Error())
		return
	}
	if n > 0 {
		who, where := "员工", "部门"
		if sc == "home" {
			who, where = "成员", "分组"
		}
		writeErr(w, 400, fmt.Sprintf("“%s”下还有 %d 个%s，先把他们移到别的%s或删除", name, n, who, where))
		return
	}
	if err := s.DB.DeleteDept(sc, id); err != nil {
		writeErr(w, 500, "删除失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"ok": true})
}

func (s *Service) apiPeopleList(w http.ResponseWriter, r *http.Request) {
	rng := s.rangeParam(r)
	start, end := s.Bounds(rng)
	sc := s.scene()
	snap, err := s.DB.LoadPeople(sc)
	if err != nil {
		writeErr(w, 500, "读取人员失败："+err.Error())
		return
	}
	cfg := s.GetInsightConfig()
	groups := map[string][]string{}
	for pid := range snap.People {
		groups[strconv.FormatInt(pid, 10)] = []string{}
	}
	for host, pid := range snap.Dev {
		k := strconv.FormatInt(pid, 10)
		groups[k] = append(groups[k], host)
	}
	var allHosts []string
	for _, hs := range groups {
		sort.Strings(hs)
		allHosts = append(allHosts, hs...)
	}
	sort.Strings(allHosts)
	meta := s.Eng.HostMeta(allHosts)

	byHost := map[string][2]int64{}
	{
		db := s.DB.DB()
		q := `SELECT host, COALESCE(SUM(up),0), COALESCE(SUM(down),0) FROM traffic_day WHERE ts>=? AND ts<? GROUP BY host`
		var rs interface {
			Next() bool
			Scan(...interface{}) error
			Close() error
		}
		if len(allHosts) > 0 {
			ph := strings.TrimSuffix(strings.Repeat("?,", len(allHosts)), ",")
			args := make([]interface{}, 0, len(allHosts)+2)
			args = append(args, start, end)
			for _, h := range allHosts {
				args = append(args, h)
			}
			rs, err = db.QueryContext(r.Context(), q[:len(q)-len("GROUP BY host")]+`AND host IN (`+ph+`) GROUP BY host`, args...)
		} else {
			rs, err = db.QueryContext(r.Context(), q, start, end)
		}
		if err == nil {
			for rs.Next() {
				var h string
				var up, down int64
				if rs.Scan(&h, &up, &down) == nil {
					byHost[h] = [2]int64{up, down}
				}
			}
			rs.Close()
		}
	}

	w0, w1 := s.Bounds("last7")
	var insRows []InsightRow
	if len(allHosts) > 0 {
		insRows = s.Eng.LoadInsightRowsMulti(r.Context(), allHosts, [][2]int64{{start, end}, {w0, w1}})
	}
	/* 行为标签按成员组用途区分：仅家庭场景、且用途设为「学习」的组才按独立学习时段
	   判定 study_leisure；企业场景没有学习时段，其余成员组沿用通用时段且不判定该标签。 */
	studyGroups, normalGroups := map[string][]string{}, map[string][]string{}
	for pid, p := range snap.People {
		k := strconv.FormatInt(pid, 10)
		if sc == "home" && snap.DeptKinds[p.DeptID] == "study" {
			studyGroups[k] = groups[k]
		} else {
			normalGroups[k] = groups[k]
		}
	}
	studyCfg, normalCfg := studyConfig(cfg), normalConfig(cfg)
	use, week := map[string]map[string]interface{}{}, map[string]map[string]interface{}{}
	merge := func(dst map[string]map[string]interface{}, src map[string]map[string]interface{}) {
		for k, v := range src {
			dst[k] = v
		}
	}
	if len(normalGroups) > 0 {
		merge(use, s.Eng.AnalyzeMany(normalGroups, start, end, &normalCfg, insRows))
		merge(week, s.Eng.AnalyzeMany(normalGroups, w0, w1, &normalCfg, insRows))
	}
	if len(studyGroups) > 0 {
		merge(use, s.Eng.AnalyzeMany(studyGroups, start, end, &studyCfg, insRows))
		merge(week, s.Eng.AnalyzeMany(studyGroups, w0, w1, &studyCfg, insRows))
	}

	rows := make([]map[string]interface{}, 0, len(snap.People))
	for pid, p := range snap.People {
		k := strconv.FormatInt(pid, 10)
		hs := groups[k]
		var up, down int64
		online := false
		devs := make([]map[string]interface{}, 0, len(hs))
		for _, h := range hs {
			v := byHost[h]
			up += v[0]
			down += v[1]
			if m, ok := meta[h]; ok {
				devs = append(devs, m)
				if b, _ := m["online"].(bool); b {
					online = true
				}
			}
		}
		u := use[k]
		wk := week[k]
		// 高风险行为标签直推通知渠道（家庭/员工按场景归一）。只推 high 级，避免 mid 级刷屏。
		if s.OnMemberTag != nil {
			if tags, ok := wk["tags"].([]map[string]interface{}); ok {
				for _, t := range tags {
					if t["level"] != "high" {
						continue
					}
					sub, _ := t["id"].(string)
					if sub == "" {
						continue
					}
					var val int64
					switch v := t["value"].(type) {
					case int64:
						val = v
					case int:
						val = int64(v)
					case float64:
						val = int64(v)
					}
					unit, _ := t["unit"].(string)
					s.OnMemberTag(cfg.Scenario, p.Name, sub, "high", val, unit)
				}
			}
		}
		appsOut := make([]map[string]interface{}, 0, 3)
		if apps, ok := u["apps"].([]map[string]interface{}); ok {
			for i, a := range apps {
				if i >= 3 {
					break
				}
				appsOut = append(appsOut, map[string]interface{}{"id": a["id"], "name": a["name"],
					"name_en": a["name_en"], "category": a["category"], "seconds": a["seconds"]})
			}
		}
		var dept interface{}
		if name, ok := snap.Depts[p.DeptID]; ok {
			dept = name
		}
		rows = append(rows, map[string]interface{}{
			"id": p.ID, "name": p.Name, "dept_id": p.DeptID, "dept": dept,
			"note": strOrNil(p.Note), "created": p.Created,
			"devices": devs, "online": online, "up": up, "down": down, "total": up + down,
			"online_seconds": u["online"], "work_online": u["work_online"], "leisure_work": u["leisure_work"],
			"efficiency": u["efficiency"], "apps": appsOut, "tags": wk["tags"],
		})
	}
	sort.Slice(rows, func(i, j int) bool {
		oi, _ := rows[i]["online"].(bool)
		oj, _ := rows[j]["online"].(bool)
		if oi != oj {
			return oi
		}
		ti, _ := rows[i]["total"].(int64)
		tj, _ := rows[j]["total"].(int64)
		if ti != tj {
			return ti > tj
		}
		return rows[i]["name"].(string) < rows[j]["name"].(string)
	})

	depts := make([]map[string]interface{}, 0, len(snap.Depts))
	for id, name := range snap.Depts {
		depts = append(depts, map[string]interface{}{"id": id, "name": name, "kind": snap.DeptKinds[id]})
	}
	sort.Slice(depts, func(i, j int) bool { return depts[i]["name"].(string) < depts[j]["name"].(string) })

	unassigned := make([]map[string]interface{}, 0)
	seenHost := map[string]bool{} // 已加入列表或已绑定的设备 key
	seenMAC := map[string]bool{}  // 设备 MAC 指纹（小写）
	seenIP := map[string]bool{}   // 设备 IP 指纹
	norm := func(v string) string {
		v = strings.TrimSpace(strings.ToLower(v))
		return strings.TrimPrefix(strings.TrimPrefix(v, "mac:"), "ip:")
	}
	/* 先按家庭成员编辑里已绑定的设备建立指纹，再去重。
	   绑定可能发生在 DPI 侧（key=IP:x / MAC）或未分配卡片里选的 DHCP 侧（key=MAC），
	   若只登记遍历时遇到的 DPI 设备，就会出现“绑定后 DHCP 同一台仍显示”或反过来的重复。 */
	dpiHosts := s.Eng.AllHosts()
	routerHosts := s.DB.LoadRouterHosts()
	dpiByKey := make(map[string]map[string]interface{}, len(dpiHosts))
	routerByKey := make(map[string]RouterHost, len(routerHosts))
	for _, h := range dpiHosts {
		if k, _ := h["key"].(string); k != "" {
			dpiByKey[k] = h
		}
	}
	for _, rh := range routerHosts {
		routerByKey[rh.Host] = rh
	}
	fingerprint := func(key string, h map[string]interface{}, rh *RouterHost) (string, []string) {
		mac := ""
		var ips []string
		if h != nil {
			mac, _ = h["mac"].(string)
			if ip, _ := h["ip"].(string); ip != "" {
				ips = append(ips, ip)
			}
		}
		if rh != nil {
			if looksLikeMAC(key) {
				mac = key
			}
			ips = append(ips, rh.Addrs...)
		}
		bare := strings.TrimPrefix(key, "IP:")
		if bare != key && isIP(bare) {
			ips = append(ips, bare)
		}
		if mac == "" && looksLikeMAC(key) {
			mac = key
		}
		if mac == "" && isIP(bare) {
			ips = append(ips, bare)
		}
		return norm(mac), ips
	}
	mark := func(key string, h map[string]interface{}, rh *RouterHost) {
		seenHost[key] = true
		mac, ips := fingerprint(key, h, rh)
		if mac != "" {
			seenMAC[mac] = true
		}
		for _, ip := range ips {
			if n := norm(ip); n != "" {
				seenIP[n] = true
			}
		}
	}
	matchesBound := func(key string, h map[string]interface{}, rh *RouterHost) bool {
		if _, bound := snap.Dev[key]; bound {
			return true
		}
		mac, ips := fingerprint(key, h, rh)
		if mac != "" && seenMAC[mac] {
			return true
		}
		for _, ip := range ips {
			if n := norm(ip); n != "" && seenIP[n] {
				return true
			}
		}
		return false
	}
	for key := range snap.Dev {
		seenHost[key] = true
		mark(key, dpiByKey[key], func() *RouterHost {
			if rh, ok := routerByKey[key]; ok {
				return &rh
			}
			return nil
		}())
	}
	// DPI 侧设备按地址反查 DHCP/邻居租约：让同一台设备的 IP 形态与 MAC 形态合并去重，
	// 也让没有 hostname 的裸 IP 主机（含 ULA IPv6）能继承租约主机名与全部地址。
	routerByAddr := map[string]*RouterHost{}
	for i := range routerHosts {
		rh := &routerHosts[i]
		for _, a := range rh.Addrs {
			routerByAddr[norm(a)] = rh
		}
	}
	findRouterForHost := func(key string, h map[string]interface{}) *RouterHost {
		if rh, ok := routerByKey[key]; ok {
			return &rh
		}
		if mac, _ := h["mac"].(string); mac != "" {
			if rh, ok := routerByKey[norm(mac)]; ok {
				return &rh
			}
		}
		for _, addr := range []string{
			strings.TrimPrefix(key, "IP:"),
			func() string { s, _ := h["ip"].(string); return s }(),
		} {
			if n := norm(addr); n != "" {
				if rh, ok := routerByAddr[n]; ok {
					return rh
				}
			}
		}
		return nil
	}
	for _, h := range dpiHosts {
		key, _ := h["key"].(string)
		if key == "" {
			continue
		}
		rh := findRouterForHost(key, h)
		if matchesBound(key, h, rh) {
			mark(key, h, rh)
			continue
		}
		mark(key, h, rh)
		// 以 DHCP 租约为准补齐主机名与地址（IPv4 主地址 + IPv6 副地址）；
		// 没有对应租约的孤儿设备（如 ULA IPv6、假 MAC）不单独列出。
		if rh == nil && (isOrphanIPKey(key) || looksLikeMAC(key)) {
			continue
		}
		src := "dpi"
		if rh != nil {
			h = enrichHostFromRouter(h, rh)
			src = "both"
		}
		// 附来源标识：dpi=仅 DPI 流量历史、both=流量+租约、dhcp=仅 DHCP/邻居同步。
		// 复制一份再写，避免污染 dpiByKey 中被引用的原始 host map。
		out := make(map[string]interface{}, len(h)+1)
		for k, v := range h {
			out[k] = v
		}
		out["src"] = src
		unassigned = append(unassigned, out)
		if len(unassigned) >= 500 {
			break
		}
	}
	/* 补充 RouterOS 同步的 DHCP / ARP / IPv6 邻居终端：这些设备可能还没有 DPI 流量，
	   不在 hosts 表里，但同样需要能绑定到家庭成员。用 MAC 作为 key（与 dpisync 一致）。
	   同一台设备可能既有 DPI 流量（key=IP:x / MAC）又有 DHCP 租约（key=MAC），
	   因此按 MAC + IP 双向交叉去重，避免重复出现。 */
	if len(unassigned) < 500 {
		for _, rh := range routerHosts {
			key := strings.TrimSpace(rh.Host)
			if key == "" || seenHost[key] {
				continue
			}
			if matchesBound(key, nil, &rh) {
				mark(key, nil, &rh)
				continue
			}
			mark(key, nil, &rh)
			ip, v6 := primaryAndIPv6(rh.Addrs)
			// 以 DHCP 租约为主：没有 IPv4 主地址、也没有租约主机名的邻居孤儿（多为 ULA/link-local）
			// 不作为独立设备列出，避免「只有 MAC、没有主机名也没有 IP」的未知设备。
			if ip == "" && strings.TrimSpace(rh.Hostname) == "" {
				continue
			}
			name := strings.TrimSpace(rh.Hostname)
			if name == "" {
				name = ip
			}
			if name == "" {
				name = key
			}
			unassigned = append(unassigned, map[string]interface{}{
				"key": key, "name": name, "hostname": nullStrOf(rh.Hostname),
				"ip": nullStrOf(ip), "ipv6": nullStrOf(v6), "mac": nullStrOf(key),
				"online": false, "dtype": "unknown",
				"src": "dhcp", "last_seen": rh.Updated,
				"today": map[string]interface{}{"up": int64(0), "down": int64(0), "total": int64(0)},
				"week":  map[string]interface{}{"up": int64(0), "down": int64(0), "total": int64(0)},
				"month": map[string]interface{}{"up": int64(0), "down": int64(0), "total": int64(0)},
			})
			if len(unassigned) >= 500 {
				break
			}
		}
	}
	writeJSON(w, 200, map[string]interface{}{"scenario": cfg.Scenario, "departments": depts,
		"people": rows, "unassigned": unassigned})
}

// primaryAndIPv6 从一台设备的全部地址里取 IPv4 主地址，并把 IPv6（ULA/GUA，排除 link-local）
// 归为副地址返回，供 UI 显示在 IPv4 下方而不单独成行。
func primaryAndIPv6(addrs []string) (string, string) {
	var v4 string
	var v6 []string
	for _, a := range addrs {
		ip, err := netip.ParseAddr(strings.Split(strings.TrimSpace(a), "%")[0])
		if err != nil {
			continue
		}
		switch {
		case ip.Is4():
			if v4 == "" && !ip.IsLinkLocalUnicast() && !ip.IsUnspecified() {
				v4 = ip.String()
			}
		case ip.Is6():
			// ULA（fc00::/7）与 GUA 作为副地址展示；link-local / 组播跳过。
			if ip.IsLinkLocalUnicast() || ip.IsMulticast() || ip.IsUnspecified() {
				continue
			}
			v6 = append(v6, ip.String())
		}
	}
	return v4, strings.Join(v6, " ")
}

// isOrphanIPKey 判断是否是「裸 IP」设备形态：IP: 前缀（含 IPv6）或纯 IP，
// 这类若没有 DHCP/邻居租约对应就是孤儿（最典型是 ULA IPv6 流量产生的 IP:fdac::…）。
func isOrphanIPKey(key string) bool {
	if strings.HasPrefix(key, "IP:") {
		return true
	}
	return isIP(key)
}

// enrichHostFromRouter 用 DHCP/邻居租约信息补齐 DPI 主机行：主机名 + IPv4 主地址 + IPv6 副地址。
func enrichHostFromRouter(h map[string]interface{}, rh *RouterHost) map[string]interface{} {
	out := make(map[string]interface{}, len(h)+2)
	for k, v := range h {
		out[k] = v
	}
	v4, v6 := primaryAndIPv6(rh.Addrs)
	if name := strings.TrimSpace(rh.Hostname); name != "" {
		out["hostname"] = name
		if cur, _ := out["name"].(string); cur == "" || isOrphanIPKey(cur) || isIP(cur) {
			out["name"] = name
		}
	}
	if v4 != "" {
		out["ip"] = v4
	}
	if v6 != "" {
		out["ipv6"] = v6
	}
	if mac := strings.TrimSpace(rh.Host); mac != "" {
		out["mac"] = mac
	}
	return out
}

func (s *Service) apiPersonDetail(w http.ResponseWriter, r *http.Request, idStr string) {
	pid, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "人员不存在")
		return
	}
	sc := s.scene()
	p, ok, _ := s.DB.GetPerson(sc, pid)
	if !ok {
		writeErr(w, 404, "人员不存在")
		return
	}
	snap, _ := s.DB.LoadPeople(sc)
	var hs []string
	for h, pid2 := range snap.Dev {
		if pid2 == pid {
			hs = append(hs, h)
		}
	}
	sort.Strings(hs)
	rng := s.rangeParam(r)
	start, end := s.Bounds(rng)
	cfg := s.GetInsightConfig()
	key := hs
	if len(key) == 0 {
		key = []string{"-"}
	}
	apps := arrOf(s.Eng.TopApps(start, end, key, 0))
	if len(apps) > 50 {
		apps = apps[:50]
	}
	cats := arrOf(TopCategories(apps))
	w0, w1 := s.Bounds("last7")
	out := s.personDict(sc, p)
	out["scenario"] = cfg.Scenario
	out["config"] = cfg
	devs := make([]map[string]interface{}, 0, len(hs))
	meta := s.Eng.HostMeta(hs)
	for _, h := range hs {
		if m, ok := meta[h]; ok {
			devs = append(devs, m)
		}
	}
	out["devices"] = devs
	out["totals"] = s.Eng.Totals3(key, "")
	out["range_total"] = s.Eng.Total(start, end, key, "").Map()
	out["apps"] = apps
	out["groups"] = arrOf(s.Eng.TopGroups(cats))
	out["trend"] = arrOf(s.Eng.Trend(TrendGran(rng), start, end, key, ""))
	out["trend_groups"] = s.Eng.TrendGroups(TrendGran(rng), start, end, key, "", 7)
	out["usage"] = s.Eng.AnalyzeHosts(hs, start, end, &cfg)
	out["week"] = s.Eng.AnalyzeHosts(hs, w0, w1, &cfg)
	writeJSON(w, 200, out)
}
