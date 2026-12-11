package dpi

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	_ "embed"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 外部识别库：从用户粘贴的链接（GitHub 仓库 / raw 文本）下载域名清单，
// 解析为「域名 → 应用」条目存入 dpi.db，原始文件放在 DATA_DIR/libraries/<id>/。

const (
	maxLibBytes   = 512 << 20 // 单次下载上限（保留内存保护）
	maxLibFile    = 32 << 20  // 仓库中单个文件上限
	maxLibTotal   = 512 << 20 // 单次解压出的文本总量预算
	maxLibEntries = 3_000_000 // 单个识别库条目上限（hagezi 全量约 110 万，留足余量，避免被截断）
	maxLibFiles   = 5000
)

// blackmatrix7 仓库映射到 ROS-DPI 应用的清单来自 ros-dpi 项目的 bm7_map.yaml。
// 只取映射表列出的 Clash 列表，避免把 Advertising / China / 公司级大杂烩整仓吞进来。
//
//go:embed assets/bm7_map.yaml
var bm7MapYAML []byte

type bm7App struct {
	ID       string
	Name     string
	Category string
}

var (
	bm7Once sync.Once
	bm7Map  map[string]bm7App
)

var (
	bm7CategoryRe = regexp.MustCompile(`category:\s*([^,}]+)`)
	bm7NameRe     = regexp.MustCompile(`name:\s*"([^"]*)"`)
	bm7ListsRe    = regexp.MustCompile(`lists:\s*\[([^\]]*)\]`)
)

func loadBm7Map() map[string]bm7App {
	bm7Once.Do(func() {
		bm7Map = map[string]bm7App{}
		section := ""
		for _, line := range strings.Split(string(bm7MapYAML), "\n") {
			trim := strings.TrimSpace(line)
			if trim == "" || strings.HasPrefix(trim, "#") {
				continue
			}
			if !strings.HasPrefix(line, " ") && strings.HasSuffix(trim, ":") {
				section = strings.TrimSuffix(trim, ":")
				continue
			}
			if !strings.HasPrefix(line, "  ") {
				continue
			}
			switch section {
			case "extend":
				parts := strings.SplitN(trim, ":", 2)
				if len(parts) != 2 {
					continue
				}
				key := strings.Trim(strings.TrimSpace(parts[0]), `"'`)
				id := strings.Trim(strings.TrimSpace(parts[1]), `"'`)
				if key != "" && id != "" {
					bm7Map[key] = bm7App{ID: id}
				}
			case "apps":
				idx := strings.Index(trim, ":")
				if idx < 0 {
					continue
				}
				id := strings.Trim(strings.TrimSpace(trim[:idx]), `"'`)
				body := trim[idx+1:]
				app := bm7App{ID: id}
				if m := bm7CategoryRe.FindStringSubmatch(body); len(m) == 2 {
					app.Category = strings.TrimSpace(m[1])
				}
				if m := bm7NameRe.FindStringSubmatch(body); len(m) == 2 {
					app.Name = strings.TrimSpace(m[1])
				}
				m := bm7ListsRe.FindStringSubmatch(body)
				if len(m) != 2 {
					continue
				}
				for _, raw := range strings.Split(m[1], ",") {
					key := strings.Trim(strings.TrimSpace(raw), `"'`)
					if key != "" {
						bm7Map[key] = app
					}
				}
			}
		}
	})
	return bm7Map
}

func bm7AppForList(name string) (bm7App, bool) {
	a, ok := loadBm7Map()[name]
	return a, ok
}

