package dpi

import (
	_ "embed"
	"encoding/json"
	"net/netip"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode"
)

//go:embed assets/apps.json
var appsJSON []byte

// App 应用信息（group/category 通过 Classifier 查询）
type App struct {
	ID       string
	Name     string
	NameEN   string
	Category string
	Custom   bool
	Lib      bool
}

type GroupInfo struct {
	Name   string `json:"name"`
	NameEN string `json:"name_en"`
}

type CategoryInfo struct {
	Group  string `json:"group"`
	Name   string `json:"name"`
	NameEN string `json:"name_en"`
}

type rawApp struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	NameEN   string   `json:"name_en"`
	Category string   `json:"category"`
	Domains  []string `json:"domains"`
	CIDRs    []string `json:"cidrs"`
	Ports    []string `json:"ports"`
	Protos   []int    `json:"protos"`
	ASNs     []int64  `json:"asns"`
}

type appsFile struct {
	Groups    map[string]GroupInfo    `json:"groups"`
	Categories map[string]CategoryInfo `json:"categories"`
	Apps      []rawApp                `json:"apps"`
	AsnKinds  map[string][]string     `json:"asn_kinds"`
}

// GENERIC_APPS 只说明协议的应用：这些应用下的域名算“未识别”
var genericApps = map[string]bool{"https": true, "quic": true, "http": true, "other": true}

// UNIDENTIFIED_CATEGORIES 只能说明协议或 CDN 厂商的分类，不计入识别率
var unidentifiedCategories = map[string]bool{"unknown": true, "web": true, "tls": true, "network": true, "cdn": true}

const (
	unknownApp  = "other"
	cnNetApp    = "cn_net"
	pcdnApp     = "pcdn_p2p"
	idcApp      = "idc_cloud"
	videoApp    = "gen_video"
	weakPrefix  = "v2_geolocation"
	classifyCap = 200_000
)

// Go RE2 不支持 (?<!dis)play 后行断言：拆成普通匹配 + 手工排除 display。
var videoRe = regexp.MustCompile(`m3u8|^vod|vod\d|video|movie`)

func videoLabel(x string) bool {
	if videoRe.MatchString(x) {
		return true
	}
	for i := 0; ; {
		j := strings.Index(x[i:], "play")
		if j < 0 {
			return false
		}
		pos := i + j
		if pos < 3 || x[pos-3:pos] != "dis" {
			return true
		}
		i = pos + 4
	}
}

type netRule struct {
	prefix netip.Prefix
	app    string
}

type portRule struct {
	proto int
	lo    int
	hi    int
	app   string
}

// CustomRule 自定义识别规则（存 dpi.db custom_rules 表）
type CustomRule struct {
	ID       int64  `json:"id"`
	Kind     string `json:"kind"`
	Pattern  string `json:"pattern"`
	AppID    string `json:"app_id"`
	AppName  string `json:"app_name"`
	Category string `json:"category"`
	Created  int64  `json:"created"`
	Share    *int   `json:"share"`
}

type classifyKey struct {
	ip    string
	proto int
	port  int
	qname string
	cname string
}

// LibEntry 外部识别库（订阅链接下载）里的一条域名归属
type LibEntry struct {
	LibID    int64
	LibName  string
	AppID    string
	AppName  string
	Category string
	Kind     string
	Pattern  string
}

// Classifier 把一条流（远端 IP + 端口 + 域名）识别为应用。
type Classifier struct {
	baseApps  []rawApp
	groups    map[string]GroupInfo
	categories map[string]CategoryInfo

	apps map[string]*App

	// 域名匹配按来源优先级：srcOrder 从高到低（custom / lib:<id>），内置库固定垫底。
	// 同一来源内从最长后缀开始匹配；高优先级来源先命中即生效。
	srcOrder   []string
	srcSuffix  map[string]map[string]string
	appSrcKind map[string]string // 应用定义来源：builtin / custom / lib:<id>
	libName    map[string]string // lib:<id> → 库名称

	nets          []netRule
	ports         []portRule
	protos        map[int]string
	asnApps       map[uint32]string
	asnIDC        map[string]bool
	asnBB         map[string]bool
	asn           *AsnDB

	cacheMu sync.Mutex
	cache   map[classifyKey]string
	cacheN  int64

	kindMu   sync.Mutex
	kindCache map[uint32]string

	labelIdx   map[string]string
	labelCount int
}

