package dpi

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 识别库：用户粘贴订阅链接（GitHub 仓库 / raw 列表），自动下载并应用。
// 条目存放在 dpi.db 的 lib_entries，原始文件在 DATA_DIR/libraries/<id>/。

func libValidURL(s string) (*url.URL, bool) {
	u, err := url.Parse(strings.TrimSpace(s))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, false
	}
	return u, true
}

func libDefaultName(u *url.URL) string {
	if owner, repo, _, _, ok := githubRepoRef(u); ok {
		return owner + "/" + repo
	}
	base := path.Base(strings.TrimRight(u.Path, "/"))
	if base != "" && base != "." && base != "/" {
		if r := []rune(base); len(r) > 40 {
			return string(r[:40])
		}
		return base
	}
	return u.Hostname()
}

// ros-dpi 默认启用的三个第三方分类库：已有同仓库来源时不重复添加。
var defaultLibSpecs = []struct {
	name string
	url  string
}{
	{"blackmatrix7/ios_rule_script", "https://github.com/blackmatrix7/ios_rule_script/tree/master/rule/Clash"},
	{"hagezi/dns-blocklists", "https://github.com/hagezi/dns-blocklists/tree/main/wildcard"},
	{"olbat/ut1-blacklists", "https://github.com/olbat/ut1-blacklists/tree/master/blacklists"},
}

func libRepoKey(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	owner, repo, _, _, ok := githubRepoRef(u)
	if !ok {
		return ""
	}
	return strings.ToLower(owner + "/" + repo)
}

// seedDefaultLibs 补齐 ros-dpi 默认第三方库；下载与重算异步进行，不阻塞启动。
func (s *Service) seedDefaultLibs() {
	rows, err := s.DB.ListLibSources()
	if err != nil {
		return
	}
	have := map[string]bool{}
	for _, r := range rows {
		if k := libRepoKey(r.URL); k != "" {
			have[k] = true
		}
	}
	for _, spec := range defaultLibSpecs {
		k := libRepoKey(spec.url)
		if k == "" || have[k] {
			continue
		}
		id, err := s.DB.AddLibSource(spec.name, spec.url)
		if err != nil {
			continue
		}
		have[k] = true
		go func(id int64) {
			if s.syncLibSource(id) == nil {
				s.ReloadClassifier()
			}
		}(id)
	}
}

// libSourceSlug 根据来源（作者/仓库名或上传文件名）生成稳定的目录名。
// 优先级调整只改 lib_sources 的排序，不影响 URL/名称，因此目录名稳定，不会错位。
func libSourceSlug(r LibSource) string {
	raw := ""
	if u, err := url.Parse(strings.TrimSpace(r.URL)); err == nil {
		if owner, repo, _, _, ok := githubRepoRef(u); ok {
			raw = owner + "-" + repo
		} else if strings.HasPrefix(strings.ToLower(strings.TrimSpace(r.URL)), "upload://") {
			// upload://<escaped filename>?t=... ：取文件名部分
			q := strings.SplitN(strings.TrimPrefix(r.URL, "upload://"), "?", 2)[0]
			if dec, e := url.QueryUnescape(q); e == nil {
				raw = dec
			} else {
				raw = q
			}
		} else {
			base := path.Base(strings.TrimRight(u.Path, "/"))
			if base != "" && base != "." && base != "/" {
				raw = u.Hostname() + "-" + base
			} else {
				raw = u.Hostname()
			}
		}
	}
	if raw == "" {
		raw = r.Name
	}
	// 只保留安全的 ASCII 字符，中文名回退到 URL 编码可读形式
	var b strings.Builder
	for _, ch := range strings.ToLower(raw) {
		if (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' {
			b.WriteRune(ch)
		} else if ch == '.' || ch == '/' || ch == ' ' {
			b.WriteByte('-')
		}
	}
	slug := strings.Trim(b.String(), "-")
	if len(slug) > 80 {
		slug = slug[:80]
	}
	if slug == "" {
		slug = "lib"
	}
	// 用短 id 后缀避免同名冲突（不同作者同名仓库、重复上传同名文件），但主体可读
	return fmt.Sprintf("%s-%d", slug, r.ID)
}

