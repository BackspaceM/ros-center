// Package api 提供 ros-center 的 HTTP API 与静态托管。
package api

import (
	"bytes"
	"compress/gzip"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/backspacem/ros-center-go/internal/authdb"
	"github.com/backspacem/ros-center-go/internal/datapath"
	"github.com/backspacem/ros-center-go/internal/dpi"
	"github.com/backspacem/ros-center-go/internal/license"
	"github.com/backspacem/ros-center-go/internal/metrics"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

const sessionCookie = "ros_session"
const sessionMaxAge = 7 * 24 * time.Hour
const minPasswordLen = 8

type Config struct {
	DB        *authdb.DB
	Pool      *routeros.Pool
	Metrics   *metrics.Store
	DPI       *dpi.Service
	DataDir   string
	PublicDir string
	Version   string
	License   *license.Manager // 非 nil 时启用商业授权门禁；nil 表示不启用（兼容测试/旧调用）
	LANIP     func() string    // 桌面版注入：本机局域网 IPv4，避免 127.0.0.1 访问时误配采集目标
}

type catalogSection struct {
	Path      string `json:"path"`
	Writable  bool   `json:"writable"`
	AdminOnly bool   `json:"adminOnly"`
	RunPath   string `json:"runPath"`
	Singleton bool   `json:"singleton"`
}

type catalogDoc struct {
	SectionMap map[string]catalogSection `json:"sectionMap"`
}

type Server struct {
	cfg            Config
	lic            *license.Manager
	assetStamp     string
	secret         []byte
	setupNeeded    bool
	catalog        []byte
	caps           *capabilitiesDoc
	catalogByMajor map[int][]byte
	compatByMajor  map[int]schemaCompat
	sectionMap     map[string]catalogSection
	mon            *monitor
	hub            *wsHub
	poll           *poller
	metrics        *metrics.Store
	rtMu           sync.Mutex
	runtimes       map[string]*devRuntime
	topoMu         sync.Mutex
	topoNodes      map[string][]map[string]any
	demoMu         sync.Mutex
	demoSeed       map[string][]map[string]any
	demoRows       map[string]map[string][]map[string]any
	demoSeq        map[string]int
	loginLimit     *ipLoginLimiter
	setupMu        sync.Mutex
	// 审计推送的"已尝试"记忆：渠道失败时避免刷屏，配置变更时清空以立即重推。
	auditMu        sync.RWMutex
	auditAttempted map[string]bool
	// 通知配置的读-改-写串行化：saveNotify 用固定 tmp 文件名，并发写会争用
	// 同一个临时文件导致 rename 报 no such file or directory。整段 load→改→save 加锁。
	notifyMu sync.Mutex
	// 固件更新进度的共享源：后台任务是唯一写入方，所有页面读同一份快照。
	fwMu   sync.Mutex
	fwJobs map[string]*fwInstallJob
}

func NewServer(cfg Config) *Server {
	if cfg.PublicDir == "" {
		cfg.PublicDir = "/app/public"
	}
	s := &Server{
		cfg: cfg, lic: cfg.License, assetStamp: publicAssetStamp(cfg.PublicDir), secret: loadSecret(cfg.DataDir), mon: newMonitor(), hub: newWSHub(),
		sectionMap: map[string]catalogSection{}, runtimes: map[string]*devRuntime{},
		metrics: cfg.Metrics, topoNodes: map[string][]map[string]any{},
		demoSeed: loadDemoSeed(cfg.PublicDir), demoRows: map[string]map[string][]map[string]any{},
		demoSeq: map[string]int{}, loginLimit: newIPLoginLimiter(),
		auditAttempted: map[string]bool{}, fwJobs: map[string]*fwInstallJob{},
	}
	users, _ := cfg.DB.ListUsers()
	s.setupNeeded = len(users) == 0
	/* catalog.json 放在程序目录（不被数据卷覆盖），依次尝试多位置兼容不同发行形态 */
	candidates := []string{
		filepath.Join(os.Getenv("CATALOG_DIR"), "catalog.json"),
		"/app/catalog.json",
		filepath.Join(filepath.Dir(cfg.PublicDir), "catalog.json"),
		filepath.Join(cfg.DataDir, "catalog.json"),
	}
	for _, fp := range candidates {
		if os.Getenv("CATALOG_DIR") == "" && strings.HasPrefix(fp, "catalog.json") {
			continue
		}
		if b, err := os.ReadFile(fp); err == nil {
			s.catalog = b
			break
		}
	}
	if s.catalog != nil {
		var doc catalogDoc
		if err := json.Unmarshal(s.catalog, &doc); err == nil && doc.SectionMap != nil {
			s.sectionMap = doc.SectionMap
		}
	}
	/* RouterOS v6/v7 能力规则：按设备主版本下发裁剪后的 schema。
	   缺失 capabilities.json 时 catalogByMajor 为空，/api/schema 原样返回，
	   由前端 ros-caps.js 离线兜底。 */
	s.caps = loadCapabilities(cfg.PublicDir, cfg.DataDir)
	s.initSchemaCompat()
	/* 会话与已撤销 API Token 定期清理，避免 SQLite 无限增长 */
	cfg.DB.PurgeExpired()
	go func() {
		t := time.NewTicker(6 * time.Hour)
		defer t.Stop()
		for range t.C {
			cfg.DB.PurgeExpired()
		}
	}()
	/* 一次性迁移：把历史随机设备 ID（dev-<时间戳> / d_xxx）改为可读的设备名，
	   并同步趋势 / 用量 / 授权 / 拓扑数据，便于在数据库和目录里分辨设备。 */
	s.migrateDeviceIDs()
	/* 一次性迁移：按设备身份(MAC)清理历史拓扑里的重复节点并回写，
	   根治「删旧设备换新型号后残留两条同 MAC/IP 记录」的问题。 */
	s.migrateTopoDedup()
	// 单后台 poller：每设备一条持久连接，采集结果写入内存 + SQLite + WebSocket。
	s.poll = newPoller(s)
	s.mon.onWake = s.poll.wakeNow
	s.poll.start()
	// DPI 终端信息同步：DHCP 主机名 / ARP / IPv6 邻居 → 流量识别的终端库
	if s.cfg.DPI != nil {
		s.cfg.DPI.EnsureRouter = s.applyRouterDPIConfig
		s.cfg.DPI.LANIP = s.cfg.LANIP
		// 高风险行为 → 外部通知渠道（异步，不拖慢洞察接口）
		s.cfg.DPI.OnMemberTag = s.onDPIMemberTag
	}
	s.startDPIHostSync()
	// 审计事件后端推送：不依赖前端在线，新增高等级审计事件按规则推送到外部渠道
	s.startAuditNotifyScanner()
	// 应用内自动更新调度（仅在 autoApply 开启且有可用更新时动作）
	s.startAutoUpdate()
	// 启动即应用数据保留策略（滚动天数），避免重启后回落到默认 31 天。
	s.applyRetentionPolicy()
	return s
}

func (s *Server) getRuntime(id string) *devRuntime {
	s.rtMu.Lock()
	defer s.rtMu.Unlock()
	rt := s.runtimes[id]
	if rt == nil {
		rt = newDevRuntime()
		s.runtimes[id] = rt
	}
	return rt
}

func loadSecret(dataDir string) []byte {
	if raw, err := datapath.Read(dataDir, "session.secret"); err == nil {
		if s := strings.TrimSpace(string(raw)); s != "" {
			if decoded, err := hex.DecodeString(s); err == nil {
				return decoded
			}
		}
	}
	b := make([]byte, 32)
	rand.Read(b)
	_ = datapath.Write(dataDir, "session.secret", []byte(hex.EncodeToString(b)+"\n"), 0600)
	return b
}

// publicAssets 是登录前唯一可访问的静态资源白名单。
var publicAssets = map[string]bool{
	"/login": true, "/login.html": true,
	"/favicon.svg": true, "/favicon.png": true, "/apple-touch-icon.png": true, "/logo.svg": true,
	"/world.json": true, // 地图 GeoJSON 静态数据，无敏感信息；须免登录，避免未登录时取到登录页 HTML 被 force-cache 缓存
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	path := r.URL.Path

	// 实时推送：WebSocket 升级在 "/" 上完成（与 Node 版一致）。
	if isWebSocket(r) && (path == "/" || path == "/ws") {
		s.handleWS(w, r)
		return
	}

	// 无需鉴权的端点
	switch path {
	case "/api/health":
		s.json(w, 200, map[string]any{"ok": true, "app": "ros-center-go", "version": s.cfg.Version, "ts": time.Now().UnixMilli()})
		return
	case "/api/license/status":
		// 授权状态：登录门禁页轮询；门禁未启用时也返回（便于前端统一走同一入口）
		// 先同步一次磁盘与到期状态，确保跨过到期日后状态接口立即反映 expired。
		if s.lic != nil {
			s.lic.CheckActive()
			s.json(w, 200, s.lic.Status())
		} else {
			s.json(w, 200, license.Status{Licensed: true, Required: false, Reason: license.ReasonDisabled})
		}
		return
	case "/api/license/activate":
		// 提交 license 文本激活。门禁未启用时直接返回成功。
		if s.lic == nil {
			s.json(w, 200, license.Status{Licensed: true, Required: false, Reason: license.ReasonDisabled})
			return
		}
		body, err := s.readBody(r, 1<<20)
		if err != nil {
			s.err(w, 400, "请求格式错误")
			return
		}
		text, _ := body["license"].(string)
		if strings.TrimSpace(text) == "" {
			s.err(w, 400, "license 不能为空")
			return
		}
		st, err := s.lic.Activate(text)
		if err != nil {
			s.json(w, 403, st)
			return
		}
		s.json(w, 200, st)
		return
	case "/api/license/machine":
		// 机器码：供离线签发使用（登录后也可在设置页查看）
		if s.lic != nil {
			s.json(w, 200, map[string]any{"machineId": s.lic.MachineID()})
		} else {
			s.json(w, 200, map[string]any{"machineId": ""})
		}
		return
	case "/api/auth":
		// 未授权时不暴露任何认证状态（含是否首装），统一由门禁页接管
		if !s.licenseOK() {
			s.json(w, 403, map[string]any{"error": "授权未激活", "licenseRequired": true})
			return
		}
		s.handleAuth(w, r)
		return
	case "/api/setup/register":
		if !s.licenseOK() {
			s.licenseDenied(w)
			return
		}
		s.handleRegister(w, r)
		return
	case "/api/login":
		if !s.licenseOK() {
			s.licenseDenied(w)
			return
		}
		s.handleLogin(w, r)
		return
	case "/api/login/2fa":
		if !s.licenseOK() {
			s.licenseDenied(w)
			return
		}
		s.handleLogin2FA(w, r)
		return
	}

	/* 登录前必需的无敏感静态资源（登录页自身的 logo/favicon、地图数据）先于授权门禁放行。
	   否则门禁页引用的 logo.svg 会被导回 login.html（返回 HTML 而非图片），导致破图。 */
	if publicAssets[path] {
		s.serveStatic(w, r, path)
		return
	}

	// 商业授权门禁：未激活时所有 API 拒绝（health/license/* 已在上方放行）。
	if !s.licenseOK() {
		if strings.HasPrefix(path, "/api/") {
			s.licenseDenied(w)
		} else {
			// 页面统一导向登录页，由登录页展示 license 门禁界面。
			s.serveStatic(w, r, "/login.html")
		}
		return
	}

	if strings.HasPrefix(path, "/api/") {
		if s.authEnabled() && !s.authenticated(r) {
			s.json(w, 401, map[string]any{"error": "Unauthorized", "loginRequired": true})
			return
		}
		s.handleAPI(w, r)
		return
	}

	if s.authEnabled() && !s.authenticated(r) {
		s.serveStatic(w, r, "/login.html")
		return
	}
	s.serveStatic(w, r, path)
}

// licenseOK 判断商业授权是否放行。未接入 Manager（nil）视为不启用。
// 除内存状态外，同步核对磁盘 license 是否仍有效，防止运行时替换/删除文件不生效。
func (s *Server) licenseOK() bool {
	if s.lic == nil {
		return true
	}
	return s.lic.CheckActive()
}

// licenseDenied 返回统一的未授权响应，并引入小幅延迟以降低快速枚举/试探效率。
func (s *Server) licenseDenied(w http.ResponseWriter) {
	jitter := time.Duration(time.Now().UnixNano() % int64(150*time.Millisecond))
	time.Sleep(250*time.Millisecond + jitter)
	st := license.Status{Licensed: false, Reason: license.ReasonMissing}
	if s.lic != nil {
		st = s.lic.Status()
	}
	st.Error = "授权未激活 / license not activated"
	st.LicenseRequired = true
	s.json(w, 403, st)
}

func (s *Server) authEnabled() bool {
	if s.cfg.DB.GetMeta("auth_disabled") == "1" {
		return false
	}
	return true
}

func (s *Server) json(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func (s *Server) err(w http.ResponseWriter, code int, msg string) {
	s.json(w, code, map[string]any{"error": msg})
}

func (s *Server) readBody(r *http.Request, max int64) (map[string]any, error) {
	if r.Body == nil {
		return map[string]any{}, nil
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, max))
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if len(b) == 0 {
		return map[string]any{}, nil
	}
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Server) str(v any) string {
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

// ---- 会话 token ----

type sessionClaims struct {
	User string `json:"u"`
	Exp  int64  `json:"exp,omitempty"`
}

func (s *Server) signSessionTTL(user string, ttl time.Duration) string {
	raw, _ := json.Marshal(sessionClaims{User: user, Exp: time.Now().Add(ttl).Unix()})
	body := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, s.secret)
	mac.Write([]byte(body))
	return body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (s *Server) signSession(user string) string {
	return s.signSessionTTL(user, sessionMaxAge)
}

func (s *Server) verifyPending(token string) (string, bool) {
	parts := strings.SplitN(token, ".", 2)
	if len(parts) != 2 {
		return "", false
	}
	mac := hmac.New(sha256.New, s.secret)
	mac.Write([]byte(parts[0]))
	expect := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(parts[1]), []byte(expect)) {
		return "", false
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", false
	}
	var c sessionClaims
	if json.Unmarshal(raw, &c) == nil && c.User != "" {
		if c.Exp > 0 && time.Now().Unix() > c.Exp {
			return "", false
		}
		return c.User, true
	}
	// 兼容旧格式（纯用户名 base64）
	return string(raw), true
}

func (s *Server) setCookie(w http.ResponseWriter, r *http.Request, token string) {
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Value: token, Path: "/", HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: int(sessionMaxAge.Seconds()),
		Secure: requestIsHTTPS(r),
	})
}

