package dpi

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

// 外部识别库：从用户粘贴的链接（GitHub 仓库 / raw 文本）下载域名清单，
// 解析为「域名 → 应用」条目存入 dpi.db，原始文件放在 DATA_DIR/libraries/<id>/。

const (
	maxLibBytes   = 256 << 20 // 单次下载上限（原 64MB；调大后基本不受限，保留内存保护）
	maxLibFile    = 16 << 20  // 仓库中单个文件上限
	maxLibTotal   = 128 << 20 // 单次解压出的文本总量预算
	maxLibEntries = 400_000   // 单个识别库条目上限
	maxLibFiles   = 2000
)

type libFile struct {
	Name string
	Data []byte
}

var libHTTP = &http.Client{Timeout: 300 * time.Second}

func libFetch(rawURL string) ([]byte, error) {
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ros-center-dpi/1.0")
	resp, err := libHTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("下载失败：%v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("下载失败：HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxLibBytes+1))
	if err != nil {
		return nil, fmt.Errorf("读取失败：%v", err)
	}
	if len(data) > maxLibBytes {
		return nil, fmt.Errorf("文件超过 %d MB 上限", maxLibBytes>>20)
	}
	return data, nil
}

// githubRepoRef 解析 GitHub 仓库地址；返回 owner/repo 与可选分支
func githubRepoRef(u *url.URL) (owner, repo, branch string, ok bool) {
	host := strings.ToLower(u.Hostname())
	if host != "github.com" && host != "www.github.com" {
		return "", "", "", false
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) < 2 {
		return "", "", "", false
	}
	owner, repo = parts[0], strings.TrimSuffix(parts[1], ".git")
	if len(parts) >= 4 && parts[2] == "tree" {
		branch = strings.Join(parts[3:], "/")
	}
	return owner, repo, branch, owner != "" && repo != ""
}

// libDownload 下载链接内容：GitHub 仓库 → codeload 压缩包（main / master 回退），其它 → 单文件
func libDownload(rawURL string) (files []libFile, artifactName string, artifact []byte, err error) {
	u, perr := url.Parse(rawURL)
	if perr != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, "", nil, fmt.Errorf("链接需要以 http:// 或 https:// 开头")
	}
	if owner, repo, branch, ok := githubRepoRef(u); ok {
		refs := []string{branch}
		if branch == "" {
			refs = []string{"main", "master"}
		}
		var lastErr error
		for _, ref := range refs {
			tarURL := fmt.Sprintf("https://codeload.github.com/%s/%s/tar.gz/refs/heads/%s", owner, repo, ref)
			data, ferr := libFetch(tarURL)
			if ferr != nil {
				lastErr = ferr
				continue
			}
			files, err = extractTarGz(data)
			if err != nil {
				lastErr = err
				continue
			}
			return files, "source.tar.gz", data, nil
		}
		return nil, "", nil, lastErr
	}
	data, err := libFetch(rawURL)
	if err != nil {
		return nil, "", nil, err
	}
	base := path.Base(strings.TrimRight(u.Path, "/"))
	if base == "" || base == "." || base == "/" {
		base = u.Hostname()
	}
	return []libFile{{Name: base, Data: data}}, libSanitizeName(base), data, nil
}

func extractTarGz(data []byte) ([]libFile, error) {
	gz, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("解压失败：%v", err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var out []libFile
	var total int64
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("解压失败：%v", err)
		}
		if h.Typeflag != tar.TypeReg || h.Size <= 0 || h.Size > maxLibFile {
			continue
		}
		name := path.Base(h.Name)
		if libSkipFile(name) {
			continue
		}
		buf, err := io.ReadAll(io.LimitReader(tr, maxLibFile+1))
		if err != nil || len(buf) == 0 || len(buf) > maxLibFile {
			continue
		}
		total += int64(len(buf))
		if total > maxLibTotal {
			break
		}
		out = append(out, libFile{Name: name, Data: buf})
		if len(out) >= maxLibFiles {
			break
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("压缩包里没有可用的域名清单")
	}
	return out, nil
}

