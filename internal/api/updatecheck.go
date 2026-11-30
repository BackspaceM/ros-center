package api

/* 更新检查：按运行方式（桌面版 / Docker 版）选择更新源并真实拉取发布信息。
   支持 GitHub Releases、Docker Hub 标签接口，以及同结构 JSON 的自定义端点与 HTTP CONNECT 代理。
   只做「检查」，不替换运行中的程序或容器。 */

import (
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
	"runtime"
	"strconv"
	"strings"
	"time"
)

const updateRepo = "BackspaceM/ros-center"

var (
	urlSecretRe  = regexp.MustCompile(`(//[^/@:]+):[^@]*@`)
	imageSafeRe  = regexp.MustCompile(`[^A-Za-z0-9_.\-/]`)
	tagSafeRe    = regexp.MustCompile(`[^A-Za-z0-9_.\-]`)
	semverTagRe  = regexp.MustCompile(`^v?\d+(\.\d+){1,3}$`)
	updateHTTPRe = regexp.MustCompile(`^https?://`)
)

func detectRuntimeKind() string {
	switch v := strings.ToLower(strings.TrimSpace(os.Getenv("ROS_CENTER_RUNTIME"))); v {
	case "docker", "desktop", "source":
		return v
	}
	if _, err := os.Stat("/.dockerenv"); err == nil {
		return "docker"
	}
	return "desktop"
}

func updateDefaults() map[string]any {
	return map[string]any{
		"enabled": true, "autoApply": false,
		"source": "auto", "intervalHours": 24, "channel": "stable",
		"endpoint": "", "proxy": "", "image": "backspacem/ros-center", "tag": "latest",
	}
}

/* auto = 按运行方式自动识别：Docker 版从 Docker Hub 检查镜像，桌面版从 GitHub 检查安装包 */
func editionDefaultSource(kind string) string {
	if kind == "docker" {
		return "dockerhub"
	}
	return "github"
}

func normalizeSource(v any) string {
	switch src := strings.ToLower(strings.TrimSpace(anyStr(v))); src {
	case "dockerhub", "github":
		return src
	}
	return "auto"
}

func effectiveSourceFor(cfg map[string]any) string {
	if src := normalizeSource(cfg["source"]); src != "auto" {
		return src
	}
	return editionDefaultSource(detectRuntimeKind())
}

func maskURLSecret(u string) string { return urlSecretRe.ReplaceAllString(u, "$1:***@") }

func anyStr(v any) string {
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

func (s *Server) updateStateFile() string {
	return filepath.Join(s.cfg.DataDir, "update-state.json")
}

func (s *Server) loadUpdateState() map[string]any {
	out := map[string]any{}
	if b, err := os.ReadFile(s.updateStateFile()); err == nil {
		_ = json.Unmarshal(b, &out)
	}
	return out
}

func (s *Server) saveUpdateState(state map[string]any) {
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return
	}
	_ = os.WriteFile(s.updateStateFile(), raw, 0600)
}

/* 读取更新配置；mask=true 时代理密码以 *** 返回，避免回显到浏览器 */
func (s *Server) updateConfig(mask bool) map[string]any {
	state := s.loadUpdateState()
	cfg := updateDefaults()
	/* 兼容旧版写在顶层的键（旧 handleUpdateConfig 的格式），规范 config 优先；
	   旧桩默认写入的顶层 source 不代表用户选择，忽略并由运行方式自动识别 */
	for k, v := range state {
		if k == "config" || k == "status" || k == "source" {
			continue
		}
		cfg[k] = v
	}
	canonical, _ := state["config"].(map[string]any)
	if canonical != nil {
		for k, x := range canonical {
			cfg[k] = x
		}
	}
	cfg["source"] = normalizeSource(cfg["source"])
	cfg["effectiveSource"] = effectiveSourceFor(cfg)
	if canonical != nil {
		cfg["configSource"] = "webui"
	} else {
		cfg["configSource"] = "default"
	}
	cfg["effectiveEndpoint"] = maskURLSecret(endpointForSource(cfg, anyStr(cfg["effectiveSource"])))
	if mask {
		if raw, ok := cfg["proxy"].(string); ok {
			cfg["proxy"] = maskURLSecret(raw)
		}
	}
	return cfg
}