// requestIsHTTPS 判断浏览器侧是否 HTTPS：直连 TLS，或反向代理终止 TLS 后带 X-Forwarded-Proto: https。
// 纯 HTTP 部署下不能加 Secure（否则浏览器不回传 Cookie，登录会失效）；挂 HTTPS 反代后自动带上。
func requestIsHTTPS(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	proto := r.Header.Get("X-Forwarded-Proto")
	if i := strings.IndexByte(proto, ','); i >= 0 {
		proto = proto[:i]
	}
	return strings.EqualFold(strings.TrimSpace(proto), "https")
}

func (s *Server) sessionToken(r *http.Request) string {
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return ""
	}
	return c.Value
}

// authIdentity 解析请求身份：会话 Cookie、HTTP Basic、API Bearer Token。
// 返回 (用户名, 是否通过, 令牌 scopes)；scopes 非空表示 Bearer 令牌身份，需据此收窄权限。
func (s *Server) authIdentity(r *http.Request) (string, bool, []string) {
	if !s.authEnabled() {
		return "", true, nil
	}
	if token := s.sessionToken(r); token != "" {
		if _, ok := s.verifyPending(token); ok {
			if sess, err := s.cfg.DB.GetSession(token); err == nil && sess != nil {
				return sess.Username, true, nil
			}
		}
	}
	if user, pass, ok := r.BasicAuth(); ok {
		if ok2, err := s.cfg.DB.CheckPassword(user, pass); err == nil && ok2 {
			return user, true, nil
		}
	}
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		tok := strings.TrimSpace(strings.TrimPrefix(h, "Bearer "))
		if t, err := s.cfg.DB.GetApiToken(tok); err == nil && t != nil {
			return t.Username, true, t.Scopes
		}
	}
	return "", false, nil
}