func loadAppsAsset() (*appsFile, error) {
	var af appsFile
	if err := json.Unmarshal(appsJSON, &af); err != nil {
		return nil, err
	}
	return &af, nil
}

// NewClassifier 内置应用目录 + 外部识别库 + 自定义规则构建识别器。
// order 为来源优先级（从高到低，含 custom / lib:<id>），内置库固定垫底。
func NewClassifier(custom []CustomRule, libs []LibEntry, asn *AsnDB, order []string, libNames map[string]string) (*Classifier, error) {
	af, err := loadAppsAsset()
	if err != nil {
		return nil, err
	}
	c := &Classifier{
		baseApps: af.Apps, groups: af.Groups, categories: af.Categories,
		asnApps: map[uint32]string{}, asn: asn,
		asnIDC: map[string]bool{}, asnBB: map[string]bool{},
		libName: libNames,
	}
	for _, w := range af.AsnKinds["idc"] {
		c.asnIDC[strings.ToUpper(w)] = true
	}
	for _, w := range af.AsnKinds["broadband"] {
		c.asnBB[strings.ToUpper(w)] = true
	}
	c.loadCustom(custom, libs, order)
	return c, nil
}

func (c *Classifier) loadCustom(custom []CustomRule, libs []LibEntry, order []string) {
	c.apps = map[string]*App{}
	c.srcSuffix = map[string]map[string]string{}
	c.appSrcKind = map[string]string{}
	c.srcOrder = make([]string, 0, len(order)+1)
	c.nets = nil
	c.ports = nil
	c.protos = map[int]string{}
	c.asnApps = map[uint32]string{}
	c.kindCache = map[uint32]string{}

	// 内置应用目录：应用名 / 分类 / 协议 / ASN 词表，域名固定垫底
	builtinDoms := map[string]string{}
	c.srcSuffix["builtin"] = builtinDoms
	for i := range c.baseApps {
		a := &c.baseApps[i]
		for _, n := range a.ASNs {
			if n > 0 && n <= 0xFFFFFFFF {
				if _, ok := c.asnApps[uint32(n)]; !ok {
					c.asnApps[uint32(n)] = a.ID
				}
			}
		}
		nameEN := a.NameEN
		if nameEN == "" {
			nameEN = a.Name
		}
		c.apps[a.ID] = &App{ID: a.ID, Name: a.Name, NameEN: nameEN, Category: a.Category}
		c.appSrcKind[a.ID] = "builtin"
		for _, d := range a.Domains {
			d = strings.Trim(strings.ToLower(d), ".")
			if d != "" {
				if _, ok := builtinDoms[d]; !ok {
					builtinDoms[d] = a.ID
				}
			}
		}
		for _, s := range a.CIDRs {
			if p, err := netip.ParsePrefix(s); err == nil {
				c.nets = append(c.nets, netRule{p.Masked(), a.ID})
			}
		}
		for _, s := range a.Ports {
			if proto, lo, hi, ok := parsePortSpec(s); ok {
				c.ports = append(c.ports, portRule{proto, lo, hi, a.ID})
			}
		}
		for _, p := range a.Protos {
			if _, ok := c.protos[p]; !ok {
				c.protos[p] = a.ID
			}
		}
	}
	c.apps[unknownApp] = &App{ID: unknownApp, Name: "其他", NameEN: "Other", Category: "unknown"}
	c.appSrcKind[unknownApp] = "builtin"

	libsByID := map[int64][]LibEntry{}
	for _, e := range libs {
		if e.Kind == "domain" {
			libsByID[e.LibID] = append(libsByID[e.LibID], e)
		}
	}
	loadLib := func(tok string, id int64) {
		for _, e := range libsByID[id] {
			if _, ok := c.apps[e.AppID]; !ok {
				name := strings.TrimSpace(e.AppName)
				if name == "" {
					name = e.AppID
				}
				cat := e.Category
				if _, ok := c.categories[cat]; !ok {
					cat = "site"
				}
				c.apps[e.AppID] = &App{ID: e.AppID, Name: name, NameEN: name, Category: cat, Lib: true}
				c.appSrcKind[e.AppID] = tok
			}
			m := c.srcSuffix[tok]
			if m == nil {
				m = map[string]string{}
				c.srcSuffix[tok] = m
			}
			if d := strings.Trim(strings.ToLower(e.Pattern), "."); d != "" {
				m[d] = e.AppID
			}
		}
	}

	var customNets []netRule
	var customPorts []portRule
	loadCustomRules := func() {
		for _, r := range custom {
			if _, ok := c.apps[r.AppID]; !ok {
				name := r.AppName
				if name == "" {
					name = r.AppID
				}
				cat := r.Category
				if cat == "" {
					cat = "web"
				}
				c.apps[r.AppID] = &App{ID: r.AppID, Name: name, NameEN: name, Category: cat, Custom: true}
				c.appSrcKind[r.AppID] = "custom"
			}
			switch r.Kind {
			case "domain":
				m := c.srcSuffix["custom"]
				if m == nil {
					m = map[string]string{}
					c.srcSuffix["custom"] = m
				}
				if d := strings.Trim(strings.ToLower(r.Pattern), "."); d != "" {
					m[d] = r.AppID
				}
			case "cidr":
				if p, err := netip.ParsePrefix(r.Pattern); err == nil {
					customNets = append(customNets, netRule{p.Masked(), r.AppID})
				}
			case "port":
				if proto, lo, hi, ok := parsePortSpec(r.Pattern); ok {
					customPorts = append(customPorts, portRule{proto, lo, hi, r.AppID})
				}
			}
		}
	}
	orderDone := false
	builtinDone := false
	for _, tok := range order {
		switch {
		case tok == "custom":
			orderDone = true
			loadCustomRules()
			if _, ok := c.srcSuffix["custom"]; ok {
				c.srcOrder = append(c.srcOrder, tok)
			}
		case tok == "builtin":
			builtinDone = true
			c.srcOrder = append(c.srcOrder, tok)
		case strings.HasPrefix(tok, "lib:"):
			id, err := strconv.ParseInt(strings.TrimPrefix(tok, "lib:"), 10, 64)
			if err != nil {
				continue
			}
			c.srcOrder = append(c.srcOrder, tok)
			loadLib(tok, id)
		}
	}
	// 保底：顺序表里漏掉的仍加载，不影响启动
	if !orderDone {
		loadCustomRules()
		if _, ok := c.srcSuffix["custom"]; ok {
			c.srcOrder = append([]string{"custom"}, c.srcOrder...)
		}
	}
	for id := range libsByID {
		tok := "lib:" + strconv.FormatInt(id, 10)
		if _, ok := c.srcSuffix[tok]; ok {
			continue
		}
		found := false
		for _, t := range c.srcOrder {
			if t == tok {
				found = true
				break
			}
		}
		if !found {
			c.srcOrder = append(c.srcOrder, tok)
			loadLib(tok, id)
		}
	}
	if !builtinDone {
		c.srcOrder = append(c.srcOrder, "builtin")
	}

	// 自定义 cidr / port 规则放最前，优先匹配（与域名优先级无关）
	c.nets = append(customNets, c.nets...)
	c.ports = append(customPorts, c.ports...)

	c.cacheMu.Lock()
	c.cache = map[classifyKey]string{}
	c.labelIdx = nil
	c.labelCount = 0
	c.cacheMu.Unlock()
}