// libSkipFile 过滤仓库里的非清单文件
func libSkipFile(name string) bool {
	lower := strings.ToLower(name)
	if strings.HasPrefix(lower, ".") {
		return true
	}
	if strings.HasPrefix(lower, "readme") || strings.HasPrefix(lower, "license") ||
		strings.HasPrefix(lower, "changelog") || strings.HasPrefix(lower, "contributing") {
		return true
	}
	ext := strings.ToLower(path.Ext(lower))
	switch ext {
	case "", ".conf", ".txt", ".list", ".dat", ".domains", ".yaml", ".yml":
		return false
	}
	return true
}

// libSniffFormat 识别文件格式
func libSniffFormat(data []byte) string {
	sample := data
	if len(sample) > 256<<10 {
		sample = sample[:256<<10]
	}
	for _, line := range strings.Split(string(sample), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if line == "apps:" || line == "extend:" || line == "groups:" || line == "categories:" || line == "asn_kinds:" {
			return "rosdpi"
		}
		if line == "payload:" || strings.HasPrefix(line, "- ") {
			return "clash"
		}
		if strings.HasPrefix(line, "server=/") || strings.HasPrefix(line, "address=/") {
			return "dnsmasq"
		}
		if strings.HasPrefix(line, "domain:") || strings.HasPrefix(line, "full:") || strings.HasPrefix(line, "include:") {
			return "v2fly"
		}
		if libRuleLine(line) != "" {
			return "clash"
		}
		break
	}
	if bytes.Contains(sample, []byte("\nserver=/")) || bytes.Contains(sample, []byte("\naddress=/")) {
		return "dnsmasq"
	}
	if bytes.Contains(sample, []byte("\ndomain:")) || bytes.Contains(sample, []byte("\nfull:")) {
		return "v2fly"
	}
	if bytes.Contains(sample, []byte("\n- DOMAIN")) || bytes.Contains(sample, []byte("\n- IP-CIDR")) ||
		bytes.Contains(sample, []byte("\nDOMAIN-SUFFIX,")) {
		return "clash"
	}
	return "plain"
}

var clashRulePrefixes = []string{"DOMAIN-SUFFIX", "DOMAIN-KEYWORD", "DOMAIN-REGEX", "DOMAIN-WILDCARD", "DOMAIN", "IP-CIDR6", "IP-CIDR", "IP6-CIDR", "SRC-IP-CIDR", "PROCESS-NAME", "URL-REGEX", "GEOIP"}

// libRuleLine 解析 Clash / Surge / QuantumultX 风格规则行，返回域名（非域名规则返回空）
func libRuleLine(line string) (domain string) {
	line = strings.TrimSpace(line)
	line = strings.TrimPrefix(line, "- ")
	line = strings.Trim(line, "'\"")
	if line == "" {
		return ""
	}
	for _, p := range clashRulePrefixes {
		if !strings.HasPrefix(line, p) {
			continue
		}
		rest := line[len(p):]
		rest = strings.TrimLeft(rest, ",: ")
		rest = strings.Trim(rest, "'\"")
		if i := strings.IndexAny(rest, ",'\""); i >= 0 {
			rest = rest[:i]
		}
		rest = strings.TrimSpace(rest)
		if p != "DOMAIN" && p != "DOMAIN-SUFFIX" {
			return ""
		}
		if strings.Contains(rest, "*") && p == "DOMAIN" {
			return ""
		}
		return rest
	}
	return ""
}