func (s *Server) authenticated(r *http.Request) bool {
	_, ok, _ := s.authIdentity(r)
	return ok
}

func (s *Server) currentUser(r *http.Request) string {
	user, _, _ := s.authIdentity(r)
	if user == "" && !s.authEnabled() {
		return "admin"
	}
	return user
}

func (s *Server) access(r *http.Request) authdb.Access {
	a := s.cfg.DB.EffectiveAccess(s.currentUser(r))
	// 商业授权套餐作为能力上限（在令牌 scopes 收窄之前）。
	// 此处是独立于 ServeHTTP 门禁的第二个能力校验点。
	if s.lic != nil {
		if !s.lic.CheckActive() {
			a.Caps = nil
		} else {
			a.Caps = s.lic.FilterCaps(a.Caps)
		}
	}
	_, _, scopes := s.authIdentity(r)
	if len(scopes) > 0 {
		a.TokenScopes = scopes
	}
	return a
}

// isCookieSession 判断请求是否仅凭会话 Cookie 鉴权（而非 Bearer/Basic）。
// CSRF 只针对这类请求——浏览器会自动带 Cookie，才可能被跨站表单/脚本利用。
func (s *Server) isCookieSession(r *http.Request) bool {
	if !s.authEnabled() {
		return false
	}
	if h := r.Header.Get("Authorization"); h != "" {
		return false // Bearer/Basic 是显式的，浏览器不会自动附加
	}
	return s.sessionToken(r) != ""
}

