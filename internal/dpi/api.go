package dpi

import (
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
		s.apiRulesList(w)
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
		s.apiRulesUnknown(w, r)
	case p == "/admin/rules/stats" && r.Method == http.MethodGet:
		s.apiRulesStats(w)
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
		s.libAutoCheck(true)
		writeJSON(w, 200, map[string]interface{}{"ok": true})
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
		s.apiApps(w, r)
	case strings.HasPrefix(p, "/stats/apps/") && strings.HasSuffix(p, "/detail") && r.Method == http.MethodGet:
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/stats/apps/"), "/detail")
		if v, err := url.PathUnescape(id); err == nil {
			id = v
		}
		s.apiAppDetail(w, r, id)
	case p == "/stats/hosts" && r.Method == http.MethodGet:
		s.apiHosts(w)
	case p == "/stats/destinations" && r.Method == http.MethodGet:
		s.apiDestinations(w, r)
	case p == "/stats/destinations/hosts" && r.Method == http.MethodGet:
		s.apiDestinationHosts(w, r)
	case p == "/stats/proxy/routes" && r.Method == http.MethodGet:
		s.apiProxyRoutes(w)
	case p == "/people" && r.Method == http.MethodGet:
		s.apiPeopleList(w, r)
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

// apiRouterSetup 让 ros-center 直接把 RouterOS 的流量采集配置创建好：
// 目标地址来自浏览器访问地址（即采集端本机 LAN IPv4），保存后调用注入的
// EnsureRouter 幂等应用配置；后台同步任务也会按保存的地址定期校正。
func (s *Service) apiRouterSetup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Host string `json:"host"`
	}
	if !s.readJSON(w, r, &body) {
		return
	}
	dst := strings.TrimSpace(body.Host)
	if a, err := netip.ParseAddr(dst); err != nil || !a.Is4() {
		writeJSON(w, 200, map[string]interface{}{"ok": false, "error": "采集端地址不是局域网 IPv4，跳过自动接入"})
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
	rows := s.Eng.Destinations(start, end, q.Get("q"), merge, kind, 300)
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
			rs, err := db.Query(`SELECT domain, COALESCE(cc,'') FROM domain_geo WHERE domain IN (`+ph+`)`, args...)
			if err != nil {
				break
			}
			for rs.Next() {
				var d, cc string
				if rs.Scan(&d, &cc) == nil && cc != "" {
					geo[d] = cc
				}
			}
			rs.Close()
		}
	}
	idx := s.Eng.DNS.NameIndex()
	countries := map[string]int64{}
	for _, row := range rows {
		dest := row["dest"].(string)
		isIP, _ := row["ip"].(bool)
		var cc string
		if isIP {
			row["asn"] = s.asnInfo(dest)
			if m, ok := row["asn"].(map[string]interface{}); ok {
				cc, _ = m["country"].(string)
			}
		} else {
			row["asn"] = nil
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
			if cc == "" {
				ip := idx[dest]
				if ip == "" {
					if nl, ok := row["name_list"].([]string); ok {
						for _, n := range nl {
							if v := idx[n]; v != "" {
								ip = v
								break
							}
						}
					}
				}
				if ip != "" {
					if _, c, _, ok := s.Asn.Lookup(ip); ok {
						cc = c
					}
				}
			}
		}
		row["country"] = strOrNil(cc)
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

func (s *Service) checkPerson(req *personBody, pid int64) string {
	ok, err := s.DB.DeptExists(req.DeptID)
	if err != nil || !ok {
		return "请选择分组 / 部门"
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return "请填写名称"
	}
	dup, err := s.DB.PersonNameDup(req.DeptID, name, pid)
	if err != nil {
		return "读取人员失败"
	}
	if dup {
		return fmt.Sprintf("这个分组 / 部门里已经有“%s”了", name)
	}
	req.Name = name
	return ""
}

func (s *Service) personDict(p Person) map[string]interface{} {
	snap, _ := s.DB.LoadPeople()
	var dept interface{}
	if name, ok := snap.Depts[p.DeptID]; ok {
		dept = name
	}
	return map[string]interface{}{"id": p.ID, "name": p.Name, "dept_id": p.DeptID, "dept": dept,
		"note": strOrNil(p.Note), "created": p.Created}
}

func (s *Service) apiPersonAdd(w http.ResponseWriter, r *http.Request) {
	var req personBody
	if !s.readJSON(w, r, &req) {
		return
	}
	if msg := s.checkPerson(&req, 0); msg != "" {
		writeErr(w, 400, msg)
		return
	}
	id, err := s.DB.AddPerson(req.Name, req.DeptID, req.Note)
	if err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	if req.Hosts != nil {
		_ = s.DB.SetPersonDevices(id, req.Hosts)
	}
	p, _, _ := s.DB.GetPerson(id)
	writeJSON(w, 200, s.personDict(p))
}

func (s *Service) apiPersonEdit(w http.ResponseWriter, r *http.Request, idStr string) {
	pid, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "人员不存在")
		return
	}
	if _, ok, _ := s.DB.GetPerson(pid); !ok {
		writeErr(w, 404, "人员不存在")
		return
	}
	var req personBody
	if !s.readJSON(w, r, &req) {
		return
	}
	if msg := s.checkPerson(&req, pid); msg != "" {
		writeErr(w, 400, msg)
		return
	}
	if err := s.DB.UpdatePerson(pid, req.Name, req.DeptID, req.Note); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	if req.Hosts != nil {
		_ = s.DB.SetPersonDevices(pid, req.Hosts)
	}
	p, _, _ := s.DB.GetPerson(pid)
	writeJSON(w, 200, s.personDict(p))
}