func parsePortSpec(spec string) (int, int, int, bool) {
	spec = strings.ToLower(strings.TrimSpace(spec))
	i := strings.IndexByte(spec, '/')
	if i < 0 {
		return 0, 0, 0, false
	}
	var proto int
	switch spec[:i] {
	case "tcp":
		proto = 6
	case "udp":
		proto = 17
	default:
		return 0, 0, 0, false
	}
	rng := spec[i+1:]
	lo, hi := rng, rng
	if j := strings.IndexByte(rng, '-'); j >= 0 {
		lo, hi = rng[:j], rng[j+1:]
	}
	l, err1 := strconv.Atoi(lo)
	h, err2 := strconv.Atoi(hi)
	if err1 != nil || err2 != nil {
		return 0, 0, 0, false
	}
	return proto, l, h, true
}

// MatchDomain 按来源优先级逐级识别：高优先级来源先命中即生效，
// 同一来源内从完整域名开始逐级去左边（越具体越优先）。空字符串表示未识别。
func (c *Classifier) MatchDomain(name string) string {
	if name == "" {
		return ""
	}
	name = strings.Trim(strings.ToLower(name), ".")
	parts := strings.Split(name, ".")
	if name == "" || len(parts) < 1 {
		return ""
	}
	cands := make([]string, 0, len(parts)-1)
	for i := 0; i < len(parts)-1; i++ {
		cands = append(cands, strings.Join(parts[i:], "."))
	}
	for _, tok := range c.srcOrder {
		m := c.srcSuffix[tok]
		if len(m) == 0 {
			continue
		}
		for _, cand := range cands {
			if hit, ok := m[cand]; ok {
				return hit
			}
		}
	}
	return ""
}

