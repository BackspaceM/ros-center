package api

import (
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"
)

/*
成员 / 员工头像：按分析场景隔离目录，避免同名成员串图。
- home       → DataDir/family/avatar/       （家庭场景，沿用旧路径保持兼容）
- enterprise → DataDir/enterprise/avatar/   （企业场景，员工头像）
- 文件名即成员名（保留中文与常见符号），仅去掉路径穿越与文件系统非法字符。
- GET    /api/family/avatar?name=xxx&scene=home|enterprise  读取图片
- POST   /api/family/avatar          上传 {name, data:dataURL, scene}
- DELETE /api/family/avatar?name=xxx&scene=home|enterprise  删除头像（含该成员全部格式）
- scene 省略时按 home 处理，保证旧客户端 / 旧备份兼容。
*/

// avatarScene 归一化场景参数：仅 home / enterprise 有效，其余回落 home。
func avatarScene(v string) string {
	if v == "enterprise" {
		return "enterprise"
	}
	return "home"
}

func (s *Server) familyAvatarDir(scene string) string {
	if avatarScene(scene) == "enterprise" {
		return filepath.Join(s.cfg.DataDir, "enterprise", "avatar")
	}
	return filepath.Join(s.cfg.DataDir, "family", "avatar")
}

// safeFamilyName 把成员名转成安全文件名：保留中文/字母/数字及常见符号，
// 去掉路径分隔符、控制字符与 Windows 非法字符，避免路径穿越与落盘失败。
func safeFamilyName(name string) string {
	name = strings.TrimSpace(name)
	var b strings.Builder
	for _, r := range name {
		switch {
		case r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b.WriteRune('_')
		case unicode.IsControl(r) || r == 0:
			continue
		case r == '.' && b.Len() == 0:
			// 防止以点开头（隐藏文件 / .. 穿越）
			continue
		default:
			b.WriteRune(r)
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" || out == ".." {
		return ""
	}
	// 限制长度，避免超长文件名（按 rune 截断）
	rs := []rune(out)
	if len(rs) > 80 {
		out = strings.TrimSpace(string(rs[:80]))
	}
	return out
}

func (s *Server) findFamilyAvatar(name, scene string) (string, time.Time) {
	dir := s.familyAvatarDir(scene)
	base := filepath.Join(dir, name)
	var fp string
	var mod time.Time
	for _, ext := range avatarExts {
		cand := base + ext
		st, err := os.Stat(cand)
		if err != nil {
			continue
		}
		if fp == "" || st.ModTime().After(mod) {
			fp, mod = cand, st.ModTime()
		}
	}
	return fp, mod
}

func (s *Server) handleFamilyAvatar(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case "GET":
		name := safeFamilyName(r.URL.Query().Get("name"))
		if name == "" {
			w.WriteHeader(404)
			return
		}
		scene := avatarScene(r.URL.Query().Get("scene"))
		fp, _ := s.findFamilyAvatar(name, scene)
		if fp == "" {
			w.WriteHeader(404)
			return
		}
		setImageContentType(w, fp)
		http.ServeFile(w, r, fp)

	case "POST":
		b, _ := s.readBody(r, 4<<20)
		name := safeFamilyName(s.str(b["name"]))
		if name == "" {
			s.err(w, 400, "成员名不合法 / Invalid member name")
			return
		}
		scene := avatarScene(s.str(b["scene"]))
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
			s.err(w, 400, "仅支持 PNG / JPG / GIF / WebP / Unsupported image type")
			return
		}
		dir := s.familyAvatarDir(scene)
		if err := os.MkdirAll(dir, 0700); err != nil {
			s.err(w, 500, "创建头像目录失败 / Failed to create directory")
			return
		}
		if err := os.WriteFile(filepath.Join(dir, name+ext), raw, 0600); err != nil {
			s.err(w, 500, "保存头像失败 / Failed to save avatar")
			return
		}
		// 同一成员只保留最新一张；换格式时清理旧扩展名
		for _, e := range avatarExts {
			if e != ext {
				_ = os.Remove(filepath.Join(dir, name+e))
			}
		}
		s.json(w, 200, map[string]any{
			"ok": true, "name": name, "ext": ext, "scene": scene,
			"url": "/api/family/avatar?name=" + url.QueryEscape(name) + "&scene=" + scene,
		})

	case "DELETE":
		name := safeFamilyName(r.URL.Query().Get("name"))
		if name == "" {
			s.err(w, 400, "成员名不合法 / Invalid member name")
			return
		}
		scene := avatarScene(r.URL.Query().Get("scene"))
		dir := s.familyAvatarDir(scene)
		for _, ext := range avatarExts {
			_ = os.Remove(filepath.Join(dir, name+ext))
		}
		s.json(w, 200, map[string]any{"ok": true})

	default:
		s.err(w, 405, "method not allowed")
	}
}

func setImageContentType(w http.ResponseWriter, fp string) {
	switch strings.ToLower(filepath.Ext(fp)) {
	case ".gif":
		w.Header().Set("Content-Type", "image/gif")
	case ".webp":
		w.Header().Set("Content-Type", "image/webp")
	case ".jpg", ".jpeg":
		w.Header().Set("Content-Type", "image/jpeg")
	default:
		w.Header().Set("Content-Type", "image/png")
	}
}