/* 只持久化规范字段，避免把旧顶层键或运行时附加字段写回 config */
func canonicalUpdateConfig(cfg map[string]any) map[string]any {
	saved := map[string]any{}
	for _, k := range []string{"enabled", "autoApply", "source", "intervalHours", "channel", "endpoint", "proxy", "image", "tag"} {
		saved[k] = cfg[k]
	}
	return saved
}

func (s *Server) persistedUpdateStatus() map[string]any {
	if st, ok := s.loadUpdateState()["status"].(map[string]any); ok {
		return st
	}
	return map[string]any{}
}

func toBoolVal(v any, def bool) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		b, err := strconv.ParseBool(strings.TrimSpace(x))
		if err == nil {
			return b
		}
	case float64:
		return x != 0
	}
	return def
}

func toIntVal(v any, def int) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
			return n
		}
	}
	return def
}

func firstStr(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			if str := strings.TrimSpace(fmt.Sprint(v)); str != "" {
				return str
			}
		}
	}
	return ""
}

func clipText(s string, n int) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

/* ---------- 版本比较：兼容 v2.0.1 / 2.0.1 前缀写法 ---------- */

func versionParts(v string) []int {
	s := strings.ToLower(strings.TrimSpace(v))
	s = strings.TrimPrefix(s, "go-")
	s = strings.TrimPrefix(s, "v")
	if s == "" {
		return nil
	}
	var out []int
	for _, seg := range strings.Split(s, ".") {
		digits, n := 0, 0
		for _, r := range seg {
			if r < '0' || r > '9' {
				break
			}
			n = n*10 + int(r-'0')
			digits++
		}
		if digits == 0 {
			return nil
		}
		out = append(out, n)
	}
	return out
}

func compareVersions(a, b string) (int, bool) {
	A, B := versionParts(a), versionParts(b)
	if len(A) == 0 || len(B) == 0 {
		return 0, false
	}
	n := len(A)
	if len(B) > n {
		n = len(B)
	}
	for i := 0; i < n; i++ {
		x, y := 0, 0
		if i < len(A) {
			x = A[i]
		}
		if i < len(B) {
			y = B[i]
		}
		if x > y {
			return 1, true
		}
		if x < y {
			return -1, true
		}
	}
	return 0, true
}

/* ---------- HTTP（直连或 HTTP CONNECT 代理），8 秒超时 ---------- */

func friendlyNetErr(err error) string {
	if err == nil {
		return ""
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return "DNS 解析失败（" + dnsErr.Name + "）· 请检查网络 / DNS，或配置代理 / 镜像源"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "请求超时 · 请检查网络，或配置代理 / 镜像源"
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		return "网络连接失败（" + opErr.Error() + "）· 请检查网络，或配置代理 / 镜像源"
	}
	msg := err.Error()
	if strings.Contains(msg, "Client.Timeout") || strings.Contains(msg, "context deadline exceeded") {
		return "请求超时 · 请检查网络，或配置代理 / 镜像源"
	}
	if strings.Contains(msg, "certificate") || strings.Contains(msg, "x509") {
		return "HTTPS 证书校验失败 · 请检查代理或镜像源（" + clipText(msg, 120) + "）"
	}
	return msg
}

func fetchJSON(rawURL, proxy string, timeout time.Duration) (any, error) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("更新源地址无效，仅支持 http(s) URL")
	}
	tr := &http.Transport{TLSHandshakeTimeout: timeout}
	if proxy != "" {
		pu, perr := url.Parse(proxy)
		if perr != nil || pu.Host == "" || pu.Scheme != "http" {
			return nil, errors.New("代理仅支持 http://[user:pass@]host:port")
		}
		tr.Proxy = http.ProxyURL(pu)
	}
	client := &http.Client{Timeout: timeout, Transport: tr}
	req, err := http.NewRequest("GET", rawURL, nil)
	if err != nil {
		return nil, errors.New("更新源地址无效")
	}
	req.Header.Set("User-Agent", "ros-center-updater/1.0")
	req.Header.Set("Accept", "application/vnd.github+json, application/json, */*")
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New(friendlyNetErr(err))
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("更新源返回 HTTP %d · %s", resp.StatusCode, clipText(string(body), 140))
	}
	var out any
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, fmt.Errorf("更新源返回内容不是 JSON · %s", clipText(string(body), 100))
	}
	return out, nil
}