// libParseLines 解析文本为域名列表（按格式）；limit 为本文件最多需要的条数
func libParseLines(fmtStr string, data []byte, limit int) []string {
	var out []string
	seen := map[string]bool{}
	add := func(d string) {
		d = strings.Trim(strings.ToLower(strings.TrimSpace(d)), ".")
		d = strings.TrimPrefix(d, "+.")
		if d == "" || len(d) > 255 || seen[d] || !domainRuleRe.MatchString(d) {
			return
		}
		seen[d] = true
		out = append(out, d)
	}
	for _, raw := range strings.Split(string(data), "\n") {
		if limit > 0 && len(out) >= limit {
			break
		}
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//") || strings.HasPrefix(line, ";") ||
			line == "payload:" || strings.HasPrefix(line, "payload:") || strings.HasPrefix(line, "rules:") {
			continue
		}
		// Clash / Surge / QuantumultX 规则行优先（跨格式文件也适用）
		if d := libRuleLine(line); d != "" {
			add(d)
			continue
		}
		switch fmtStr {
		case "dnsmasq":
			var rest string
			if i := strings.Index(line, "server=/"); i >= 0 {
				rest = line[i+len("server=/"):]
			} else if i := strings.Index(line, "address=/"); i >= 0 {
				rest = line[i+len("address=/"):]
			} else {
				continue
			}
			if j := strings.IndexByte(rest, '/'); j >= 0 {
				add(rest[:j])
			}
		case "v2fly":
			tok := strings.Fields(line)[0]
			if i := strings.IndexByte(tok, '#'); i >= 0 {
				tok = tok[:i]
			}
			switch {
			case strings.HasPrefix(tok, "domain:"):
				add(strings.TrimPrefix(tok, "domain:"))
			case strings.HasPrefix(tok, "full:"):
				add(strings.TrimPrefix(tok, "full:"))
			}
		case "clash":
			// 规则行已在上方统一处理，剩余行忽略
		default:
			if i := strings.Index(line, " #"); i >= 0 {
				line = line[:i]
			}
			tok := strings.Fields(line)[0]
			if strings.Contains(tok, "*") || strings.Contains(tok, "/") || strings.Contains(tok, ",") {
				continue
			}
			add(tok)
		}
	}
	return out
}

// rosLibApp 聚合格式规则库中的一条应用记录
type rosLibApp struct {
	ID       string
	Name     string
	Category string
	Domains  []string
}