func (s *Service) libSourceDir(r LibSource) string {
	return filepath.Join(s.DataDir, "libraries", libSourceSlug(r))
}

// 兼容旧的数字目录：升级时把 <id> 目录搬到可读 slug 目录。
func (s *Service) migrateLibDirs() {
	root := filepath.Join(s.DataDir, "libraries")
	list, err := s.DB.ListLibSources()
	if err != nil {
		return
	}
	for _, r := range list {
		old := filepath.Join(root, fmt.Sprintf("%d", r.ID))
		info, err := os.Stat(old)
		if err != nil || !info.IsDir() {
			continue
		}
		newDir := s.libSourceDir(r)
		if _, err := os.Stat(newDir); err == nil {
			continue // 新目录已存在，不覆盖
		}
		_ = os.Rename(old, newDir)
	}
}

// libSourcePresent 检查宿主机上该库的原始文件是否还在。
// 条目仍存在 dpi.db 里可以继续生效，但源文件被删后自动更新会重新下载，UI 要能提示。
func (s *Service) libSourcePresent(r LibSource) bool {
	entries, err := os.ReadDir(s.libSourceDir(r))
	if err != nil {
		return false
	}
	for _, e := range entries {
		if !e.IsDir() {
			return true
		}
	}
	return false
}

func (s *Service) sourceDict(r LibSource) map[string]interface{} {
	local := strings.HasPrefix(strings.ToLower(strings.TrimSpace(r.URL)), "upload://")
	host := ""
	if !local {
		if u, err := url.Parse(r.URL); err == nil {
			host = u.Hostname()
		}
	}
	present := s.libSourcePresent(r)
	return map[string]interface{}{
		"id": r.ID, "name": r.Name, "url": r.URL, "host": host, "fmt": r.Fmt, "local": local,
		"enabled": r.Enabled, "entries": r.Entries, "apps": r.Apps, "bytes": r.Bytes,
		"updated": r.Updated, "error": r.Error, "created": r.Created,
		"file":         "data/libraries/" + libSourceSlug(r) + "/",
		"file_present": present,
		"file_missing": !present && r.Entries > 0,
	}
}

func (s *Service) apiLibList(w http.ResponseWriter, r *http.Request) {
	list, err := s.DB.ListLibSources()
	if err != nil {
		writeErr(w, 500, "读取识别库失败："+err.Error())
		return
	}
	sources := make([]map[string]interface{}, 0, len(list))
	var enabled, entries, apps, activeApps int
	for _, r := range list {
		sources = append(sources, s.sourceDict(r))
		entries += r.Entries
		apps += r.Apps
		if r.Enabled {
			enabled++
			activeApps += r.Apps
		}
	}
	unionApps, activeUnion := s.libUnionCounts()
	// 规则数据已全部改为识别库下载，不再随版本内置；分类骨架仍在 taxonomy.go。
	order, _ := s.libPriorityOrder()
	writeJSON(w, 200, map[string]interface{}{
		"sources":       sources,
		"priority":      order,
		"builtin":       map[string]int{"apps": 0, "domains": 0},
		"builtin_v2fly": map[string]int{"apps": 0, "domains": 0},
		"asn":           s.Asn.Status(s.DataDir),
		"asn_url":       s.settingOr("asn_url", ""),
		"auto_update":   s.settingOr("lib_auto_update", "1") == "1",
		"totals": map[string]int{
			"sources": len(list), "enabled": enabled, "entries": entries,
			"apps": apps, "union_apps": unionApps, "active_apps": activeApps, "active_union": activeUnion,
		},
	})
}

type libAddBody struct {
	URL  string `json:"url"`
	Name string `json:"name"`
}