// AppSource 应用识别来源：kind 为 builtin / custom / lib:<id>，label 用于展示
func (c *Classifier) AppSource(id string) (kind, label string) {
	kind = c.appSrcKind[id]
	if kind == "" {
		kind = "builtin"
	}
	switch {
	case kind == "builtin":
		if a, ok := c.apps[id]; ok && a.Lib {
			return "lib", "识别库"
		}
		return "builtin", "内置"
	case kind == "custom":
		return "custom", "自定义"
	default:
		if n := c.libName[kind]; n != "" {
			return "lib", n
		}
		return "lib", "识别库"
	}
}

func videoGuess(name string) string {
	if name == "" {
		return ""
	}
	parts := strings.Split(strings.Trim(strings.ToLower(name), "."), ".")
	if len(parts) < 2 {
		return ""
	}
	for _, x := range parts[:len(parts)-1] {
		if videoLabel(x) {
			return videoApp
		}
	}
	return ""
}

func (c *Classifier) asnKind(ip string) (kind string, cc string) {
	if c.asn == nil {
		return "", ""
	}
	asn, country, name, ok := c.asn.Lookup(ip)
	if !ok {
		return "", ""
	}
	c.kindMu.Lock()
	cached, has := c.kindCache[asn]
	c.kindMu.Unlock()
	if !has {
		words := strings.FieldsFunc(name, func(r rune) bool {
			return !(r >= 'A' && r <= 'Z') && !(r >= '0' && r <= '9') && !(r >= 'a' && r <= 'z')
		})
		wset := map[string]bool{}
		for _, w := range words {
			wset[strings.ToUpper(w)] = true
		}
		k := ""
		if anyWord(wset, c.asnIDC) {
			k = "idc"
		} else if anyWord(wset, c.asnBB) {
			k = "broadband"
		}
		c.kindMu.Lock()
		if len(c.kindCache) > 100_000 {
			c.kindCache = map[uint32]string{}
		}
		c.kindCache[asn] = k
		c.kindMu.Unlock()
		cached = k
	}
	return cached, country
}

func anyWord(set, want map[string]bool) bool {
	for w := range want {
		if set[w] {
			return true
		}
	}
	return false
}

func (c *Classifier) asnGuess(ip string) string {
	kind, cc := c.asnKind(ip)
	if cc != "CN" || kind == "" {
		return ""
	}
	if kind == "broadband" {
		return pcdnApp
	}
	return idcApp
}

// Classify 识别一条流对应的应用
func (c *Classifier) Classify(remoteIP string, proto, port int, qname, cname string) string {
	key := classifyKey{remoteIP, proto, port, qname, cname}
	var ver int64
	if c.asn != nil {
		ver = c.asn.Version()
	}
	c.cacheMu.Lock()
	if c.cacheN != ver {
		c.cache = map[classifyKey]string{}
		c.cacheN = ver
	}
	if hit, ok := c.cache[key]; ok {
		c.cacheMu.Unlock()
		return hit
	}
	c.cacheMu.Unlock()

	app := c.MatchDomain(qname)
	if app == "" {
		app = c.MatchDomain(cname)
	}
	if app == "" {
		if addr, err := netip.ParseAddr(remoteIP); err == nil {
			for _, nr := range c.nets {
				if nr.prefix.Contains(addr) {
					app = nr.app
					break
				}
			}
		}
	}
	generic := ""
	if app == "" {
		for _, pr := range c.ports {
			if pr.proto == proto && pr.lo <= port && port <= pr.hi {
				if genericApps[pr.app] {
					generic = pr.app
				} else {
					app = pr.app
				}
				break
			}
		}
	}
	if app == "" && len(c.asnApps) > 0 && c.asn != nil {
		if asn, _, _, ok := c.asn.Lookup(remoteIP); ok {
			app = c.asnApps[asn]
		}
	}
	if app == "" || strings.HasPrefix(app, weakPrefix) {
		// 分类级列表 / 本地学习库未移植：这里保持空，继续走域名兜底
		app = ""
	}
	if app == "" {
		app = videoGuess(qname)
		if app == "" {
			app = videoGuess(cname)
		}
		if app == "" && qname == "" && cname == "" {
			app = c.asnGuess(remoteIP)
		}
	}
	if app == "" {
		if generic != "" {
			app = generic
		} else {
			app = c.protos[proto]
		}
	}
	if app == "" {
		app = unknownApp
	}

	c.cacheMu.Lock()
	if len(c.cache) >= classifyCap {
		c.cache = map[classifyKey]string{}
	}
	c.cache[key] = app
	c.cacheMu.Unlock()
	return app
}