func endpointForSource(cfg map[string]any, src string) string {
	if ep := strings.TrimSpace(anyStr(cfg["endpoint"])); ep != "" {
		return ep
	}
	img := strings.TrimSpace(anyStr(cfg["image"]))
	if img == "" {
		img = "backspacem/ros-center"
	}
	if src == "dockerhub" {
		return "https://hub.docker.com/v2/repositories/" + img + "/tags?page_size=100"
	}
	if strings.EqualFold(anyStr(cfg["channel"]), "all") {
		return "https://api.github.com/repos/" + updateRepo + "/releases?per_page=10"
	}
	return "https://api.github.com/repos/" + updateRepo + "/releases/latest"
}

/* ---------- 解析各更新源返回 ---------- */

func parseGitHubRelease(o map[string]any) map[string]any {
	out := map[string]any{
		"version":     strings.TrimSpace(anyStr(o["tag_name"])),
		"name":        anyStr(o["name"]),
		"publishedAt": anyStr(o["published_at"]),
		"url":         anyStr(o["html_url"]),
		"notes":       clipText(anyStr(o["body"]), 2000),
	}
	if arr, ok := o["assets"].([]any); ok {
		assets := make([]map[string]any, 0, len(arr))
		for _, it := range arr {
			a, ok := it.(map[string]any)
			if !ok {
				continue
			}
			assets = append(assets, map[string]any{
				"name": anyStr(a["name"]), "size": toIntVal(a["size"], 0), "url": anyStr(a["browser_download_url"]),
			})
		}
		out["assets"] = assets
	}
	return out
}

func parseDockerHubRelease(o map[string]any, cfg map[string]any) (map[string]any, error) {
	tagName := strings.TrimSpace(anyStr(cfg["tag"]))
	if tagName == "" {
		tagName = "latest"
	}
	list, _ := o["results"].([]any)
	var target map[string]any
	var semvers []string
	for _, it := range list {
		t, ok := it.(map[string]any)
		if !ok {
			continue
		}
		name := anyStr(t["name"])
		if target == nil && name == tagName {
			target = t
		}
		if semverTagRe.MatchString(name) {
			semvers = append(semvers, name)
		}
	}
	if target == nil {
		if len(list) > 0 {
			target, _ = list[0].(map[string]any)
		} else if anyStr(o["name"]) != "" || anyStr(o["digest"]) != "" {
			target = o /* 自定义镜像源返回的单条记录 */
		}
	}
	if target == nil {
		return nil, errors.New("Docker Hub 未返回可用标签")
	}
	best := ""
	for _, v := range semvers {
		if best == "" {
			best = v
			continue
		}
		if c, ok := compareVersions(v, best); ok && c > 0 {
			best = v
		}
	}
	version := best
	if version == "" {
		version = anyStr(target["name"])
	}
	return map[string]any{
		"version":     version,
		"digest":      anyStr(target["digest"]),
		"publishedAt": firstStr(target, "last_updated", "tag_last_pushed"),
		"url":         "https://hub.docker.com/r/" + anyStr(cfg["image"]) + "/tags?name=" + url.QueryEscape(tagName),
		"notes":       "",
	}, nil
}

func parseManifestRelease(o map[string]any) (map[string]any, bool) {
	v := firstStr(o, "version", "latest", "tag")
	if v == "" {
		return nil, false
	}
	out := map[string]any{"version": v}
	if str := firstStr(o, "publishedAt", "published_at", "last_updated", "tag_last_pushed", "date"); str != "" {
		out["publishedAt"] = str
	}
	if str := firstStr(o, "notes", "body", "changelog"); str != "" {
		out["notes"] = clipText(str, 2000)
	}
	if str := firstStr(o, "url", "html_url", "page"); str != "" {
		out["url"] = str
	}
	return out, true
}

