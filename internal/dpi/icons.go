package dpi

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
)

// 应用图标：data/dpi-icons/ 存图片，index.json 记录「应用 → 图标文件」绑定。
// 上传 / 去重 / 直拷目录识别的方式与拓扑图图标库（data/topology-icons）一致：
//   - WebUI 上传按内容哈希去重，文件名 icon_<hash12>.<ext>；
//   - 直接把图片拷进目录也能用：文件名（去扩展名）等于应用 id 时自动绑定。

const appIconDirName = "dpi-icons"

var (
	appIconNameRe = regexp.MustCompile(`(?i)^[A-Za-z0-9_\-\p{Han} .]+\.(png|jpe?g|webp|gif|svg)$`)
	appIconDataRe = regexp.MustCompile(`(?i)^data:image/(png|jpe?g|webp|gif|svg\+xml);base64,(.+)$`)
	appIconMu     sync.Mutex
)

type appIconMeta struct {
	Label     string `json:"label,omitempty"`
	Sha256    string `json:"sha256,omitempty"`
	Size      int64  `json:"size,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
}

type appIconIndex struct {
	Icons map[string]appIconMeta `json:"icons"`
	Apps  map[string]string      `json:"apps"` // app_id → 图标文件名
}

func (s *Service) appIconDir() string { return filepath.Join(s.DataDir, appIconDirName) }

func (s *Service) readAppIconIndex() appIconIndex {
	doc := appIconIndex{Icons: map[string]appIconMeta{}, Apps: map[string]string{}}
	if b, err := os.ReadFile(filepath.Join(s.appIconDir(), "index.json")); err == nil {
		_ = json.Unmarshal(b, &doc)
	}
	if doc.Icons == nil {
		doc.Icons = map[string]appIconMeta{}
	}
	if doc.Apps == nil {
		doc.Apps = map[string]string{}
	}
	return doc
}

func (s *Service) saveAppIconIndex(doc appIconIndex) error {
	dir := s.appIconDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(doc, "", "  ")
	tmp := filepath.Join(dir, "index.json.tmp")
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, "index.json"))
}

// resolveAppIcons 生成当前生效的「应用 → 图标 URL」映射：
// 显式绑定优先，其次把目录里以应用 id 命名的图片（如 youtube.png）自动绑定。
func (s *Service) resolveAppIcons(doc appIconIndex) map[string]string {
	out := map[string]string{}
	exists := func(name string) bool {
		st, err := os.Stat(filepath.Join(s.appIconDir(), name))
		return err == nil && !st.IsDir()
	}
	for app, name := range doc.Apps {
		if exists(name) {
			out[app] = "/api/dpi/icon/" + name
		}
	}
	entries, err := os.ReadDir(s.appIconDir())
	if err != nil {
		return out
	}
	cl := s.Classifier()
	for _, e := range entries {
		if e.IsDir() || !appIconNameRe.MatchString(e.Name()) {
			continue
		}
		base := strings.ToLower(strings.TrimSuffix(e.Name(), filepath.Ext(e.Name())))
		if !appIDRe.MatchString(base) || !cl.HasApp(base) {
			continue
		}
		if _, bound := out[base]; !bound {
			out[base] = "/api/dpi/icon/" + e.Name()
		}
	}
	return out
}

// apiIconsList 返回图标库与「应用 → 图标」映射（前端头像渲染用）。
func (s *Service) apiIconsList(w http.ResponseWriter) {
	appIconMu.Lock()
	doc := s.readAppIconIndex()
	apps := s.resolveAppIcons(doc)
	appIconMu.Unlock()
	writeJSON(w, 200, map[string]interface{}{"apps": apps, "icons": s.appIconList(doc, apps), "dir": "/data/" + appIconDirName + "/"})
}

func (s *Service) appIconList(doc appIconIndex, apps map[string]string) []map[string]interface{} {
	used := map[string][]string{}
	for app, url := range apps {
		name := url[strings.LastIndex(url, "/")+1:]
		used[name] = append(used[name], app)
	}
	out := []map[string]interface{}{}
	entries, err := os.ReadDir(s.appIconDir())
	if err != nil {
		return out
	}
	for _, e := range entries {
		if e.IsDir() || !appIconNameRe.MatchString(e.Name()) {
			continue
		}
		st, err := e.Info()
		if err != nil {
			continue
		}
		name := e.Name()
		meta := doc.Icons[name]
		ub := used[name]
		if ub == nil {
			ub = []string{}
		}
		sort.Strings(ub)
		label := meta.Label
		if label == "" {
			label = strings.TrimSuffix(name, filepath.Ext(name))
		}
		out = append(out, map[string]interface{}{
			"name": name, "url": "/api/dpi/icon/" + name, "label": label,
			"size": st.Size(), "mtime": st.ModTime().UTC().Format(time.RFC3339), "apps": ub,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		ui, uj := len(out[i]["apps"].([]string)), len(out[j]["apps"].([]string))
		if ui != uj {
			return ui > uj
		}
		return out[i]["name"].(string) < out[j]["name"].(string)
	})
	return out
}

// apiIconUpload 上传应用图标并绑定到 app_id（JSON：data=base64 数据 URL）。
func (s *Service) apiIconUpload(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Data     string `json:"data"`
		Label    string `json:"label"`
		FileName string `json:"fileName"`
		AppID    string `json:"app_id"`
	}
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20))
	if err := dec.Decode(&req); err != nil {
		writeErr(w, 400, "请求格式不正确")
		return
	}
	m := appIconDataRe.FindStringSubmatch(strings.TrimSpace(req.Data))
	if m == nil {
		writeErr(w, 400, "仅支持 PNG / JPEG / WebP / GIF / SVG 图片")
		return
	}
	raw, err := base64.StdEncoding.DecodeString(m[2])
	if err != nil {
		raw, err = base64.RawStdEncoding.DecodeString(m[2])
	}
	if err != nil || len(raw) == 0 {
		writeErr(w, 400, "图标内容不合法")
		return
	}
	if len(raw) > 900*1024 {
		writeErr(w, 400, "图片大小需在 900KB 以内")
		return
	}
	ext := strings.ToLower(m[1])
	if ext == "jpeg" {
		ext = "jpg"
	}
	if ext == "svg+xml" {
		ext = "svg"
	}
	sum := sha256.Sum256(raw)
	hash := hex.EncodeToString(sum[:])

	appIconMu.Lock()
	defer appIconMu.Unlock()
	dir := s.appIconDir()
	_ = os.MkdirAll(dir, 0o755)
	doc := s.readAppIconIndex()

	// 已登记图标按内容哈希去重
	name := ""
	for n, meta := range doc.Icons {
		if meta.Sha256 == hash {
			if _, err := os.Stat(filepath.Join(dir, n)); err == nil {
				name = n
				break
			}
		}
	}
	// 手动拷进目录的图片没有登记信息，补算哈希后再比对
	if name == "" {
		entries, _ := os.ReadDir(dir)
		icons := 0
		for _, e := range entries {
			n := e.Name()
			if e.IsDir() || !appIconNameRe.MatchString(n) {
				continue
			}
			icons++
			meta := doc.Icons[n]
			if meta.Sha256 != "" {
				continue
			}
			f, ferr := os.ReadFile(filepath.Join(dir, n))
			if ferr != nil || len(f) > 8<<20 {
				continue
			}
			h := sha256.Sum256(f)
			meta.Sha256 = hex.EncodeToString(h[:])
			if meta.Label == "" {
				meta.Label = strings.TrimSuffix(n, filepath.Ext(n))
			}
			meta.Size = int64(len(f))
			doc.Icons[n] = meta
			if meta.Sha256 == hash {
				name = n
				break
			}
		}
		if name == "" && icons >= 500 {
			writeErr(w, 400, "图标数量已达上限（500），请先清理不用的图标")
			return
		}
	}
	reused := name != ""
	if !reused {
		// 文件名要可读：优先用应用显示名（中文），其次 app_id / 上传文件名。
		label := ""
		if req.AppID != "" {
			if app := s.Classifier().AppInfo(req.AppID); app != nil {
				label = strings.TrimSpace(app.Name)
			}
		}
		if label == "" {
			label = strings.TrimSpace(req.Label)
		}
		if label == "" {
			label = strings.TrimSpace(req.FileName)
		}
		if label == "" {
			label = strings.TrimSpace(req.AppID)
		}
		base := strings.TrimSuffix(label, filepath.Ext(label))
		// 清洗成安全文件名：保留中文、字母、数字、_ - 空格，其余替换为 -
		base = strings.Map(func(r rune) rune {
			if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-' || r == ' ' || r == '.' {
				return r
			}
			return '-'
		}, base)
		base = strings.Trim(strings.TrimSpace(base), ".- ")
		if base == "" {
			base = req.AppID
		}
		if base == "" {
			base = "icon"
		}
		if rs := []rune(base); len(rs) > 60 {
			base = string(rs[:60])
		}
		name = base + "." + ext
		// 同名冲突：内容相同直接复用；不同则追加短哈希区分，避免覆盖
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			old, _ := os.ReadFile(filepath.Join(dir, name))
			oh := sha256.Sum256(old)
			if hex.EncodeToString(oh[:]) == hash {
				name = base + "." + ext
			} else {
				name = base + "-" + hash[:6] + "." + ext
			}
		}
		if err := os.WriteFile(filepath.Join(dir, name), raw, 0o644); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		doc.Icons[name] = appIconMeta{Label: label, Sha256: hash, Size: int64(len(raw)),
			CreatedAt: time.Now().UTC().Format(time.RFC3339)}
	}
	if req.AppID != "" {
		if !appIDRe.MatchString(req.AppID) || !s.Classifier().HasApp(req.AppID) {
			writeErr(w, 400, "应用不存在")
			return
		}
		doc.Apps[req.AppID] = name
	}
	if err := s.saveAppIconIndex(doc); err != nil {
		writeErr(w, 400, "写入图标索引失败："+err.Error())
		return
	}
	apps := s.resolveAppIcons(doc)
	writeJSON(w, 200, map[string]interface{}{"ok": true, "reused": reused, "name": name,
		"url": "/api/dpi/icon/" + name, "apps": apps, "icons": s.appIconList(doc, apps)})
}

// apiIconDelete：传 app_id 仅解除绑定；传 name 删除图片并解除所有引用。
func (s *Service) apiIconDelete(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name  string `json:"name"`
		AppID string `json:"app_id"`
	}
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	if err := dec.Decode(&req); err != nil {
		writeErr(w, 400, "请求格式不正确")
		return
	}
	appIconMu.Lock()
	defer appIconMu.Unlock()
	doc := s.readAppIconIndex()
	cleared := 0
	if req.AppID != "" {
		if _, ok := doc.Apps[req.AppID]; !ok {
			writeErr(w, 404, "该应用没有自定义图标")
			return
		}
		delete(doc.Apps, req.AppID)
	} else {
		name := filepath.Base(strings.TrimSpace(req.Name))
		if !appIconNameRe.MatchString(name) {
			writeErr(w, 400, "名称不合法")
			return
		}
		if _, err := os.Stat(filepath.Join(s.appIconDir(), name)); err != nil {
			writeErr(w, 404, "图标不存在")
			return
		}
		for app, n := range doc.Apps {
			if n == name {
				delete(doc.Apps, app)
				cleared++
			}
		}
		_ = os.Remove(filepath.Join(s.appIconDir(), name))
		delete(doc.Icons, name)
	}
	if err := s.saveAppIconIndex(doc); err != nil {
		writeErr(w, 500, "保存图标索引失败："+err.Error())
		return
	}
	apps := s.resolveAppIcons(doc)
	writeJSON(w, 200, map[string]interface{}{"ok": true, "cleared": cleared,
		"apps": apps, "icons": s.appIconList(doc, apps)})
}

// serveAppIcon 输出图标文件（内容按哈希命名，可长缓存；SVG 加 CSP 防脚本）。
func (s *Service) serveAppIcon(w http.ResponseWriter, r *http.Request) {
	name := filepath.Base(strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/api/dpi"), "/icon/"))
	if !appIconNameRe.MatchString(name) {
		http.NotFound(w, r)
		return
	}
	fp := filepath.Join(s.appIconDir(), name)
	st, err := os.Stat(fp)
	if err != nil || st.IsDir() {
		http.NotFound(w, r)
		return
	}
	ext := strings.ToLower(filepath.Ext(name))
	mime := "image/svg+xml"
	switch ext {
	case ".png":
		mime = "image/png"
	case ".gif":
		mime = "image/gif"
	case ".webp":
		mime = "image/webp"
	case ".jpg", ".jpeg":
		mime = "image/jpeg"
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "public, max-age=86400")
	if ext == ".svg" {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
	}
	http.ServeFile(w, r, fp)
}