// sameOriginCSRF 对 Cookie 会话的写操作校验 Origin/Referer 是否同源。
// 无 Origin 且无 Referer 时放行（SameSite=Lax 已提供基础防护，且部分同源请求不带 Origin）。
func sameOriginCSRF(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		origin = r.Header.Get("Referer")
	}
	if origin == "" {
		return true
	}
	return sameOrigin(origin, r.Host)
}

func sameOrigin(origin, host string) bool {
	o := strings.TrimPrefix(strings.TrimPrefix(origin, "https://"), "http://")
	if i := strings.IndexByte(o, '/'); i >= 0 {
		o = o[:i]
	}
	if i := strings.IndexByte(o, '@'); i >= 0 {
		o = o[i+1:]
	}
	return strings.EqualFold(o, host)
}

// ---- 认证端点 ----

func (s *Server) handleAuth(w http.ResponseWriter, r *http.Request) {
	users, _ := s.cfg.DB.ListUsers()
	authed := !s.authEnabled() || s.authenticated(r)
	user := s.currentUser(r)
	role := "admin"
	var caps []string
	var devices []string = nil
	var groups []string
	if authed && user != "" {
		a := s.cfg.DB.EffectiveAccess(user)
		if s.lic != nil {
			if s.lic.CheckActive() {
				a.Caps = s.lic.FilterCaps(a.Caps)
			} else {
				a.Caps = nil
			}
		}
		role = a.Role
		caps = a.Caps
		devices = a.Devices
		groups = a.Groups
	}
	s.json(w, 200, map[string]any{
		"enabled":       s.authEnabled(),
		"authenticated": authed,
		"setupRequired": s.setupNeeded,
		"user":          user,
		"role":          role,
		"caps":          caps,
		"groups":        groups,
		"devices":       devices,
		"users": func() []map[string]any {
			var out []map[string]any
			if authed {
				for _, u := range users {
					a := s.cfg.DB.EffectiveAccess(u.Username)
					out = append(out, map[string]any{"user": u.Username, "role": a.Role, "groups": a.Groups, "createdAt": u.CreatedAt})
				}
			}
			return out
		}(),
	})
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	// 并发保护：首次注册是建管理员的敏感操作，两个并发请求不能都通过 setupNeeded 检查。
	// 整个注册过程持锁串行，用户名 UNIQUE 约束作为最后兜底。
	s.setupMu.Lock()
	defer s.setupMu.Unlock()
	if !s.setupNeeded {
		s.err(w, 409, "注册已完成 / Setup already completed")
		return
	}
	b, err := s.readBody(r, 1<<20)
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	user, pass := s.str(b["user"]), s.str(b["password"])
	if !validUsername(user) {
		s.err(w, 400, "用户名需为 1-32 位字母/数字/_/./-")
		return
	}
	if !validPassword(pass) {
		s.err(w, 400, "密码至少 8 位 / password must be at least 8 characters")
		return
	}
	params := authdb.DefaultPwdParams()
	salt := randomSalt()
	hash := authdb.HashPasswordWithSalt(pass, salt, params)
	if _, err := s.cfg.DB.CreateUser(user, hash, salt, params, []string{"admin"}, ""); err != nil {
		s.err(w, 400, err.Error())
		return
	}
	s.cfg.DB.RecordEvent("setup.register", user, r.RemoteAddr, nil)
	s.setupNeeded = false
	token := s.signSession(user)
	s.cfg.DB.CreateSession(user, token, sessionMaxAge, r.RemoteAddr, r.UserAgent())
	s.setCookie(w, r, token)
	s.json(w, 200, map[string]any{"ok": true, "user": user})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if !s.authEnabled() {
		s.json(w, 200, map[string]any{"ok": true, "enabled": false})
		return
	}
	b, err := s.readBody(r, 1<<20)
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	user, pass := s.str(b["user"]), s.str(b["password"])
	if s.cfg.DB.IsLocked(user) || (s.loginLimit != nil && s.loginLimit.blocked(r)) {
		s.err(w, 429, "登录失败次数过多，请稍后再试 / Too many attempts")
		return
	}
	ok, err := s.cfg.DB.CheckPassword(user, pass)
	if err != nil || !ok {
		s.cfg.DB.RecordFailure(user)
		if s.loginLimit != nil {
			s.loginLimit.recordFail(r)
		}
		s.cfg.DB.RecordEvent("login.fail", user, r.RemoteAddr, nil)
		s.err(w, 401, "用户名或密码不正确 / Invalid username or password")
		return
	}
	s.cfg.DB.ResetFailures(user)
	if s.loginLimit != nil {
		s.loginLimit.reset(r)
	}
	if u, _ := s.cfg.DB.GetUser(user); u != nil && u.TotpEnabled {
		pending := s.signSessionTTL("2fa:"+user, 10*time.Minute)
		s.json(w, 200, map[string]any{"ok": false, "need2fa": true, "pending": pending})
		return
	}
	token := s.signSession(user)
	s.cfg.DB.CreateSession(user, token, sessionMaxAge, r.RemoteAddr, r.UserAgent())
	s.cfg.DB.RecordEvent("login.ok", user, r.RemoteAddr, nil)
	s.setCookie(w, r, token)
	s.json(w, 200, map[string]any{"ok": true, "user": user})
}