// AppInfo 未知应用返回兜底元数据
func (c *Classifier) AppInfo(id string) *App {
	if a, ok := c.apps[id]; ok {
		return a
	}
	return &App{ID: id, Name: id, NameEN: id, Category: "unknown"}
}

func (c *Classifier) CategoryInfo(cat string) CategoryInfo {
	if v, ok := c.categories[cat]; ok {
		return v
	}
	return CategoryInfo{Group: "unknown", Name: cat, NameEN: cat}
}

func (c *Classifier) GroupInfo(g string) GroupInfo {
	if v, ok := c.groups[g]; ok {
		return v
	}
	return GroupInfo{Name: g, NameEN: g}
}

// Vague 规则重算用：笼统分类（协议 / 地区 / 未识别）
func (c *Classifier) Vague(app string) bool {
	if app == "" || genericApps[app] || app == cnNetApp || app == "cn_web" || app == "unknown" {
		return true
	}
	if strings.HasPrefix(app, weakPrefix) {
		return true
	}
	return unidentifiedCategories[c.AppInfo(app).Category]
}

func normLabel(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	for _, p := range []string{"geosite-", "geosite_", "geosite:", "geoip-", "geoip_", "geoip:", "rule-set-", "rule_set_", "rule-set_", "ruleset-", "ruleset_", "ruleset:", "category-", "category_", "category:"} {
		if strings.HasPrefix(s, p) {
			s = strings.TrimPrefix(s, p)
			break
		}
	}
	var b strings.Builder
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
		}
	}
	runes := []rune(b.String())
	for len(runes) > 0 && unicode.IsDigit(runes[len(runes)-1]) {
		runes = runes[:len(runes)-1]
	}
	return string(runes)
}

// AppByLabel 按名字找应用：sing-box 规则集名（Telegram0、geosite-netflix）或策略组名（✈️ Telegram）
func (c *Classifier) AppByLabel(label string) string {
	if c.labelIdx == nil || c.labelCount != len(c.apps) {
		m := map[string]string{}
		for _, a := range c.apps {
			if genericApps[a.ID] || a.Category == "unknown" {
				continue
			}
			for _, v := range []string{a.ID, a.Name, a.NameEN} {
				k := normLabel(v)
				if len([]rune(k)) >= 2 {
					if _, ok := m[k]; !ok {
						m[k] = a.ID
					}
				}
			}
		}
		c.labelIdx = m
		c.labelCount = len(c.apps)
	}
	return c.labelIdx[normLabel(label)]
}

// Apps 返回全部应用（meta 列表用）
func (c *Classifier) Apps() []*App {
	out := make([]*App, 0, len(c.apps))
	for _, a := range c.apps {
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// BuiltinStats 内置应用目录规模（应用数 / 内置域名规则数）
func (c *Classifier) BuiltinStats() (apps, domains int) {
	for id, kind := range c.appSrcKind {
		if kind == "builtin" && id != unknownApp {
			apps++
		}
	}
	return apps, len(c.srcSuffix["builtin"])
}

func (c *Classifier) Groups() map[string]GroupInfo          { return c.groups }
func (c *Classifier) Categories() map[string]CategoryInfo   { return c.categories }
func (c *Classifier) HasApp(id string) bool                 { _, ok := c.apps[id]; return ok }
func (c *Classifier) HasCategory(id string) bool            { _, ok := c.categories[id]; return ok }
func (c *Classifier) CustomApp(id string) bool {
	if a, ok := c.apps[id]; ok {
		return a.Custom
	}
	return false
}

// AsnKind 远端 IP 的 ASN 类型（idc / broadband）与国家，未匹配诊断用
func (c *Classifier) AsnKind(ip string) (string, string) { return c.asnKind(ip) }

// GenericApps 应用是否属于笼统分类（https / quic / http / other）
func (c *Classifier) IsGeneric(id string) bool { return genericApps[id] }

// GroupOfApp 应用所属大类
func (c *Classifier) GroupOfApp(id string) string {
	return c.CategoryInfo(c.AppInfo(id).Category).Group
}