func parseLatestRelease(data any, cfg map[string]any) (map[string]any, error) {
	wantPre := strings.EqualFold(anyStr(cfg["channel"]), "all")
	switch v := data.(type) {
	case []any:
		var pick map[string]any
		for _, it := range v {
			o, ok := it.(map[string]any)
			if !ok || anyStr(o["tag_name"]) == "" {
				continue
			}
			if b, _ := o["draft"].(bool); b {
				continue
			}
			if !wantPre {
				if b, _ := o["prerelease"].(bool); b {
					continue
				}
			}
			pick = o
			break
		}
		if pick == nil && len(v) > 0 {
			pick, _ = v[0].(map[string]any)
		}
		if pick == nil {
			return nil, errors.New("更新源未返回可用的发布记录")
		}
		return parseGitHubRelease(pick), nil
	case map[string]any:
		if _, ok := v["results"].([]any); ok {
			return parseDockerHubRelease(v, cfg)
		}
		if anyStr(v["tag_name"]) != "" {
			return parseGitHubRelease(v), nil
		}
		if out, ok := parseManifestRelease(v); ok {
			return out, nil
		}
		return nil, errors.New("更新源返回数据格式异常")
	}
	return nil, errors.New("更新源返回数据格式异常")
}

/* ---------- 状态与运行时 ---------- */

func (s *Server) updateRuntimeObject() map[string]any {
	kind := detectRuntimeKind()
	return map[string]any{
		"runtime": kind, "selfUpdate": kind, "version": s.cfg.Version,
		"platform": runtime.GOOS + "/" + runtime.GOARCH, "repo": updateRepo,
		"defaultSource": editionDefaultSource(kind),
	}
}

func (s *Server) updateLimits(cfg map[string]any) map[string]any {
	kind := detectRuntimeKind()
	img := strings.TrimSpace(anyStr(cfg["image"]))
	if img == "" {
		img = "backspacem/ros-center"
	}
	tag := strings.TrimSpace(anyStr(cfg["tag"]))
	if tag == "" {
		tag = "latest"
	}
	return map[string]any{
		"selfReplace": false, "selfUpdateKind": kind, "source": effectiveSourceFor(cfg),
		"dockerCommand": "docker pull " + img + ":" + tag + " && docker compose up -d",
	}
}

func (s *Server) updateStatus() map[string]any {
	kind := detectRuntimeKind()
	cfg := s.updateConfig(false)
	st := map[string]any{
		"ok": true, "currentVersion": s.cfg.Version,
		"latest": map[string]any{}, "hasUpdate": false, "checkedAt": int64(0),
		"error": "", "state": "idle", "edition": kind,
		"source": effectiveSourceFor(cfg), "comparable": true, "reason": "",
		"busy": false, "progress": nil,
	}
	persisted := s.persistedUpdateStatus()
	for k, x := range persisted {
		st[k] = x
	}
	/* 当前版本永远以运行中的二进制为准；旧版本写入的「最新=当时自身」记录视为无效 */
	st["currentVersion"] = s.cfg.Version
	st["edition"] = kind
	latest, _ := st["latest"].(map[string]any)
	latestV := ""
	if latest != nil {
		latestV = anyStr(latest["version"])
	}
	oldCur := anyStr(persisted["currentVersion"])
	if latestV == "" || (oldCur != "" && oldCur != s.cfg.Version && latestV == oldCur) {
		st["latest"] = map[string]any{}
		st["hasUpdate"] = false
		st["checkedAt"] = int64(0)
		st["state"] = "idle"
		st["reason"] = ""
		st["error"] = ""
	} else if cmp, ok := compareVersions(latestV, s.cfg.Version); ok {
		st["hasUpdate"] = cmp > 0
		st["comparable"] = true
		if cmp > 0 {
			st["reason"] = "new-version"
		} else {
			st["reason"] = "up-to-date"
		}
	}
	return st
}

func (s *Server) handleUpdateStatus(w http.ResponseWriter, r *http.Request) {
	cfg := s.updateConfig(false)
	s.json(w, 200, map[string]any{
		"config":  s.updateConfig(true),
		"status":  s.updateStatus(),
		"runtime": s.updateRuntimeObject(),
		"limits":  s.updateLimits(cfg),
		"go":      true,
	})
}