func (s *Service) apiLibAdd(w http.ResponseWriter, r *http.Request) {
	var req libAddBody
	if !s.readJSON(w, r, &req) {
		return
	}
	u, ok := libValidURL(req.URL)
	if !ok {
		writeErr(w, 400, "请粘贴有效的链接（http:// 或 https:// 开头）")
		return
	}
	rawURL := strings.TrimSpace(req.URL)
	if _, err := s.DB.LibSourceByURL(rawURL); err == nil {
		writeErr(w, 409, "该链接已存在，可直接在列表中重新下载")
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = libDefaultName(u)
	}
	if len([]rune(name)) > 64 {
		writeErr(w, 400, "名称不能超过 64 个字")
		return
	}
	id, err := s.DB.AddLibSource(name, rawURL)
	if err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	syncErr := s.syncLibSource(id)
	if syncErr == nil {
		_ = s.ReloadClassifier()
		s.kickReclassToday()
	}
	row, err := s.DB.GetLibSource(id)
	if err != nil {
		writeErr(w, 500, "读取识别库失败："+err.Error())
		return
	}
	dict := s.sourceDict(*row)
	dict["ok"] = syncErr == nil
	if syncErr != nil {
		dict["message"] = syncErr.Error()
	}
	writeJSON(w, 200, dict)
}

const libUploadLimit = 32 << 20 // 单个上传规则文件上限 32MB

// apiLibUpload 接收宿主机直接上传的规则文件（NAS 等环境无法从容器 outbound 下载时使用）。
// 文件按库 ID 存入 data/libraries/<id>/，解析成功后立即参与识别。
func (s *Service) apiLibUpload(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, libUploadLimit+(1<<20))
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		writeErr(w, 400, "上传失败或文件过大（上限 32MB）："+err.Error())
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	f, hdr, err := r.FormFile("file")
	if err != nil {
		writeErr(w, 400, "请选择要上传的规则文件")
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, libUploadLimit+1))
	if err != nil {
		writeErr(w, 500, "读取上传文件失败："+err.Error())
		return
	}
	if len(data) > libUploadLimit {
		writeErr(w, 400, "文件超过 32MB 上限")
		return
	}
	filename := filepath.Base(strings.TrimSpace(hdr.Filename))
	if filename == "" || filename == "." || filename == string(filepath.Separator) {
		filename = "rules.txt"
	}
	name := strings.TrimSpace(r.FormValue("name"))
	if name == "" {
		name = strings.TrimSuffix(filename, filepath.Ext(filename))
	}
	if name == "" {
		name = "本地识别库"
	}
	if len([]rune(name)) > 64 {
		writeErr(w, 400, "名称不能超过 64 个字")
		return
	}
	entries, fmtStr, err := s.parseLibFiles([]libFile{{Name: filename, Path: filename, Data: data}}, libParseOpts{})
	if err != nil {
		writeErr(w, 400, "解析失败："+err.Error())
		return
	}
	rawURL := "upload://" + url.QueryEscape(filename) + "?t=" + strconv.FormatInt(time.Now().UnixNano(), 36)
	id, err := s.DB.AddLibSource(name, rawURL)
	if err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	newlyAdded, _ := s.DB.GetLibSource(id)
	dir := s.libSourceDir(*newlyAdded)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		_ = s.DB.DeleteLibSourceRow(id)
		writeErr(w, 500, "创建目录失败："+err.Error())
		return
	}
	finalName := filename
	if _, err := os.Stat(filepath.Join(dir, finalName)); err == nil {
		finalName = fmt.Sprintf("%d-%s", id, filename)
	}
	if err := os.WriteFile(filepath.Join(dir, finalName), data, 0o640); err != nil {
		_ = s.DB.DeleteLibSourceRow(id)
		writeErr(w, 500, "写入文件失败："+err.Error())
		return
	}
	if err := s.DB.ReplaceLibEntries(id, fmtStr, entries, int64(len(data))); err != nil {
		_ = s.DB.DeleteLibSourceRow(id)
		_ = os.RemoveAll(dir)
		writeErr(w, 500, "保存规则失败："+err.Error())
		return
	}
	if err := s.ReloadClassifier(); err != nil {
		_ = s.DB.SetLibSourceError(id, err.Error())
	}
	s.kickReclassToday()
	row, err := s.DB.GetLibSource(id)
	if err != nil {
		writeErr(w, 500, "读取识别库失败："+err.Error())
		return
	}
	dict := s.sourceDict(*row)
	dict["ok"] = true
	dict["message"] = fmt.Sprintf("已上传 %d 条规则，源文件：data/libraries/%d/%s", len(entries), id, finalName)
	writeJSON(w, 200, dict)
}