// libParseRosDIYL 解析原版 ROS-DPI 规则库 YAML（apps.yaml / apps_v2fly.yaml 聚合格式）：
// apps: 新应用（id/name/category/domains/full…），extend: 给已有应用补充域名。
// 只取域名（domains 后缀、full 精确，均按域名条目处理），cidrs/ports/asns 等忽略。
func libParseRosDIYL(data []byte, limit int) []rosLibApp {
	var items []rosLibApp
	seen := map[string]bool{}
	total := 0
	section := ""
	var cur *rosLibApp

	flushCur := func() {
		if cur != nil && (cur.ID != "" || len(cur.Domains) > 0) {
			items = append(items, *cur)
		}
		cur = nil
	}

	// 跨行的 flow 列表（domains: [a, b,\n c]）
	pendingKey := ""
	var pending strings.Builder
	pendingDepth := 0
	collecting := false

	addDomains := func(key, val string) {
		if cur == nil || (key != "domains" && key != "full") {
			return
		}
		for _, part := range libSplitFlow(val) {
			d := strings.Trim(strings.ToLower(part), ".")
			d = strings.TrimPrefix(d, "+.")
			if d == "" || len(d) > 255 || seen[d] || !domainRuleRe.MatchString(d) {
				continue
			}
			seen[d] = true
			cur.Domains = append(cur.Domains, d)
			total++
		}
	}

	var addKV func(key, val string)
	addKV = func(key, val string) {
		if cur == nil {
			return
		}
		val = strings.TrimSpace(val)
		if strings.HasPrefix(val, "[") {
			if depth := strings.Count(val, "[") - strings.Count(val, "]"); depth > 0 {
				collecting = true
				pendingKey = key
				pending.Reset()
				pending.WriteString(val)
				pendingDepth = depth
				return
			}
			addDomains(key, val)
			return
		}
		val = libUnquoteScalar(val)
		switch key {
		case "id", "extend":
			if cur.ID == "" {
				cur.ID = strings.ToLower(val)
			}
		case "name":
			if cur.Name == "" {
				cur.Name = val
			}
		case "category":
			if cur.Category == "" {
				cur.Category = val
			}
		}
	}

	// flow map：- {id: x, name: y, domains: [...]}（可能跨多行）
	inMap := false
	var mapBuf strings.Builder
	mapDepth := 0
	parsePairs := func(inner string) {
		inner = strings.TrimSpace(inner)
		inner = strings.TrimPrefix(inner, "{")
		inner = strings.TrimSuffix(inner, "}")
		for _, part := range libSplitTop(inner) {
			if k, v := libSplitKV(part); k != "" {
				addKV(k, v)
			}
		}
	}

	for _, raw := range strings.Split(string(data), "\n") {
		if limit > 0 && total >= limit {
			break
		}
		line := strings.TrimRight(raw, " \t\r")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if collecting {
			pending.WriteString(" ")
			pending.WriteString(trimmed)
			pendingDepth += strings.Count(trimmed, "[") - strings.Count(trimmed, "]")
			if pendingDepth <= 0 {
				addDomains(pendingKey, pending.String())
				collecting = false
				pending.Reset()
				pendingKey = ""
			}
			continue
		}
		if inMap {
			mapBuf.WriteString(" ")
			mapBuf.WriteString(trimmed)
			mapDepth += strings.Count(trimmed, "{") - strings.Count(trimmed, "}")
			if mapDepth <= 0 {
				parsePairs(mapBuf.String())
				inMap = false
				mapBuf.Reset()
			}
			continue
		}
		indented := line != "" && (line[0] == ' ' || line[0] == '\t')
		if !indented && strings.HasSuffix(trimmed, ":") {
			flushCur()
			section = strings.TrimSuffix(trimmed, ":")
			continue
		}
		if section != "apps" && section != "extend" {
			continue
		}
		if strings.HasPrefix(trimmed, "- ") || trimmed == "-" {
			flushCur()
			cur = &rosLibApp{}
			rest := strings.TrimSpace(strings.TrimPrefix(trimmed, "-"))
			if rest == "" {
				continue
			}
			if strings.HasPrefix(rest, "{") {
				if mapDepth = strings.Count(rest, "{") - strings.Count(rest, "}"); mapDepth > 0 {
					inMap = true
					mapBuf.Reset()
					mapBuf.WriteString(rest)
				} else {
					parsePairs(rest)
				}
			} else if k, v := libSplitKV(rest); k != "" {
				addKV(k, v)
			}
			continue
		}
		if cur != nil {
			if k, v := libSplitKV(trimmed); k != "" {
				addKV(k, v)
			}
		}
	}
	flushCur()

	// extend 段在前、apps 段在后：用 apps 段的名字/分类补全 extend 目标
	meta := map[string][2]string{}
	for _, it := range items {
		if it.ID != "" && (it.Name != "" || it.Category != "") && meta[it.ID][0] == "" && meta[it.ID][1] == "" {
			meta[it.ID] = [2]string{it.Name, it.Category}
		}
	}
	for i := range items {
		if items[i].Name == "" {
			if m, ok := meta[items[i].ID]; ok {
				items[i].Name = m[0]
				if items[i].Category == "" {
					items[i].Category = m[1]
				}
			}
		}
	}
	return items
}

// libSplitFlow 拆分 flow 列表 "[a, b, c]"
func libSplitFlow(s string) []string {
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "[")
	s = strings.TrimSuffix(s, "]")
	var out []string
	for _, p := range strings.Split(s, ",") {
		p = strings.Trim(strings.TrimSpace(p), `'"`)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

// libSplitTop 按顶层逗号拆分（忽略 [] 内的逗号）
func libSplitTop(s string) []string {
	var out []string
	depth, start := 0, 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '[':
			depth++
		case ']':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				out = append(out, s[start:i])
				start = i + 1
			}
		}
	}
	out = append(out, s[start:])
	return out
}

// libSplitKV 拆分 "key: value"；key 必须是单个 token
func libSplitKV(s string) (string, string) {
	i := strings.IndexByte(s, ':')
	if i <= 0 {
		return "", ""
	}
	k := strings.TrimSpace(s[:i])
	v := strings.TrimSpace(s[i+1:])
	if k == "" || strings.ContainsAny(k, " \t") {
		return "", ""
	}
	return strings.ToLower(k), v
}

// libUnquoteScalar 去掉标量两端引号
func libUnquoteScalar(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && (s[0] == '"' || s[0] == '\'') && s[len(s)-1] == s[0] {
		return s[1 : len(s)-1]
	}
	return s
}