func isGitHubRepo(raw, owner, repo string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host != "github.com" && host != "www.github.com" {
		return false
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	return len(parts) >= 2 && strings.EqualFold(parts[0], owner) &&
		strings.EqualFold(strings.TrimSuffix(parts[1], ".git"), repo)
}

// isBm7SourceURL 判断是否是 blackmatrix7/ios_rule_script 仓库。
func isBm7SourceURL(raw string) bool {
	return isGitHubRepo(raw, "blackmatrix7", "ios_rule_script")
}

// isV2flySourceURL 判断是否是 v2fly/domain-list-community 仓库。
// 内置 apps_v2fly.yaml 已使用 v2_ 前缀 ID，用户再添加同一仓库时按前缀合并，避免重复计数。
func isV2flySourceURL(raw string) bool {
	return isGitHubRepo(raw, "v2fly", "domain-list-community")
}

func isUt1SourceURL(raw string) bool {
	return isGitHubRepo(raw, "olbat", "ut1-blacklists")
}

func isHageziSourceURL(raw string) bool {
	return isGitHubRepo(raw, "hagezi", "dns-blocklists")
}

// ros-dpi 只使用下列固定列表，避免整仓 wildcard / blacklists 里未归类的超大清单进入统计。
var hageziLists = map[string]bool{
	"native.xiaomi": true, "native.huawei": true, "native.oppo-realme": true,
	"native.vivo": true, "native.samsung": true, "native.apple": true,
	"native.amazon": true, "native.tiktok": true, "native.lgwebos": true,
	"native.roku": true, "native.winoffice": true,
	"nsfw": true, "gambling.medium": true, "doh-vpn-proxy-bypass": true,
	"social": true, "light": true,
}

var ut1Lists = map[string]bool{
	"jobsearch": true, "gambling": true, "mixed_adult": true, "lingerie": true,
	"bank": true, "financial": true, "bitcoin": true, "webmail": true, "chat": true,
	"remote-control": true, "ai": true, "doh": true, "vpn": true, "update": true,
	"filehosting": true, "download": true, "warez": true, "audio-video": true,
	"radio": true, "manga": true, "games": true, "educational_games": true,
	"social_networks": true, "forums": true, "dating": true, "blog": true,
	"press": true, "sports": true, "celebrity": true, "shopping": true,
	"publicite": true, "cryptojacking": true,
}

func filterHageziFiles(files []libFile) []libFile {
	out := make([]libFile, 0, len(hageziLists))
	seen := map[string]bool{}
	for _, f := range files {
		list := strings.TrimSuffix(path.Base(f.Path), "-onlydomains.txt")
		if !hageziLists[list] || seen[list] {
			continue
		}
		seen[list] = true
		out = append(out, libFile{Name: list, Path: f.Path, Data: f.Data})
	}
	return out
}

func filterUt1Files(files []libFile) []libFile {
	out := make([]libFile, 0, len(ut1Lists))
	seen := map[string]bool{}
	for _, f := range files {
		list := path.Base(path.Dir(f.Path))
		if !ut1Lists[list] || seen[list] {
			continue
		}
		seen[list] = true
		out = append(out, libFile{Name: list, Path: f.Path, Data: f.Data})
	}
	return out
}

type libParseOpts struct {
	bm7    bool
	v2fly  bool
	ut1    bool
	hagezi bool
}

// filterBm7Files 只保留 bm7_map.yaml 映射过的 <List>.list，应用 ID/名称按映射表覆盖。
func filterBm7Files(files []libFile) []libFile {
	m := loadBm7Map()
	seen := map[string]bool{}
	out := make([]libFile, 0, len(files))
	for _, f := range files {
		base := path.Base(f.Name)
		if !strings.HasSuffix(strings.ToLower(base), ".list") {
			continue
		}
		key := strings.TrimSuffix(base, path.Ext(base))
		if _, ok := m[key]; !ok || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, libFile{Name: key, Path: f.Path, Data: f.Data})
	}
	return out
}