func (s *Server) handleLogin2FA(w http.ResponseWriter, r *http.Request) {
	b, err := s.readBody(r, 1<<20)
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	user, ok := s.verifyPending(s.str(b["pending"]))
	if !ok || !strings.HasPrefix(user, "2fa:") {
		s.err(w, 401, "验证已过期，请重新登录 / Session expired")
		return
	}
	user = strings.TrimPrefix(user, "2fa:")
	secret := s.cfg.DB.GetTotpSecret(user)
	if secret == "" || !verifyTOTP(secret, s.str(b["code"])) {
		s.cfg.DB.RecordEvent("login.2fa.fail", user, r.RemoteAddr, nil)
		s.err(w, 401, "验证码不正确 / Invalid code")
		return
	}
	token := s.signSession(user)
	s.cfg.DB.CreateSession(user, token, sessionMaxAge, r.RemoteAddr, r.UserAgent())
	s.cfg.DB.RecordEvent("login.2fa.ok", user, r.RemoteAddr, nil)
	s.setCookie(w, r, token)
	s.json(w, 200, map[string]any{"ok": true, "user": user})
}

func randomSalt() string {
	b := make([]byte, 16)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func validPassword(s string) bool {
	return utf8.RuneCountInString(s) >= minPasswordLen
}

func validUsername(s string) bool {
	if len(s) < 1 || len(s) > 32 {
		return false
	}
	for _, c := range s {
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-' {
			continue
		}
		return false
	}
	return true
}