// libSanitizeName 文件名 → 安全的应用 ID
func libSanitizeName(base string) string {
	s := strings.TrimSuffix(base, path.Ext(base))
	var b strings.Builder
	prevU := false
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevU = false
		} else if !prevU {
			b.WriteByte('_')
			prevU = true
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		out = "lib_app"
	}
	if len(out) > 48 {
		out = strings.TrimRight(out[:48], "_")
	}
	return out
}

func libDisplayName(base string) string {
	name := strings.TrimSuffix(base, path.Ext(base))
	if name == "" {
		name = base
	}
	r := []rune(name)
	if len(r) > 40 {
		name = string(r[:40])
	}
	return name
}

// parseLibFiles 把下载的文件解析为条目；应用名优先复用内置应用的名称与分类
func (s *Service) parseLibFiles(files []libFile) ([]LibEntry, string, error) {
	cl := s.Classifier()
	var entries []LibEntry
	seen := map[string]bool{}
	fmtCount := map[string]int{}
	for _, f := range files {
		fmtStr := libSniffFormat(f.Data)
		if fmtStr == "rosdpi" {
			added := 0
			for _, it := range libParseRosDIYL(f.Data, maxLibEntries-len(entries)) {
				id := strings.ToLower(strings.TrimSpace(it.ID))
				if !appIDRe.MatchString(id) {
					id = libSanitizeName(id)
				}
				if id == "" || len(it.Domains) == 0 {
					continue
				}
				name := strings.TrimSpace(it.Name)
				if name == "" {
					name = id
				}
				category := strings.TrimSpace(it.Category)
				if a, ok := cl.apps[id]; ok && !a.Custom && !a.Lib && id != unknownApp {
					name, category = a.Name, a.Category
				}
				if category == "" {
					category = "site"
				}
				for _, d := range it.Domains {
					key := id + "|" + d
					if seen[key] {
						continue
					}
					seen[key] = true
					entries = append(entries, LibEntry{AppID: id, AppName: name, Category: category, Kind: "domain", Pattern: d})
					added++
					if len(entries) >= maxLibEntries {
						break
					}
				}
				if len(entries) >= maxLibEntries {
					break
				}
			}
			if added > 0 {
				fmtCount["rosdpi"]++
			}
			continue
		}
		domains := libParseLines(fmtStr, f.Data, maxLibEntries-len(entries))
		if len(domains) == 0 {
			continue
		}
		fmtCount[fmtStr]++
		appID := libSanitizeName(f.Name)
		name := libDisplayName(f.Name)
		category := "site"
		if a, ok := cl.apps[appID]; ok && !a.Custom && !a.Lib && appID != unknownApp {
			name, category = a.Name, a.Category
		}
		for _, d := range domains {
			key := appID + "|" + d
			if seen[key] {
				continue
			}
			seen[key] = true
			entries = append(entries, LibEntry{AppID: appID, AppName: name, Category: category, Kind: "domain", Pattern: d})
			if len(entries) >= maxLibEntries {
				break
			}
		}
		if len(entries) >= maxLibEntries {
			break
		}
	}
	if len(entries) == 0 {
		return nil, "", fmt.Errorf("未能从内容中解析出域名（支持 v2fly / Clash·Surge / dnsmasq / 纯域名列表 / ROS-DPI 规则库 apps.yaml）")
	}
	var parts []string
	for _, k := range []string{"rosdpi", "v2fly", "clash", "dnsmasq", "plain"} {
		if n := fmtCount[k]; n > 0 {
			label := map[string]string{"rosdpi": "ROS-DPI 规则库", "v2fly": "v2fly", "clash": "Clash", "dnsmasq": "dnsmasq", "plain": "纯域名"}[k]
			parts = append(parts, fmt.Sprintf("%s ×%d", label, n))
		}
	}
	return entries, strings.Join(parts, " · "), nil
}