func (s *Service) libIDFromPath(p, suffix string) (int64, bool) {
	rest := strings.TrimPrefix(p, "/admin/library/")
	if suffix != "" {
		rest = strings.TrimSuffix(rest, suffix)
	}
	id, err := strconv.ParseInt(strings.Trim(rest, "/"), 10, 64)
	return id, err == nil && id > 0
}

// apiRulesAll 识别规则合并视图：自定义规则 + 已启用识别库条目（分页 / 过滤 / 搜索）。
func (s *Service) apiRulesAll(w http.ResponseWriter, r *http.Request) {
	qs := r.URL.Query()
	offset, _ := strconv.Atoi(qs.Get("offset"))
	limit, _ := strconv.Atoi(qs.Get("limit"))
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 || limit > 200 {
		limit = 60
	}
	rows, total, err := s.DB.RulesUnion(qs.Get("source"), qs.Get("kind"), strings.TrimSpace(qs.Get("q")), offset, limit)
	if err != nil {
		writeErr(w, 400, "读取识别规则失败："+err.Error())
		return
	}
	if rows == nil {
		rows = []RuleRow{}
	}
	s.annotateRuleClaims(rows)
	writeJSON(w, 200, map[string]interface{}{"rows": rows, "total": total, "offset": offset, "limit": limit})
}

// apiAppRename 给应用设置显示名（支持中文），存 app_aliases 后重建识别器。
func (s *Service) apiAppRename(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if !s.readJSON(w, r, &req) {
		return
	}
	id := strings.TrimSpace(req.ID)
	name := strings.TrimSpace(req.Name)
	if id == "" || name == "" {
		writeErr(w, 400, "应用 ID 和名称都不能为空")
		return
	}
	var aliases map[string]string
	if raw, ok := s.DB.GetSetting("app_aliases"); ok && raw != "" {
		_ = json.Unmarshal([]byte(raw), &aliases)
	}
	if aliases == nil {
		aliases = map[string]string{}
	}
	aliases[id] = name
	raw, _ := json.Marshal(aliases)
	if err := s.DB.PutSetting("app_aliases", string(raw)); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	if err := s.ReloadClassifier(); err != nil {
		writeErr(w, 500, "重建识别器失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"ok": true, "id": id, "name": name})
}

// apiAsnSource 保存用户自定义的 IP 归属库下载源（空字符串恢复默认官方源）。
func (s *Service) apiAsnSource(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URL string `json:"url"`
	}
	if !s.readJSON(w, r, &req) {
		return
	}
	u := strings.TrimSpace(req.URL)
	if u != "" && !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
		writeErr(w, 400, "下载源需要以 http:// 或 https:// 开头")
		return
	}
	if err := s.DB.PutSetting("asn_url", u); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"ok": true, "url": u, "default": asnURL})
}

