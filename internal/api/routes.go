package api

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/backspacem/ros-center-go/internal/authdb"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

// routeCaps 声明式路由→能力映射：一个地方改，服务端统一收口。
var routeCaps = map[string]string{
	"GET /api/status":                   "view",
	"GET /api/schema":                   "view",
	"GET /api/catalog":                  "view",
	"GET /api/devices":                  "view",
	"GET /api/usage":                    "view",
	"GET /api/usage-heatmap":            "view",
	"GET /api/history":                  "view",
	"GET /api/config":                   "view",
	"GET /api/ip-rates":                 "view",
	"GET /api/snapshot":                 "view",
	"GET /api/link-quality":             "view",
	"GET /api/dhcp/leases":              "view",
	"POST /api/usage":                   "config:write",
	"GET /api/backup/status":            "view",
	"GET /api/user/avatar":              "view",
	"POST /api/config":                  "config:write",
	"POST /api/action":                  "config:write",
	"POST /api/settings":                "config:write",
	"POST /api/data-policy":             "config:write",
	"POST /api/topology":                "config:write",
	"POST /api/topology/icon":           "config:write",
	"POST /api/backup/config":           "config:write",
	"POST /api/backup/remove":           "device:backup",
	"GET /api/backup/download":          "device:backup",
	"POST /api/topology/icon/delete":    "config:write",
	"POST /api/topology/icon/rename":    "config:write",
	"GET /api/topology/icons":           "view",
	"POST /api/devices":                 "device:manage",
	"POST /api/devices/test":            "device:manage",
	"POST /api/backup/create":           "device:backup",
	"GET /api/webui/backup":             "device:backup",
	"POST /api/webui/restore":           "device:backup",
	"POST /api/quicksetup/apply":        "quicksetup:apply",
	"POST /api/quicksetup/apply-script": "quicksetup:apply",
	"POST /api/routeros/import-file":    "config:write",
	"POST /api/quicksetup/preview":      "view",
	"POST /api/quicksetup/script":       "config:write",
	"POST /api/wifi/scan":               "view",
	"POST /api/link-quality/netwatch":   "config:write",
	"GET /api/update/status":            "view",
	"GET /api/firmware/progress":        "view",
	"POST /api/update/check":            "config:write",
	"POST /api/update/config":           "config:write",
	"GET /api/update/self/status":       "view",
	"POST /api/update/self/apply":       "update:apply",
	"GET /api/audit":                    "audit:view",
	"GET /api/webui/users":              "users:manage",
	"POST /api/webui/users":             "users:manage",
	"POST /api/webui/users/edit":        "users:manage",
	"GET /api/groups":                   "users:manage",
	"POST /api/groups":                  "users:manage",
	"POST /api/groups/caps":             "users:manage",
	"POST /api/groups/delete":           "users:manage",
	"GET /api/api-tokens":               "view",
	"POST /api/api-tokens":              "view",
	"POST /api/api-tokens/revoke":       "view",
	"POST /api/auth/password":           "users:manage",
	"GET /api/auth/2fa/status":          "view",
	"POST /api/auth/2fa/setup":          "secrets:view",
	"POST /api/auth/2fa/enable":         "secrets:view",
	"POST /api/auth/2fa/disable":        "secrets:view",
	"GET /api/backup/files":             "view",
	"POST /api/user/avatar":             "view",
	"GET /api/notify":                   "users:manage",
	"POST /api/notify":                  "users:manage",
	"POST /api/notify/test":             "users:manage",
	"POST /api/notify/dispatch":         "view",
	"GET /api/family/avatar":            "view",
	"POST /api/family/avatar":           "config:write",
	"DELETE /api/family/avatar":         "config:write",
}