/*
publicAssetStamp 根据 public 目录内静态资源的最大修改时间生成缓存指纹。

	前端文件一有更新（含未升版本的开发迭代），入口 HTML 中的资源 URL 随之变化，
	避免浏览器复用旧 CSS/JS 造成「新 JS + 旧 CSS」错配。
*/
func publicAssetStamp(dir string) string {
	var latest time.Time
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err == nil && info.ModTime().After(latest) {
			latest = info.ModTime()
		}
		return nil
	})
	if latest.IsZero() {
		return ""
	}
	return fmt.Sprintf("%x", latest.UnixNano())
}

func (s *Server) assetVersion() string {
	if s.assetStamp == "" {
		return s.cfg.Version
	}
	return s.cfg.Version + "-" + s.assetStamp
}

// acceptsGzip 按 RFC 9110 解析 Accept-Encoding，显式 q=0 时不压缩。
func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		fields := strings.Split(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(fields[0]), "gzip") {
			continue
		}
		for _, f := range fields[1:] {
			k, v, ok := strings.Cut(strings.TrimSpace(f), "=")
			if ok && strings.EqualFold(k, "q") {
				if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q <= 0 {
					return false
				}
			}
		}
		return true
	}
	return false
}

func gzipStaticExt(p string) bool {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".js", ".css", ".html", ".json", ".svg", ".xml", ".txt":
		return true
	}
	return false
}