// apiAsnDownload 手动下载 IP 归属库：body 可选 url（临时覆盖），并保存到设置供自动更新使用。
func (s *Service) apiAsnDownload(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URL string `json:"url"`
	}
	// 允许空 body（用户直接点下载）
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req)
	u := strings.TrimSpace(req.URL)
	if u != "" {
		if !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
			writeErr(w, 400, "下载源需要以 http:// 或 https:// 开头")
			return
		}
		_ = s.DB.PutSetting("asn_url", u)
	} else {
		u = s.settingOr("asn_url", "")
	}
	ok := s.Asn.UpdateFrom(s.DataDir, true, u)
	st := s.Asn.Status(s.DataDir)
	msg := ""
	if !ok {
		if p := s.Asn.Progress(); p["error"] != nil && p["error"] != "" {
			msg = fmt.Sprintf("%v", p["error"])
		} else if st["error"] != nil && st["error"] != "" {
			msg = fmt.Sprintf("%v", st["error"])
		} else {
			msg = "文件与现有版本一致，未产生更新"
		}
	}
	writeJSON(w, 200, map[string]interface{}{
		"ok": ok, "asn": st, "progress": s.Asn.Progress(), "message": msg,
	})
}

// rulesStatsCache 规则总数统计的短时缓存。lib_entries 达百万行级，全表 GROUP BY
// 每次约 1s+；统计数字变化极慢（仅规则/识别库变动），缓存 60s 并在这些变更点失效。
var (
	rulesStatsMu  sync.Mutex
	rulesStatsVal map[string]interface{}
	rulesStatsAt  time.Time
)

// clearRulesStatsCache 由 ClearInsightCache 调用，规则/识别库/设置变动后让统计立即重算。
func clearRulesStatsCache() {
	rulesStatsMu.Lock()
	rulesStatsVal = nil
	rulesStatsAt = time.Time{}
	rulesStatsMu.Unlock()
}

// libUnionCache 识别库 UNION 应用数的短时缓存：lib_entries 达百万行级，
// 两条 COUNT(DISTINCT app_id) 每次约 1s；数字只在识别库下载 / 启用 / 删除时变化，
// 缓存 60s 并在 ClearInsightCache 时失效。
var (
	libUnionMu   sync.Mutex
	libUnionApps [2]int
	libUnionAt   time.Time
)

func clearLibUnionCache() {
	libUnionMu.Lock()
	libUnionApps = [2]int{}
	libUnionAt = time.Time{}
	libUnionMu.Unlock()
}

// libUnionCounts 返回 (全部识别库去重应用数, 已启用识别库去重应用数)。
func (s *Service) libUnionCounts() (int, int) {
	libUnionMu.Lock()
	if !libUnionAt.IsZero() && time.Since(libUnionAt) < 60*time.Second {
		v := libUnionApps
		libUnionMu.Unlock()
		return v[0], v[1]
	}
	libUnionMu.Unlock()
	var all, active int
	_ = s.DB.DB().QueryRow(`SELECT COUNT(DISTINCT app_id) FROM lib_entries`).Scan(&all)
	_ = s.DB.DB().QueryRow(`SELECT COUNT(DISTINCT e.app_id) FROM lib_entries e JOIN lib_sources s ON s.id=e.lib_id WHERE s.enabled=1`).Scan(&active)
	libUnionMu.Lock()
	libUnionApps = [2]int{all, active}
	libUnionAt = time.Now()
	libUnionMu.Unlock()
	return all, active
}