func (s *Service) apiDeviceBind(w http.ResponseWriter, r *http.Request) {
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
		if _, ok, _ := s.DB.GetPerson(*req.PersonID); !ok {
			writeErr(w, 404, "人员不存在")
			return
		}
	}
	if err := s.DB.BindDevice(host, req.PersonID); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	var person interface{}
	if req.PersonID != nil {
		if p, ok, _ := s.DB.GetPerson(*req.PersonID); ok {
			person = s.personDict(p)
		}
	}
	writeJSON(w, 200, map[string]interface{}{"ok": true, "person": person})
}

type deptBody struct {
	Name string `json:"name"`
}

func (s *Service) apiDeptAdd(w http.ResponseWriter, r *http.Request) {
	var req deptBody
	if !s.readJSON(w, r, &req) {
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		writeErr(w, 400, "请填写名称")
		return
	}
	snap, _ := s.DB.LoadPeople()
	for _, v := range snap.Depts {
		if v == name {
			writeErr(w, 400, "名称已存在")
			return
		}
	}
	id, err := s.DB.AddDept(name)
	if err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"id": id, "name": name})
}

func (s *Service) apiDeptEdit(w http.ResponseWriter, r *http.Request, idStr string) {
	id, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "部门不存在")
		return
	}
	ok, _ := s.DB.DeptExists(id)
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
	snap, _ := s.DB.LoadPeople()
	for did, v := range snap.Depts {
		if v == name && did != id {
			writeErr(w, 400, "名称已存在")
			return
		}
	}
	if err := s.DB.RenameDept(id, name); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"id": id, "name": name})
}

func (s *Service) apiDeptDelete(w http.ResponseWriter, r *http.Request, idStr string) {
	id, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "部门不存在")
		return
	}
	snap, _ := s.DB.LoadPeople()
	name, ok := snap.Depts[id]
	if !ok {
		writeErr(w, 404, "部门不存在")
		return
	}
	n, err := s.DB.CountPeopleInDept(id)
	if err != nil {
		writeErr(w, 500, "删除失败："+err.Error())
		return
	}
	if n > 0 {
		who, where := "员工", "部门"
		if s.GetInsightConfig().Scenario == "home" {
			who, where = "成员", "分组"
		}
		writeErr(w, 400, fmt.Sprintf("“%s”下还有 %d 个%s，先把他们移到别的%s或删除", name, n, who, where))
		return
	}
	if err := s.DB.DeleteDept(id); err != nil {
		writeErr(w, 500, "删除失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"ok": true})
}

func (s *Service) apiPeopleList(w http.ResponseWriter, r *http.Request) {
	rng := s.rangeParam(r)
	start, end := s.Bounds(rng)
	snap, err := s.DB.LoadPeople()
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
			rs, err = db.Query(q[:len(q)-len("GROUP BY host")]+`AND host IN (`+ph+`) GROUP BY host`, args...)
		} else {
			rs, err = db.Query(q, start, end)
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
		insRows = s.Eng.LoadInsightRowsMulti(allHosts, [][2]int64{{start, end}, {w0, w1}})
	}
	use := s.Eng.AnalyzeMany(groups, start, end, &cfg, insRows)
	week := s.Eng.AnalyzeMany(groups, w0, w1, &cfg, insRows)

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
		depts = append(depts, map[string]interface{}{"id": id, "name": name})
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
	for _, h := range dpiHosts {
		key, _ := h["key"].(string)
		if key == "" {
			continue
		}
		if matchesBound(key, h, nil) {
			mark(key, h, nil)
			continue
		}
		mark(key, h, nil)
		unassigned = append(unassigned, h)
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
			ip := ""
			if len(rh.Addrs) > 0 {
				ip = rh.Addrs[0]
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
				"ip": nullStrOf(ip), "mac": nullStrOf(key),
				"online": false, "dtype": "unknown",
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

func (s *Service) apiPersonDetail(w http.ResponseWriter, r *http.Request, idStr string) {
	pid, err := strconv.ParseInt(strings.TrimSpace(idStr), 10, 64)
	if err != nil {
		writeErr(w, 404, "人员不存在")
		return
	}
	p, ok, _ := s.DB.GetPerson(pid)
	if !ok {
		writeErr(w, 404, "人员不存在")
		return
	}
	snap, _ := s.DB.LoadPeople()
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
	out := s.personDict(p)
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