func (s *Server) handleUpdateCheck(w http.ResponseWriter, r *http.Request) {
	cfg := s.updateConfig(false)
	kind := detectRuntimeKind()
	src := effectiveSourceFor(cfg)
	endpoint := endpointForSource(cfg, src)
	proxy := strings.TrimSpace(anyStr(cfg["proxy"]))
	checkedAt := time.Now().UnixMilli()
	st := map[string]any{
		"ok": true, "currentVersion": s.cfg.Version, "latest": map[string]any{},
		"hasUpdate": false, "checkedAt": checkedAt, "error": "",
		"state": "ok", "edition": kind, "source": src,
		"comparable": true, "reason": "",
		"endpoint": maskURLSecret(endpoint), "viaProxy": proxy != "",
	}
	data, err := fetchJSON(endpoint, proxy, 8*time.Second)
	/* 自动识别模式下默认源网络不可达时，回退到另一官方源再试一次 */
	if err != nil && normalizeSource(cfg["source"]) == "auto" && strings.TrimSpace(anyStr(cfg["endpoint"])) == "" {
		alt := "github"
		if src == "github" {
			alt = "dockerhub"
		}
		altEP := endpointForSource(cfg, alt)
		if altData, altErr := fetchJSON(altEP, proxy, 8*time.Second); altErr == nil {
			data, err = altData, nil
			st["fallbackFrom"] = src
			st["endpoint"] = maskURLSecret(altEP)
			src = alt
			st["source"] = alt
		}
	}
	if err != nil {
		st["ok"] = false
		st["state"] = "error"
		st["error"] = err.Error()
		returnStatus := s.finishUpdateCheck(st)
		s.json(w, 200, map[string]any{
			"ok": true, "status": returnStatus, "config": s.updateConfig(true),
			"runtime": s.updateRuntimeObject(), "go": true,
		})
		return
	}
	latest, perr := parseLatestRelease(data, cfg)
	if perr != nil {
		st["ok"] = false
		st["state"] = "error"
		st["error"] = perr.Error()
	} else {
		st["latest"] = latest
		lv := anyStr(latest["version"])
		if cmp, ok := compareVersions(lv, s.cfg.Version); ok {
			st["comparable"] = true
			st["hasUpdate"] = cmp > 0
			if cmp > 0 {
				st["reason"] = "new-version"
			} else {
				st["reason"] = "up-to-date"
			}
		} else if src == "dockerhub" {
			/* 镜像标签不是语义化版本：用 tag 的 digest 变化判定是否有新构建 */
			st["comparable"] = false
			prevLatest, _ := s.persistedUpdateStatus()["latest"].(map[string]any)
			prevDigest, newDigest := "", anyStr(latest["digest"])
			if prevLatest != nil {
				prevDigest = anyStr(prevLatest["digest"])
			}
			if prevDigest != "" && newDigest != "" && prevDigest != newDigest {
				st["hasUpdate"] = true
				st["reason"] = "new-build"
			} else if prevDigest == "" {
				st["reason"] = "baseline"
			} else {
				st["reason"] = "same-build"
			}
		} else {
			st["comparable"] = false
			st["reason"] = "unparsable-version"
		}
	}
	returnStatus := s.finishUpdateCheck(st)
	s.json(w, 200, map[string]any{
		"ok": true, "status": returnStatus, "config": s.updateConfig(true),
		"runtime": s.updateRuntimeObject(), "go": true,
	})
}

func (s *Server) finishUpdateCheck(st map[string]any) map[string]any {
	state := map[string]any{"config": canonicalUpdateConfig(s.updateConfig(false)), "status": st}
	s.saveUpdateState(state)
	return st
}

func (s *Server) handleUpdateConfig(w http.ResponseWriter, r *http.Request) {
	b, _ := s.readBody(r, 1<<20)
	cfg := s.updateConfig(false)
	for _, k := range []string{"enabled", "autoApply", "source", "intervalHours", "channel", "endpoint", "proxy", "image", "tag"} {
		if v, ok := b[k]; ok {
			cfg[k] = v
		}
	}
	cfg["source"] = normalizeSource(cfg["source"])
	if strings.EqualFold(anyStr(cfg["channel"]), "all") {
		cfg["channel"] = "all"
	} else {
		cfg["channel"] = "stable"
	}
	interval := toIntVal(cfg["intervalHours"], 24)
	if interval < 1 {
		interval = 1
	}
	if interval > 720 {
		interval = 720
	}
	cfg["intervalHours"] = interval
	cfg["enabled"] = toBoolVal(cfg["enabled"], true)
	cfg["autoApply"] = toBoolVal(cfg["autoApply"], false)
	ep := strings.TrimSpace(anyStr(cfg["endpoint"]))
	if ep != "" && !updateHTTPRe.MatchString(ep) {
		s.err(w, 400, "镜像源地址必须是 http(s) URL")
		return
	}
	cfg["endpoint"] = ep
	px := strings.TrimSpace(anyStr(cfg["proxy"]))
	if strings.Contains(px, "***") {
		px = strings.TrimSpace(anyStr(s.updateConfig(false)["proxy"]))
	}
	if px != "" {
		pu, perr := url.Parse(px)
		if perr != nil || pu.Host == "" || pu.Scheme != "http" {
			s.err(w, 400, "代理仅支持 http://[user:pass@]host:port")
			return
		}
	}
	cfg["proxy"] = px
	img := strings.TrimSpace(imageSafeRe.ReplaceAllString(anyStr(cfg["image"]), ""))
	if img == "" {
		img = "backspacem/ros-center"
	}
	cfg["image"] = img
	tag := strings.TrimSpace(tagSafeRe.ReplaceAllString(anyStr(cfg["tag"]), ""))
	if tag == "" {
		tag = "latest"
	}
	cfg["tag"] = tag
	state := map[string]any{"config": canonicalUpdateConfig(cfg)}
	if st, ok := s.loadUpdateState()["status"]; ok {
		state["status"] = st
	}
	s.saveUpdateState(state)
	s.json(w, 200, map[string]any{"ok": true, "config": s.updateConfig(true)})
}