// apiRulesStats 规则总数统计：内置域名库 + 已启用识别库条目 + 自定义规则，按匹配类型分组。
// 前端顶部 KPI 使用；此前只统计自定义规则，用户没有自定义规则时四张卡全是 0。
func (s *Service) apiRulesStats(w http.ResponseWriter) {
	rulesStatsMu.Lock()
	if rulesStatsVal != nil && time.Since(rulesStatsAt) < 60*time.Second {
		v := rulesStatsVal
		rulesStatsMu.Unlock()
		writeJSON(w, 200, v)
		return
	}
	rulesStatsMu.Unlock()

	counts := map[string]int{"domain": 0, "cidr": 0, "port": 0}
	db := s.DB.DB()
	// 已启用识别库条目（domain/cidr/port），custom_rules 单独计入。
	if rows, err := db.Query(`SELECT kind, COUNT(*) FROM lib_entries e
		JOIN lib_sources s ON s.id=e.lib_id WHERE s.enabled=1 GROUP BY kind`); err == nil {
		for rows.Next() {
			var k string
			var n int
			if rows.Scan(&k, &n) == nil {
				if _, ok := counts[k]; ok {
					counts[k] += n
				}
			}
		}
		rows.Close()
	}
	if rows, err := db.Query(`SELECT kind, COUNT(*) FROM custom_rules GROUP BY kind`); err == nil {
		for rows.Next() {
			var k string
			var n int
			if rows.Scan(&k, &n) == nil {
				if _, ok := counts[k]; ok {
					counts[k] += n
				}
			}
		}
		rows.Close()
	}
	builtinApps, builtinDomains := s.Classifier().BuiltinStats()
	counts["domain"] += builtinDomains
	total := counts["domain"] + counts["cidr"] + counts["port"]
	result := map[string]interface{}{
		"domain": counts["domain"], "cidr": counts["cidr"], "port": counts["port"],
		"total": total, "builtin_apps": builtinApps, "builtin_domains": builtinDomains,
	}
	rulesStatsMu.Lock()
	rulesStatsVal = result
	rulesStatsAt = time.Now()
	rulesStatsMu.Unlock()
	writeJSON(w, 200, result)
}

// annotateRuleClaims 仅当同一域名被不同来源分到不同应用时给行附加 claims，
// 前端据此显示“冲突”标记与生效来源提示。
func (s *Service) annotateRuleClaims(rows []RuleRow) {
	var pats []string
	seen := map[string]bool{}
	for _, r := range rows {
		if r.Src == "lib" && r.Kind == "domain" && !seen[r.Pattern] {
			seen[r.Pattern] = true
			pats = append(pats, r.Pattern)
		}
	}
	if len(pats) == 0 {
		return
	}
	claims, err := s.DB.PatternClaims(pats)
	if err != nil {
		return
	}
	for i := range rows {
		r := &rows[i]
		if r.Kind != "domain" {
			continue
		}
		cl := claims[r.Pattern]
		apps := map[string]bool{}
		for _, c := range cl {
			apps[c.AppID] = true
		}
		if len(apps) >= 2 {
			r.Claims = cl
		}
	}
}

func (s *Service) apiLibRefresh(w http.ResponseWriter, r *http.Request, p string) {
	id, ok := s.libIDFromPath(p, "/refresh")
	if !ok {
		writeErr(w, 400, "识别库 ID 不正确")
		return
	}
	if _, err := s.DB.GetLibSource(id); err != nil {
		writeErr(w, 404, "识别库不存在")
		return
	}
	syncErr := s.syncLibSource(id)
	if syncErr == nil {
		_ = s.ReloadClassifier()
		s.kickReclassToday()
	}
	row, err := s.DB.GetLibSource(id)
	if err != nil {
		writeErr(w, 500, "读取识别库失败："+err.Error())
		return
	}
	dict := s.sourceDict(*row)
	dict["ok"] = syncErr == nil
	if syncErr != nil {
		dict["message"] = syncErr.Error()
	}
	writeJSON(w, 200, dict)
}