// syncLibSource 下载并替换一个识别库的全部条目；失败时记录错误并保留旧条目
func (s *Service) syncLibSource(id int64) error {
	row, err := s.DB.GetLibSource(id)
	if err != nil {
		return fmt.Errorf("识别库不存在")
	}
	// 本地上传的库不从网络下载；重新检查时直接重读宿主机上的源文件。
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(row.URL)), "upload://") {
		return s.syncUploadedLib(id)
	}
	files, artifactName, artifact, err := libDownload(row.URL)
	if err != nil {
		_ = s.DB.SetLibSourceError(id, err.Error())
		return err
	}
	entries, fmtStr, err := s.parseLibFiles(files)
	if err != nil {
		_ = s.DB.SetLibSourceError(id, err.Error())
		return err
	}
	dir := filepath.Join(s.DataDir, "libraries", fmt.Sprintf("%d", id))
	if err := os.MkdirAll(dir, 0o750); err == nil {
		_ = os.WriteFile(filepath.Join(dir, artifactName), artifact, 0o640)
	}
	if err := s.DB.ReplaceLibEntries(id, fmtStr, entries, int64(len(artifact))); err != nil {
		_ = s.DB.SetLibSourceError(id, "保存失败："+err.Error())
		return err
	}
	return nil
}

// syncUploadedLib 重读本地上传的源文件并替换条目；文件被宿主机删除时保留数据库旧数据并报错。
func (s *Service) syncUploadedLib(id int64) error {
	dir := filepath.Join(s.DataDir, "libraries", fmt.Sprintf("%d", id))
	items, err := os.ReadDir(dir)
	if err != nil {
		msg := fmt.Sprintf("本地源文件目录不存在：data/libraries/%d/", id)
		_ = s.DB.SetLibSourceError(id, msg)
		return fmt.Errorf("%s", msg)
	}
	var files []libFile
	var size int64
	for _, it := range items {
		if it.IsDir() {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, it.Name()))
		if err != nil {
			_ = s.DB.SetLibSourceError(id, err.Error())
			return err
		}
		files = append(files, libFile{Name: it.Name(), Data: data})
		size += int64(len(data))
	}
	if len(files) == 0 {
		msg := fmt.Sprintf("本地源文件已删除：data/libraries/%d/", id)
		_ = s.DB.SetLibSourceError(id, msg)
		return fmt.Errorf("%s", msg)
	}
	entries, fmtStr, err := s.parseLibFiles(files)
	if err != nil {
		_ = s.DB.SetLibSourceError(id, err.Error())
		return err
	}
	if err := s.DB.ReplaceLibEntries(id, fmtStr, entries, size); err != nil {
		_ = s.DB.SetLibSourceError(id, "保存失败："+err.Error())
		return err
	}
	return nil
}

func (s *Service) removeLibDir(id int64) {
	_ = os.RemoveAll(filepath.Join(s.DataDir, "libraries", fmt.Sprintf("%d", id)))
}

// kickReclassToday 识别库变化后异步重算今天的历史归类
func (s *Service) kickReclassToday() {
	go func() {
		day := s.TU.DayBucket(time.Now().Unix())
		_, _ = s.Reclassify(nil, 0, day)
	}()
}

// libAutoLoop 定时检查识别库更新：v2fly 每天、blackmatrix7 每周、其余每天；
// 关掉「自动更新」后只在手动检查时更新；下载 / 解析失败保留旧数据。
func (s *Service) libAutoLoop() {
	defer s.wg.Done()
	select {
	case <-s.stop:
		return
	case <-time.After(3 * time.Minute):
	}
	s.libAutoCheck(false)
	t := time.NewTicker(6 * time.Hour)
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			s.libAutoCheck(false)
		}
	}
}

func libInterval(rawURL string) time.Duration {
	if strings.Contains(strings.ToLower(rawURL), "blackmatrix7") {
		return 7 * 24 * time.Hour
	}
	return 24 * time.Hour
}

// libAutoCheck 按各库的更新间隔检查启用的识别库；force 忽略间隔全部重下。
func (s *Service) libAutoCheck(force bool) {
	if !force && s.settingOr("lib_auto_update", "1") != "1" {
		return
	}
	list, err := s.DB.ListLibSources()
	if err != nil {
		return
	}
	changed := false
	now := time.Now().Unix()
	for _, row := range list {
		if !row.Enabled {
			continue
		}
		if !force && now-row.Updated < int64(libInterval(row.URL)/time.Second) {
			continue
		}
		if err := s.syncLibSource(row.ID); err != nil {
			continue
		}
		changed = true
	}
	if changed {
		_ = s.ReloadClassifier()
		s.kickReclassToday()
	}
}