func (s *Server) handleAPI(w http.ResponseWriter, r *http.Request) {
	// CSRF：Cookie 会话身份的写操作要求 Origin/Referer 同源。
	// Bearer/Basic 显式鉴权不受影响；登录/注册/2FA 在 ServeHTTP 里先于此处处理。
	if s.isCookieSession(r) && r.Method != "GET" && r.Method != "HEAD" && !sameOriginCSRF(r) {
		s.err(w, 403, "跨站请求已拒绝 / CSRF rejected")
		return
	}
	key := r.Method + " " + r.URL.Path
	acc := s.access(r)
	// Bearer 令牌权限 = 所属用户能力 ∩ 令牌 scopes。旧令牌（scopes 为空）保持原行为。
	isToken := len(acc.TokenScopes) > 0
	scopeOK := acc.TokenAllows

	// 能力校验
	if cap, ok := routeCaps[key]; ok {
		if (!hasString(acc.Caps, cap) && !hasString(acc.Caps, "users:manage")) || (isToken && !scopeOK(cap)) {
			s.err(w, 403, "权限不足 / insufficient capability: "+cap)
			return
		}
	} else if strings.HasPrefix(r.URL.Path, "/api/devices/") && r.Method != "GET" {
		// 设备子路径写操作（/active、/edit、/enable、/disable、/reconnect、DELETE）统一要求 device:manage
		if (!hasString(acc.Caps, "device:manage") && !hasString(acc.Caps, "users:manage")) || (isToken && !scopeOK("device:manage")) {
			s.err(w, 403, "权限不足 / insufficient capability: device:manage")
			return
		}
	} else if isToken && !acc.HasScope("api:use") {
		// 未在能力表登记的接口：令牌至少要具备 api:use 才能访问，防止空 scope 令牌越权。
		s.err(w, 403, "权限不足 / insufficient capability: api:use")
		return
	}

	// 设备范围校验（同时覆盖 device 与 deviceId 两种传参，避免用 deviceId 绕过）
	for _, k := range []string{"device", "deviceId"} {
		if devID := r.URL.Query().Get(k); devID != "" && acc.Devices != nil {
			if !hasString(acc.Devices, devID) {
				s.err(w, 403, "无权访问该设备 / device out of scope")
				return
			}
		}
	}

	p := r.URL.Path
	/* 流量识别（内置 DPI 服务）：读走 view，写要求 config:write */
	if strings.HasPrefix(p, "/api/dpi/") {
		writeCapOK := hasString(acc.Caps, "config:write") || hasString(acc.Caps, "users:manage")
		if r.Method != "GET" && r.Method != "HEAD" && s.authEnabled() &&
			(!writeCapOK || (isToken && !scopeOK("config:write"))) {
			s.err(w, 403, "权限不足 / insufficient capability: config:write")
			return
		}
		if s.cfg.DPI == nil {
			s.err(w, 503, "流量识别服务未启动")
			return
		}
		if p == "/api/dpi/admin/router/cleanup" && r.Method == "POST" {
			s.apiRouterCleanup(w, r)
			return
		}
		s.cfg.DPI.ServeHTTP(w, r)
		return
	}
	switch {
	case p == "/api/logout" && r.Method == "POST":
		s.cfg.DB.RevokeSession(s.sessionToken(r))
		s.setCookie(w, r, "")
		s.json(w, 200, map[string]any{"ok": true})

	case p == "/api/auth/2fa/status" && r.Method == "GET":
		user := s.currentUser(r)
		u, _ := s.cfg.DB.GetUser(user)
		s.json(w, 200, map[string]any{"enabled": u != nil && u.TotpEnabled, "configured": u != nil && u.TotpEnabled})

	case p == "/api/auth/2fa/setup" && r.Method == "POST":
		user := s.currentUser(r)
		secret := randomBase32(20)
		s.json(w, 200, map[string]any{
			"secret":  secret,
			"otpauth": genTOTPURL("ROS-Center", user, secret),
		})

	case p == "/api/auth/2fa/enable" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		user := s.currentUser(r)
		secret := s.str(b["secret"])
		if !verifyTOTP(secret, s.str(b["code"])) {
			s.err(w, 400, "验证码不正确 / Invalid code")
			return
		}
		u, _ := s.cfg.DB.GetUser(user)
		if u != nil {
			s.cfg.DB.UpdateUser(u.ID, map[string]any{"totpSecret": secret})
			s.cfg.DB.RecordEvent("2fa.enable", user, r.RemoteAddr, nil)
		}
		s.json(w, 200, map[string]any{"ok": true, "enabled": true})

	case p == "/api/auth/2fa/disable" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		user := s.currentUser(r)
		secret := s.cfg.DB.GetTotpSecret(user)
		if !verifyTOTP(secret, s.str(b["code"])) {
			s.err(w, 400, "验证码不正确 / Invalid code")
			return
		}
		u, _ := s.cfg.DB.GetUser(user)
		if u != nil {
			s.cfg.DB.UpdateUser(u.ID, map[string]any{"totpSecret": ""})
			s.cfg.DB.RecordEvent("2fa.disable", user, r.RemoteAddr, nil)
		}
		s.json(w, 200, map[string]any{"ok": true, "enabled": false})

	case p == "/api/auth/password" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		user, pass := s.str(b["user"]), s.str(b["password"])
		if !validUsername(user) {
			s.err(w, 400, "用户名不合法 / Invalid username")
			return
		}
		if !validPassword(pass) {
			s.err(w, 400, "密码至少 8 位 / password too short (min 8)")
			return
		}
		u, err := s.cfg.DB.GetUser(user)
		if err != nil {
			s.err(w, 400, "账户不存在 / Account not found")
			return
		}
		params := authdb.DefaultPwdParams()
		salt := randomSalt()
		s.cfg.DB.UpdateUser(u.ID, map[string]any{
			"hash": authdb.HashPasswordWithSalt(pass, salt, params),
			"salt": salt, "pwdParams": params,
		})
		s.cfg.DB.RecordEvent("password.change", user, r.RemoteAddr, nil)
		// 自己的密码变更：吊销旧会话后重新签发，前端无需强制重登。
		if user == s.currentUser(r) {
			s.cfg.DB.RevokeUserSessions(user)
			token := s.signSession(user)
			s.cfg.DB.CreateSession(user, token, sessionMaxAge, r.RemoteAddr, r.UserAgent())
			s.setCookie(w, r, token)
		}
		s.json(w, 200, map[string]any{"ok": true, "user": user})

	case p == "/api/webui/users" && r.Method == "GET":
		users, _ := s.cfg.DB.ListUsers()
		out := []map[string]any{}
		for _, u := range users {
			a := s.cfg.DB.EffectiveAccess(u.Username)
			out = append(out, map[string]any{
				"user": u.Username, "role": a.Role, "groups": a.Groups, "createdAt": u.CreatedAt,
			})
		}
		s.json(w, 200, map[string]any{"users": out})

	case p == "/api/webui/users" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		user, pass := s.str(b["user"]), s.str(b["password"])
		groups := toStringSlice(b["groups"])
		if !validUsername(user) {
			s.err(w, 400, "用户名不合法 / Invalid username")
			return
		}
		if !validPassword(pass) {
			s.err(w, 400, "密码至少 8 位 / password too short (min 8)")
			return
		}
		if len(groups) == 0 {
			role := s.str(b["role"])
			if role == "admin" {
				groups = []string{"admin"}
			} else if role == "write" {
				groups = []string{"operator"}
			} else {
				groups = []string{"viewer"}
			}
		}
		params := authdb.DefaultPwdParams()
		salt := randomSalt()
		hash := authdb.HashPasswordWithSalt(pass, salt, params)
		if _, err := s.cfg.DB.CreateUser(user, hash, salt, params, groups, ""); err != nil {
			s.err(w, 400, err.Error())
			return
		}
		s.cfg.DB.RecordEvent("user.create", user, r.RemoteAddr, map[string]any{"groups": groups})
		s.json(w, 200, map[string]any{"ok": true, "users": s.usersPayload()})

	case p == "/api/webui/users/edit" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		oldName := strings.TrimSpace(s.str(b["user"]))
		newName := strings.TrimSpace(s.str(b["newName"]))
		if newName == "" {
			newName = oldName
		}
		u, err := s.cfg.DB.GetUser(oldName)
		if err != nil {
			s.err(w, 400, "账户不存在 / Account not found")
			return
		}
		if !validUsername(newName) {
			s.err(w, 400, "用户名需为 1-32 位字母/数字/_/./-")
			return
		}
		if newName != oldName {
			if _, err := s.cfg.DB.GetUser(newName); err == nil {
				s.err(w, 400, "账户已存在 / Account already exists")
				return
			}
			if err := s.cfg.DB.RenameUser(u.ID, newName); err != nil {
				s.err(w, 400, err.Error())
				return
			}
			s.renameAvatar(oldName, newName)
		}
		if pass := s.str(b["password"]); pass != "" {
			if !validPassword(pass) {
				s.err(w, 400, "密码至少 8 位 / password too short (min 8)")
				return
			}
			params := authdb.DefaultPwdParams()
			salt := randomSalt()
			s.cfg.DB.UpdateUser(u.ID, map[string]any{
				"hash": authdb.HashPasswordWithSalt(pass, salt, params),
				"salt": salt, "pwdParams": params,
			})
			s.cfg.DB.RevokeUserSessions(newName)
		}
		if groups := toStringSlice(b["groups"]); len(groups) > 0 {
			s.cfg.DB.SetUserGroups(u.ID, groups)
			s.cfg.DB.RevokeUserSessions(newName)
		}
		// 改的是自己：重新签发 Cookie，改名后不掉线。
		if oldName == s.currentUser(r) || s.currentUser(r) == newName {
			token := s.signSession(newName)
			s.cfg.DB.CreateSession(newName, token, sessionMaxAge, r.RemoteAddr, r.UserAgent())
			s.setCookie(w, r, token)
		}
		s.cfg.DB.RecordEvent("user.edit", newName, r.RemoteAddr, map[string]any{"from": oldName})
		s.json(w, 200, map[string]any{"ok": true, "user": newName, "users": s.usersPayload()})

	case p == "/api/groups" && r.Method == "GET":
		groups, _ := s.cfg.DB.ListGroups()
		cat := []map[string]string{}
		for _, c := range authdb.CapabilityCatalog() {
			cat = append(cat, map[string]string{"key": c.Key, "desc": c.Desc})
		}
		s.json(w, 200, map[string]any{"groups": groups, "capabilities": cat})

	case p == "/api/groups" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		name := s.str(b["name"])
		if name == "" {
			s.err(w, 400, "组名不能为空 / name required")
			return
		}
		scope := s.str(b["scope"])
		if scope == "" {
			scope = "all"
		}
		if _, err := s.cfg.DB.CreateGroup(name, s.str(b["description"]), toStringSlice(b["caps"]), scope, toStringSlice(b["devices"])); err != nil {
			s.err(w, 400, err.Error())
			return
		}
		s.cfg.DB.RecordEvent("group.create", name, r.RemoteAddr, nil)
		s.json(w, 200, map[string]any{"ok": true})

	case p == "/api/groups/caps" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		name := s.str(b["name"])
		if name == "admin" {
			s.err(w, 400, "内置管理员组不可修改 / built-in admin group is immutable")
			return
		}
		if err := s.cfg.DB.SetGroupCapabilities(name, toStringSlice(b["caps"])); err != nil {
			s.err(w, 400, err.Error())
			return
		}
		s.json(w, 200, map[string]any{"ok": true})

	case p == "/api/groups/delete" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		name := s.str(b["name"])
		if name == "" {
			s.err(w, 400, "组名不能为空 / name required")
			return
		}
		if err := s.cfg.DB.DeleteGroupByName(name); err != nil {
			s.err(w, 400, err.Error())
			return
		}
		s.cfg.DB.RecordEvent("group.delete", name, r.RemoteAddr, nil)
		s.json(w, 200, map[string]any{"ok": true})

	case p == "/api/audit" && r.Method == "GET":
		events, _ := s.cfg.DB.ListEvents(200, 0)
		s.json(w, 200, map[string]any{"events": events})

	case p == "/api/api-tokens" && r.Method == "GET":
		tokens, _ := s.cfg.DB.ListApiTokens(s.currentUser(r))
		s.json(w, 200, map[string]any{"tokens": tokens})

	case p == "/api/api-tokens" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		token := "rc_" + randomTokenHex(24)
		var expires int64
		if v := s.str(b["expiresIn"]); v != "" {
			if secs, err := time.ParseDuration(v); err == nil {
				expires = time.Now().Add(secs).UnixMilli()
			}
		}
		if err := s.cfg.DB.CreateApiToken(s.currentUser(r), token, s.str(b["name"]), toStringSlice(b["scopes"]), expires); err != nil {
			s.err(w, 400, err.Error())
			return
		}
		s.cfg.DB.RecordEvent("token.create", s.currentUser(r), r.RemoteAddr, nil)
		s.json(w, 200, map[string]any{"ok": true, "token": token})

	case p == "/api/api-tokens/revoke" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		prefix := strings.TrimSpace(s.str(b["prefix"]))
		if prefix == "" {
			s.err(w, 400, "缺少令牌前缀 / prefix required")
			return
		}
		if !hasString(acc.Caps, "users:manage") {
			owned, _ := s.cfg.DB.ListApiTokens(s.currentUser(r))
			ok := false
			for _, t := range owned {
				if pfx := fmt.Sprint(t["prefix"]); pfx != "" && strings.HasPrefix(pfx, prefix) {
					ok = true
					break
				}
			}
			if !ok {
				s.err(w, 403, "无权吊销该令牌 / token not owned")
				return
			}
		}
		if !s.cfg.DB.RevokeApiToken(prefix) {
			s.err(w, 404, "令牌不存在 / token not found")
			return
		}
		s.json(w, 200, map[string]any{"ok": true})

	case p == "/api/schema" && r.Method == "GET":
		s.handleSchema(w, r)

	/* Node 版遗留的 catalog 路径：与 /api/schema 同源，返回按版本裁剪后的目录 */
	case p == "/api/catalog" && r.Method == "GET":
		s.handleSchema(w, r)

	case p == "/api/health" && r.Method == "GET":
		s.json(w, 200, map[string]any{"ok": true})

	case p == "/api/devices" && r.Method == "GET":
		s.handleDevices(w, r)

	case p == "/api/devices" && r.Method == "POST":
		s.handleDeviceWrite(w, r)

	case p == "/api/devices/test" && r.Method == "POST":
		b, _ := s.readBody(r, 1<<20)
		cfg := routeros.Config{
			Host: s.str(b["host"]), Port: int(toInt(b["port"])),
			User: s.str(b["user"]), Password: s.str(b["password"]), TLS: toBool(b["tls"]),
		}
		if cfg.Port == 0 {
			cfg.Port = 8728
		}
		c, err := routeros.Dial(cfg)
		if err != nil {
			s.json(w, 200, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		reply, err := c.Exec("/system/resource/print")
		c.Close()
		if err != nil || reply.Type == "trap" {
			msg := ""
			if reply.Type == "trap" {
				msg = reply.Message
			} else if err != nil {
				msg = err.Error()
			}
			s.json(w, 200, map[string]any{"ok": false, "error": msg})
			return
		}
		s.json(w, 200, map[string]any{"ok": true, "resource": reply.Items})

	case strings.HasPrefix(p, "/api/devices/") && r.Method == "POST":
		s.handleDeviceWrite(w, r)

	case strings.HasPrefix(p, "/api/devices/") && r.Method == "DELETE":
		s.handleDeviceDelete(w, r)

	case p == "/api/status" && r.Method == "GET":
		s.json(w, 200, s.statusSnapshot())

	case p == "/api/usage" && (r.Method == "GET" || r.Method == "POST"):
		s.handleUsage(w, r)

	case p == "/api/usage-heatmap" && r.Method == "GET":
		s.handleUsageHeatmap(w, r)

	case p == "/api/history" && r.Method == "GET":
		s.handleHistory(w, r)

	case p == "/api/snapshot" && r.Method == "GET":
		s.handleSnapshot(w, r)

	case p == "/api/ip-rates" && r.Method == "GET":
		s.handleIPRates(w, r)

	case p == "/api/link-quality" && r.Method == "GET":
		s.handleLinkQuality(w, r)

	case p == "/api/dhcp/leases" && r.Method == "GET":
		s.handleDHCPLeases(w, r)

	case p == "/api/action" && r.Method == "POST":
		s.handleAction(w, r)

	case p == "/api/routeros/import-file" && r.Method == "POST":
		s.handleRouterOSImportFile(w, r)

	case (p == "/api/quicksetup/preview" || p == "/api/quicksetup/script" || p == "/api/quicksetup/apply") && r.Method == "POST":
		s.handleQuickSetup(w, r)

	case p == "/api/quicksetup/apply-script" && r.Method == "POST":
		s.handleApplyScript(w, r)

	case p == "/api/update/status" && r.Method == "GET":
		s.handleUpdateStatus(w, r)

	case p == "/api/firmware/progress" && r.Method == "GET":
		s.handleFwProgress(w, r)

	case p == "/api/update/check" && r.Method == "POST":
		s.handleUpdateCheck(w, r)

	case p == "/api/update/config" && r.Method == "POST":
		s.handleUpdateConfig(w, r)

	case p == "/api/update/self/status" && r.Method == "GET":
		s.handleSelfUpdate(w, r)

	case p == "/api/update/download" && r.Method == "POST":
		s.err(w, 400, "Docker 部署请直接拉取新镜像，无需下载安装包")

	case p == "/api/update/self/apply" && r.Method == "POST":
		s.handleSelfUpdate(w, r)

	case p == "/api/wifi/scan" && r.Method == "POST":
		s.handleWifiScan(w, r)

	case p == "/api/link-quality/netwatch" && r.Method == "POST":
		s.handleQualityNetwatch(w, r)

	case p == "/api/settings" && (r.Method == "GET" || r.Method == "POST"):
		s.handleSettings(w, r)

	case p == "/api/data-policy" && (r.Method == "GET" || r.Method == "POST"):
		s.handleDataPolicy(w, r)

	case p == "/api/notify":
		s.handleNotify(w, r)

	case p == "/api/notify/test" && r.Method == "POST":
		s.handleNotifyTest(w, r)

	case p == "/api/notify/dispatch" && r.Method == "POST":
		s.handleNotifyDispatch(w, r)

	case p == "/api/family/avatar" && (r.Method == "GET" || r.Method == "POST" || r.Method == "DELETE"):
		s.handleFamilyAvatar(w, r)

	case p == "/api/topology" && (r.Method == "GET" || r.Method == "POST"):
		s.handleTopology(w, r)

	case p == "/api/topology/icons" && r.Method == "GET":
		s.handleTopologyIcons(w, r)

	case (p == "/api/topology/icon" || p == "/api/topology/icon/delete" || p == "/api/topology/icon/rename") && r.Method == "POST":
		s.handleTopologyIcons(w, r)

	case strings.HasPrefix(p, "/api/topology/icon/") && r.Method == "GET":
		s.serveTopologyIcon(w, r)

	case p == "/api/backup/config" && (r.Method == "GET" || r.Method == "POST"):
		s.handleBackupConfig(w, r)

	case p == "/api/backup/status" && r.Method == "GET":
		s.handleBackupStatus(w, r)

	case p == "/api/backup/files" && r.Method == "GET":
		s.handleBackupFiles(w, r)

	case p == "/api/backup/create" && r.Method == "POST":
		s.handleBackupCreate(w, r)

	case p == "/api/backup/remove" && r.Method == "POST":
		s.handleBackupRemove(w, r)

	case p == "/api/backup/download" && r.Method == "GET":
		s.handleBackupDownload(w, r)

	case p == "/api/config" && r.Method == "GET":
		s.handleConfigGet(w, r)

	case p == "/api/config" && r.Method == "POST":
		s.handleConfigPost(w, r)

	case p == "/api/webui/backup" && r.Method == "GET":
		s.handleBackup(w, r)

	case p == "/api/webui/restore" && r.Method == "POST":
		s.handleRestore(w, r)

	case p == "/api/user/avatar" && r.Method == "GET":
		user := r.URL.Query().Get("user")
		if user == "" {
			user = s.currentUser(r)
		}
		user = filepath.Base(user)
		dir := filepath.Join(s.cfg.DataDir, "user", "avatar")
		var fp string
		var mod time.Time
		for _, ext := range avatarExts {
			cand := filepath.Join(dir, user+ext)
			st, err := os.Stat(cand)
			if err != nil {
				continue
			}
			/* 兼容备份恢复后同名的多格式文件：始终返回最新写入的一张 */
			if fp == "" || st.ModTime().After(mod) {
				fp, mod = cand, st.ModTime()
			}
		}
		if fp == "" {
			w.WriteHeader(404)
			return
		}
		switch filepath.Ext(fp) {
		case ".gif":
			w.Header().Set("Content-Type", "image/gif")
		case ".webp":
			w.Header().Set("Content-Type", "image/webp")
		case ".jpg", ".jpeg":
			w.Header().Set("Content-Type", "image/jpeg")
		default:
			w.Header().Set("Content-Type", "image/png")
		}
		http.ServeFile(w, r, fp)

	case p == "/api/user/avatar" && r.Method == "POST":
		b, _ := s.readBody(r, 4<<20)
		data := s.str(b["data"])
		if !strings.HasPrefix(data, "data:image/") {
			s.err(w, 400, "图片格式不正确 / Invalid image")
			return
		}
		idx := strings.Index(data, ",")
		if idx < 0 {
			s.err(w, 400, "图片格式不正确 / Invalid image")
			return
		}
		raw, err := decodeBase64(data[idx+1:])
		if err != nil || len(raw) > 2<<20 {
			s.err(w, 400, "图片过大或格式错误 / Image too large")
			return
		}
		ext := avatarExt(raw)
		if ext == "" {
			s.err(w, 400, "仅支持 PNG / JPG / GIF / WebP 图片 / Unsupported image type")
			return
		}
		user := filepath.Base(s.currentUser(r))
		dir := filepath.Join(s.cfg.DataDir, "user", "avatar")
		os.MkdirAll(dir, 0700)
		if err := os.WriteFile(filepath.Join(dir, user+ext), raw, 0600); err != nil {
			s.err(w, 500, "保存头像失败 / Failed to save avatar")
			return
		}
		/* 同一账户只保留最新一张；切换格式时清掉旧扩展名，避免残留 */
		for _, e := range avatarExts {
			if e != ext {
				_ = os.Remove(filepath.Join(dir, user+e))
			}
		}
		s.json(w, 200, map[string]any{"ok": true, "user": user, "ext": ext, "url": "/api/user/avatar?user=" + user})

	default:
		// 未实现的接口明确报错，避免前端把假成功当真实结果。
		if strings.HasPrefix(p, "/api/") {
			s.json(w, 501, map[string]any{"ok": false, "error": "接口尚未实现 / not implemented", "path": p})
			return
		}
		http.NotFound(w, r)
	}
}

func (s *Server) usersPayload() []map[string]any {
	users, _ := s.cfg.DB.ListUsers()
	out := make([]map[string]any, 0, len(users))
	for _, u := range users {
		a := s.cfg.DB.EffectiveAccess(u.Username)
		out = append(out, map[string]any{
			"user": u.Username, "role": a.Role, "groups": a.Groups, "createdAt": u.CreatedAt,
		})
	}
	return out
}

var avatarExts = []string{".png", ".jpg", ".jpeg", ".gif", ".webp"}

/* 头像格式以文件头为准，忽略 data URL 声明，避免把 SVG 等可执行内容当头像存储 */
func avatarExt(raw []byte) string {
	switch {
	case len(raw) >= 8 && raw[0] == 0x89 && raw[1] == 'P' && raw[2] == 'N' && raw[3] == 'G':
		return ".png"
	case len(raw) >= 3 && raw[0] == 0xFF && raw[1] == 0xD8 && raw[2] == 0xFF:
		return ".jpg"
	case len(raw) >= 6 && (string(raw[:6]) == "GIF87a" || string(raw[:6]) == "GIF89a"):
		return ".gif"
	case len(raw) >= 12 && string(raw[:4]) == "RIFF" && string(raw[8:12]) == "WEBP":
		return ".webp"
	}
	return ""
}

func (s *Server) renameAvatar(oldName, newName string) {
	safe := func(v string) string {
		var b strings.Builder
		for _, c := range v {
			if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' {
				b.WriteRune(c)
			}
		}
		return b.String()
	}
	if safe(oldName) == safe(newName) {
		return
	}
	dir := filepath.Join(s.cfg.DataDir, "user", "avatar")
	for _, ext := range avatarExts {
		from := filepath.Join(dir, safe(oldName)+ext)
		to := filepath.Join(dir, safe(newName)+ext)
		if _, err := os.Stat(from); err != nil {
			continue
		}
		if _, err := os.Stat(to); os.IsNotExist(err) {
			_ = os.Rename(from, to)
		}
	}
}

func hasString(list []string, want string) bool {
	for _, v := range list {
		if v == want {
			return true
		}
	}
	return false
}

func toStringSlice(v any) []string {
	if v == nil {
		return nil
	}
	switch x := v.(type) {
	case []string:
		return x
	case []any:
		out := []string{}
		for _, item := range x {
			out = append(out, fmt.Sprint(item))
		}
		return out
	case string:
		if x == "" {
			return nil
		}
		return strings.Split(x, ",")
	}
	return nil
}

func toInt(v any) int64 {
	switch x := v.(type) {
	case float64:
		return int64(x)
	case int:
		return int64(x)
	case string:
		var n int64
		fmt.Sscan(x, &n)
		return n
	}
	return 0
}

func toBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		return x == "true" || x == "1"
	case float64:
		return x != 0
	}
	return false
}

func randomBase32(n int) string {
	return base32Encode(randomBytes(n))
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	cryptoRandRead(b)
	return b
}

func randomTokenHex(n int) string {
	return hexEncode(randomBytes(n))
}

func decodeBase64(s string) ([]byte, error) {
	return base64Decode(s)
}