type libFile struct {
	Name string // 文件名（用于兼容旧逻辑）
	Path string // 仓库内相对路径，UT1/Hagezi 需要按目录区分应用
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

// githubRepoRef 解析 GitHub 仓库地址；返回 owner/repo、分支与目录过滤前缀。
// /tree/<branch>/<subpath> 里只有 <branch> 是分支名，其余是目录路径——之前把整段当分支导致 codeload 下载失败。
func githubRepoRef(u *url.URL) (owner, repo, branch, subpath string, ok bool) {
	host := strings.ToLower(u.Hostname())
	if host != "github.com" && host != "www.github.com" {
		return "", "", "", "", false
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) < 2 {
		return "", "", "", "", false
	}
	owner, repo = parts[0], strings.TrimSuffix(parts[1], ".git")
	if len(parts) >= 4 && parts[2] == "tree" {
		branch = parts[3] // 分支名可能含斜杠，但这里按段取第一段的常见形式处理
		if len(parts) >= 5 {
			subpath = strings.Join(parts[4:], "/") + "/" // 目录过滤前缀
		}
	}
	return owner, repo, branch, subpath, owner != "" && repo != ""
}

// libDownload 下载链接内容：GitHub 仓库 → codeload 压缩包（main / master 回退），其它 → 单文件
func libDownload(rawURL string) (files []libFile, artifactName string, artifact []byte, err error) {
	u, perr := url.Parse(rawURL)
	if perr != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, "", nil, fmt.Errorf("链接需要以 http:// 或 https:// 开头")
	}
	if owner, repo, branch, subpath, ok := githubRepoRef(u); ok {
		if subpath == "" && isBm7SourceURL(rawURL) {
			subpath = "rule/Clash/"
		}
		refs := []string{branch}
		if branch == "" {
			refs = []string{"main", "master"}
		} else {
			// 目录链接拿到的分支名若不对（例如含斜杠的分支），再回退 main/master
			refs = append(refs, "main", "master")
		}
		var lastErr error
		for _, ref := range refs {
			if ref == "" {
				continue
			}
			tarURL := fmt.Sprintf("https://codeload.github.com/%s/%s/tar.gz/refs/heads/%s", owner, repo, ref)
			data, ferr := libFetch(tarURL)
			if ferr != nil {
				lastErr = ferr
				continue
			}
			files, err = extractTarGz(data, subpath)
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
	return []libFile{{Name: base, Path: base, Data: data}}, libSanitizeName(base), data, nil
}

func extractTarGz(data []byte, subpath string) ([]libFile, error) {
	gz, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("解压失败：%v", err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var out []libFile
	var total int64
	// subpath 形如 "wildcard/"，只取该目录下的清单文件；tar 顶层是 "<repo>-<ref>/" 前缀
	subpath = strings.TrimPrefix(strings.ReplaceAll(subpath, "\\", "/"), "/")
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
		full := strings.ReplaceAll(h.Name, "\\", "/")
		rel := full
		if idx := strings.IndexByte(full, '/'); idx >= 0 {
			rel = full[idx+1:] // 去掉顶层仓库目录
		}
		if subpath != "" && !strings.HasPrefix(rel, subpath) {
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
		out = append(out, libFile{Name: name, Path: rel, Data: buf})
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
	CIDRs    []string
	ASNs     []uint32
}

// libParseRosDIYL 解析原版 ROS-DPI 规则库 YAML（apps.yaml / apps_v2fly.yaml 聚合格式）：
// apps: 新应用（id/name/category/domains/full/cidrs/asns…），extend: 给已有应用补充域名。
// 取域名（domains 后缀、full 精确）、cidrs（目的 IP 段）与 asns（ASN 号→应用，按 domain/cidr/asn 条目分别入库）；
// ports/protos 暂忽略。
func libParseRosDIYL(data []byte, limit int) []rosLibApp {
	var items []rosLibApp
	seen := map[string]bool{}
	seenCIDR := map[string]bool{}
	seenASN := map[uint32]bool{}
	total := 0
	section := ""
	var cur *rosLibApp

	flushCur := func() {
		if cur != nil && (cur.ID != "" || len(cur.Domains) > 0 || len(cur.CIDRs) > 0 || len(cur.ASNs) > 0) {
			items = append(items, *cur)
		}
		cur = nil
	}

	// 跨行的 flow 列表（domains: [a, b,\n c]）
	pendingKey := ""
	var pending strings.Builder
	pendingDepth := 0
	collecting := false

	addList := func(key, val string) {
		if cur == nil {
			return
		}
		if key == "domains" || key == "full" {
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
			return
		}
		if key == "cidrs" {
			for _, part := range libSplitFlow(val) {
				s := strings.Trim(strings.TrimSpace(part), "'\"")
				p, err := netip.ParsePrefix(s)
				if err != nil || seenCIDR[s] {
					continue
				}
				seenCIDR[s] = true
				cur.CIDRs = append(cur.CIDRs, p.Masked().String())
				total++
			}
			return
		}
		if key == "asns" {
			for _, part := range libSplitFlow(val) {
				s := strings.Trim(strings.TrimSpace(part), "'\"")
				n, err := strconv.ParseUint(s, 10, 32)
				if err != nil || n == 0 || seenASN[uint32(n)] {
					continue
				}
				seenASN[uint32(n)] = true
				cur.ASNs = append(cur.ASNs, uint32(n))
				total++
			}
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
			addList(key, val)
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
				addList(pendingKey, pending.String())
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
func (s *Service) parseLibFiles(files []libFile, opts libParseOpts) ([]LibEntry, string, error) {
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
				if id == "" || (len(it.Domains) == 0 && len(it.CIDRs) == 0 && len(it.ASNs) == 0) {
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
					key := "domain|" + id + "|" + d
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
				for _, c := range it.CIDRs {
					if len(entries) >= maxLibEntries {
						break
					}
					key := "cidr|" + c
					if seen[key] {
						continue
					}
					seen[key] = true
					entries = append(entries, LibEntry{AppID: id, AppName: name, Category: category, Kind: "cidr", Pattern: c})
					added++
				}
				for _, n := range it.ASNs {
					if len(entries) >= maxLibEntries {
						break
					}
					pat := strconv.FormatUint(uint64(n), 10)
					key := "asn|" + pat
					if seen[key] {
						continue
					}
					seen[key] = true
					entries = append(entries, LibEntry{AppID: id, AppName: name, Category: category, Kind: "asn", Pattern: pat})
					added++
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
		if opts.bm7 {
			if a, ok := bm7AppForList(name); ok {
				appID = a.ID
				if a.Name != "" {
					name = a.Name
				}
				if a.Category != "" {
					category = a.Category
				}
			}
		} else if opts.v2fly {
			prefixed := "v2_" + appID
			if _, ok := cl.apps[prefixed]; ok {
				appID = prefixed
			} else if _, ok := cl.apps[appID]; !ok {
				appID = prefixed
			}
		} else if opts.ut1 {
			list := libDisplayName(f.Name)
			if f.Path != "" {
				if dir := path.Base(path.Dir(f.Path)); dir != "" && dir != "." && dir != "/" {
					list = dir
				}
			}
			appID = libSanitizeName("ut1_" + list)
			name = list
		} else if opts.hagezi {
			list := strings.TrimSuffix(libDisplayName(f.Name), "-onlydomains")
			appID = libSanitizeName("hagezi_" + list)
			name = list
		}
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
		return s.syncUploadedLib(*row)
	}
	files, artifactName, artifact, err := libDownload(row.URL)
	if err != nil {
		_ = s.DB.SetLibSourceError(id, err.Error())
		return err
	}
	opts := libParseOpts{
		bm7:    isBm7SourceURL(row.URL),
		v2fly:  isV2flySourceURL(row.URL),
		ut1:    isUt1SourceURL(row.URL),
		hagezi: isHageziSourceURL(row.URL),
	}
	if opts.bm7 {
		files = filterBm7Files(files)
	} else if opts.hagezi {
		files = filterHageziFiles(files)
	} else if opts.ut1 {
		files = filterUt1Files(files)
	}
	entries, fmtStr, err := s.parseLibFiles(files, opts)
	if err != nil {
		_ = s.DB.SetLibSourceError(id, err.Error())
		return err
	}
	dir := filepath.Join(s.DataDir, "libraries", libSourceSlug(*row))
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
func (s *Service) syncUploadedLib(row LibSource) error {
	id := row.ID
	dir := filepath.Join(s.DataDir, "libraries", libSourceSlug(row))
	items, err := os.ReadDir(dir)
	if err != nil {
		msg := fmt.Sprintf("本地源文件目录不存在：data/libraries/%s/", libSourceSlug(row))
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
		files = append(files, libFile{Name: it.Name(), Path: it.Name(), Data: data})
		size += int64(len(data))
	}
	if len(files) == 0 {
		msg := fmt.Sprintf("本地源文件已删除：data/libraries/%s/", libSourceSlug(row))
		_ = s.DB.SetLibSourceError(id, msg)
		return fmt.Errorf("%s", msg)
	}
	entries, fmtStr, err := s.parseLibFiles(files, libParseOpts{})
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

func (s *Service) removeLibDir(row LibSource) {
	_ = os.RemoveAll(filepath.Join(s.DataDir, "libraries", libSourceSlug(row)))
	// 兼容清理旧的数字目录
	_ = os.RemoveAll(filepath.Join(s.DataDir, "libraries", fmt.Sprintf("%d", row.ID)))
}

// kickReclassToday 识别库变化后异步重算今天的历史归类。
// 重算（以及此前的删库 / 替换条目）会留下空闲页，完成后请求一次数据库压缩，
// 让删库后文件大小能及时回落，而不必等下一轮每小时清理。
func (s *Service) kickReclassToday() {
	go func() {
		day := s.TU.DayBucket(time.Now().Unix())
		_, _ = s.Reclassify(nil, 0, day)
		if s.compactReq != nil {
			select {
			case s.compactReq <- struct{}{}:
			default: // 已有待处理请求，合并
			}
		}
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

// LibCheckResult 一次识别库检查的结果，供 UI 明确反馈"有没有更新"。
type LibCheckResult struct {
	Checked    int              `json:"checked"`    // 本次实际检查（下载/重读）的库数
	Updated    int              `json:"updated"`    // 内容有变化的库数（条目数或字节数改变）
	Failed     int              `json:"failed"`     // 下载/解析失败的库数
	Skipped    int              `json:"skipped"`    // 因未到更新间隔而跳过的库数
	EntryDelta int              `json:"entryDelta"` // 规则条目净变化（正=新增）
	Details    []LibCheckDetail `json:"details"`
}

// LibCheckDetail 单个库的检查结果。
type LibCheckDetail struct {
	Name       string `json:"name"`
	Status     string `json:"status"` // updated / unchanged / failed / skipped
	EntryDelta int    `json:"entryDelta"`
	Err        string `json:"err,omitempty"`
}

// libAutoCheck 按各库的更新间隔检查启用的识别库；force 忽略间隔全部重下。
// 返回本次检查的结构化结果；定时调用可忽略返回值。
func (s *Service) libAutoCheck(force bool) LibCheckResult {
	res := LibCheckResult{Details: []LibCheckDetail{}}
	if !force && s.settingOr("lib_auto_update", "1") != "1" {
		return res
	}
	list, err := s.DB.ListLibSources()
	if err != nil {
		return res
	}
	changed := false
	now := time.Now().Unix()
	for _, row := range list {
		if !row.Enabled {
			continue
		}
		if !force && now-row.Updated < int64(libInterval(row.URL)/time.Second) {
			res.Skipped++
			res.Details = append(res.Details, LibCheckDetail{Name: row.Name, Status: "skipped"})
			continue
		}
		res.Checked++
		beforeEntries, beforeBytes := row.Entries, row.Bytes
		if err := s.syncLibSource(row.ID); err != nil {
			res.Failed++
			res.Details = append(res.Details, LibCheckDetail{Name: row.Name, Status: "failed", Err: err.Error()})
			continue
		}
		after := beforeEntries
		afterBytes := beforeBytes
		if nr, e := s.DB.GetLibSource(row.ID); e == nil {
			after, afterBytes = nr.Entries, nr.Bytes
		}
		delta := after - beforeEntries
		if delta != 0 || afterBytes != beforeBytes {
			res.Updated++
			res.EntryDelta += delta
			res.Details = append(res.Details, LibCheckDetail{Name: row.Name, Status: "updated", EntryDelta: delta})
			changed = true
		} else {
			res.Details = append(res.Details, LibCheckDetail{Name: row.Name, Status: "unchanged"})
		}
	}
	if changed {
		_ = s.ReloadClassifier()
		s.kickReclassToday()
	}
	return res
}