/* 读取更新能力：Docker 探测 socket/容器/数据卷；桌面探测目录可写；源码不支持 */
func (s *Server) updateCapabilities() (kind string, docker dockerInfo, desktop desktopInfo) {
	kind = detectRuntimeKind()
	if kind == "docker" {
		docker = probeDocker()
	} else if kind == "desktop" {
		desktop = detectDesktop()
	}
	return
}

func (s *Server) handleSelfUpdate(w http.ResponseWriter, r *http.Request) {
	kind, dk, dt := s.updateCapabilities()
	base := map[string]any{"kind": kind, "go": true,
		"runtime": map[string]any{"runtime": kind, "version": s.cfg.Version}}

	/* status / result：只读返回能力、进度与上次结果 */
	if r.URL.Path == "/api/update/self/status" || r.URL.Path == "/api/update/self/result" {
		available, reason := false, ""
		if kind == "docker" {
			// 应用内替换更新不依赖 docker.sock，只看二进制可写 + 自动重启策略
			available, reason = dk.InplaceAvailable, dk.InplaceReason
		} else if kind == "desktop" {
			available, reason = dt.Available, dt.Reason
		} else {
			reason = "源码运行不支持应用内更新，请在服务端执行 git pull 后重启"
		}
		st := s.updateStatus()
		out := map[string]any{
			"ok": true, "available": available, "reason": reason,
			"docker": dk, "desktop": dt,
			"busy": toBoolVal(st["busy"], false),
			"result": s.readUpdateResult(),
			"progress": st["progress"],
		}
		for k, v := range base {
			out[k] = v
		}
		s.json(w, 200, out)
		return
	}

	/* apply：真正执行更新。clear：清除上次结果与标记 */
	if r.URL.Path == "/api/update/self/clear" {
		s.clearUpdateIO()
		s.setUpdateBusy(false, "", "")
		s.json(w, 200, map[string]any{"ok": true, "cleared": true, "go": true})
		return
	}
	if kind == "source" {
		s.err(w, 400, "源码运行不支持应用内更新")
		return
	}
	cfg := s.updateConfig(false)
	status := s.updateStatus()
	latest, _ := status["latest"].(map[string]any)
	version := anyStr(latest["version"])
	body, _ := s.readBody(r, 1<<20)
	force := toBoolVal(body["force"], false)
	if !toBoolVal(status["hasUpdate"], false) && !force {
		s.err(w, 400, "当前没有可用更新")
		return
	}
	if toBoolVal(status["busy"], false) {
		s.err(w, 409, "更新正在进行中，请稍候")
		return
	}
	var res map[string]any
	var err error
	if kind == "docker" {
		if !dk.InplaceAvailable {
			s.err(w, 400, dk.InplaceReason)
			return
		}
		res, err = s.applyDockerInplaceUpdate(cfg, version)
	} else {
		if !dt.Available {
			s.err(w, 400, dt.Reason)
			return
		}
		res, err = s.applyDesktopUpdate(cfg, latest, version)
	}
	if err != nil {
		s.err(w, 500, err.Error())
		return
	}
	for k, v := range base {
		res[k] = v
	}
	s.json(w, 200, res)
}