func staticContentType(p string) string {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".js":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".html":
		return "text/html; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".xml":
		return "application/xml; charset=utf-8"
	case ".txt":
		return "text/plain; charset=utf-8"
	}
	return "application/octet-stream"
}

// maybeGzipStatic 仅对可压缩文本且压缩确实变小时启用 gzip，并写入 Vary 头。
func maybeGzipStatic(w http.ResponseWriter, r *http.Request, data []byte, p string) []byte {
	w.Header().Set("Vary", "Accept-Encoding")
	if !acceptsGzip(r) || len(data) < 1024 || !gzipStaticExt(p) {
		return data
	}
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	if _, err := gz.Write(data); err != nil {
		_ = gz.Close()
		return data
	}
	if err := gz.Close(); err != nil || buf.Len() >= len(data) {
		return data
	}
	w.Header().Set("Content-Encoding", "gzip")
	return buf.Bytes()
}

func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request, p string) {
	/* 前端资源名没有 hash，重建镜像后必须让浏览器重新校验，否则会一直用旧 JS/CSS。
	   带 ?v=<assetVersion> 指纹的资源可安全长缓存，入口 HTML 一律 no-store。 */
	w.Header().Set("Cache-Control", "no-cache")
	if p == "/" {
		p = "/index.html"
	}
	clean := filepath.Clean(strings.TrimPrefix(p, "/"))
	if strings.HasPrefix(clean, "..") {
		http.NotFound(w, r)
		return
	}
	fp := filepath.Join(s.cfg.PublicDir, clean)
	info, err := os.Stat(fp)
	if err != nil || info.IsDir() {
		// SPA 路由（无扩展名）回落到 index.html；缺失的静态资源返回 404。
		if filepath.Ext(clean) != "" {
			http.NotFound(w, r)
			return
		}
		fp = filepath.Join(s.cfg.PublicDir, "index.html")
		info, err = os.Stat(fp)
		if err != nil {
			http.NotFound(w, r)
			return
		}
	}
	/* 入口 HTML（index/login）是鉴权开关页：同一路径可能先后返回不同文件，
	   若走 Last-Modified 协商会把登录页缓存在 "/" 上，登录成功后被 304 复用。 */
	if strings.HasSuffix(fp, ".html") {
		data, err := os.ReadFile(fp)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		/* 把当前版本直接注入入口 HTML，页面首帧就显示真实版本，避免异步填充造成的闪烁。
		   按实际读取的文件判断，SPA 回落（如 /dashboard）同样返回 index.html，也要注入。 */
		if fp == filepath.Join(s.cfg.PublicDir, "index.html") {
			data = []byte(strings.ReplaceAll(string(data), "__ROS_VERSION__", s.cfg.Version))
			data = []byte(strings.ReplaceAll(string(data), "__ROS_ASSETS__", s.assetVersion()))
		}
		data = maybeGzipStatic(w, r, data, fp)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.Write(data)
		return
	}
	/* 仅当前版本指纹允许 immutable 长缓存；旧指纹或任意 ?v= 参数维持 no-cache，
	   避免重建镜像后浏览器/代理拿着旧指纹永久缓存旧资源。 */
	if r.URL.Query().Get("v") == s.assetVersion() {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	if gzipStaticExt(fp) && acceptsGzip(r) {
		if data, err := os.ReadFile(fp); err == nil {
			data = maybeGzipStatic(w, r, data, fp)
			if w.Header().Get("Content-Encoding") == "gzip" {
				/* 已压缩字节不能再交给 ServeContent 做 Range / 304 协商：
				   Range 偏移基于压缩流，返回 206 会让客户端解压失败。 */
				w.Header().Set("Content-Type", staticContentType(fp))
				w.Header().Set("Content-Length", strconv.Itoa(len(data)))
				w.Write(data)
				return
			}
			http.ServeContent(w, r, filepath.Base(fp), info.ModTime(), bytes.NewReader(data))
			return
		}
	}
	http.ServeFile(w, r, fp)
}

// TOTP 实现在 totp.go
func verifyTOTP(secret, code string) bool { return verifyTOTPInner(secret, code) }