func (s *Service) apiLibUpdate(w http.ResponseWriter, r *http.Request, p string) {
	id, ok := s.libIDFromPath(p, "")
	if !ok {
		writeErr(w, 400, "识别库 ID 不正确")
		return
	}
	row, err := s.DB.GetLibSource(id)
	if err != nil {
		writeErr(w, 404, "识别库不存在")
		return
	}
	var req struct {
		Enabled *bool   `json:"enabled"`
		Name    *string `json:"name"`
		URL     *string `json:"url"`
	}
	if !s.readJSON(w, r, &req) {
		return
	}
	reload := false
	needSync := false
	if req.Name != nil {
		name := strings.TrimSpace(*req.Name)
		if name == "" {
			writeErr(w, 400, "请填写名称")
			return
		}
		if len([]rune(name)) > 64 {
			writeErr(w, 400, "名称不能超过 64 个字")
			return
		}
		if name != row.Name {
			if err := s.DB.UpdateLibSourceRow(id, name, row.URL); err != nil {
				writeErr(w, 500, "保存失败："+err.Error())
				return
			}
			reload = true
		}
	}
	if req.URL != nil {
		u, ok := libValidURL(*req.URL)
		if !ok {
			writeErr(w, 400, "请粘贴有效的链接（http:// 或 https:// 开头）")
			return
		}
		newURL := strings.TrimSpace(*req.URL)
		if newURL != row.URL {
			if other, err := s.DB.LibSourceByURL(newURL); err == nil && other.ID != id {
				writeErr(w, 409, "该链接已存在")
				return
			}
			_ = u
			if err := s.DB.UpdateLibSourceRow(id, row.Name, newURL); err != nil {
				writeErr(w, 500, "保存失败："+err.Error())
				return
			}
			needSync = true
			reload = true
		}
	}
	if req.Enabled != nil && *req.Enabled != row.Enabled {
		if err := s.DB.SetLibSourceEnabled(id, *req.Enabled); err != nil {
			writeErr(w, 500, "保存失败："+err.Error())
			return
		}
		reload = true
	}
	if needSync {
		if syncErr := s.syncLibSource(id); syncErr != nil {
			reload = true
		}
	}
	if reload {
		_ = s.ReloadClassifier()
		s.kickReclassToday()
	}
	row, err = s.DB.GetLibSource(id)
	if err != nil {
		writeErr(w, 500, "读取识别库失败："+err.Error())
		return
	}
	writeJSON(w, 200, s.sourceDict(*row))
}

func (s *Service) apiLibDelete(w http.ResponseWriter, r *http.Request, p string) {
	id, ok := s.libIDFromPath(p, "")
	if !ok {
		writeErr(w, 400, "识别库 ID 不正确")
		return
	}
	row, err := s.DB.GetLibSource(id)
	if err != nil {
		writeErr(w, 404, "识别库不存在")
		return
	}
	if err := s.DB.DeleteLibSourceRow(id); err != nil {
		writeErr(w, 500, "删除失败："+err.Error())
		return
	}
	s.removeLibDir(*row)
	_ = s.ReloadClassifier()
	s.kickReclassToday()
	writeJSON(w, 200, map[string]interface{}{"deleted": id})
}

// apiLibPriority 保存识别库优先级顺序（custom 始终最先、内置库固定垫底）
func (s *Service) apiLibPriority(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Order []string `json:"order"`
	}
	if !s.readJSON(w, r, &req) {
		return
	}
	list, err := s.DB.ListLibSources()
	if err != nil {
		writeErr(w, 500, "读取识别库失败："+err.Error())
		return
	}
	ids := make([]int64, 0, len(list))
	for _, r := range list {
		ids = append(ids, r.ID)
	}
	order := normalizeLibPriority(strings.Join(req.Order, ","), ids)
	if err := s.DB.PutSetting("lib_priority", strings.Join(order, ",")); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	_ = s.ReloadClassifier()
	s.kickReclassToday()
	writeJSON(w, 200, map[string]interface{}{"ok": true, "priority": order})
}

// apiLibAuto 自动更新开关：关闭后只在手动「检查更新」时下载
func (s *Service) apiLibAuto(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if !s.readJSON(w, r, &req) {
		return
	}
	v := "0"
	if req.Enabled {
		v = "1"
	}
	if err := s.DB.PutSetting("lib_auto_update", v); err != nil {
		writeErr(w, 500, "保存失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]interface{}{"ok": true, "enabled": req.Enabled})
}
