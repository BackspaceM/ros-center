package api

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// RouterOS 版本能力规则：数据源是 data/ros-schema/capabilities.json，
// 与前端 ros-caps.js 的离线兜底规则保持一致，由 tools/ros_schema.py check 校验。
type capabilityRule struct {
	Capability   string   `json:"capability"`
	IntroducedIn int      `json:"introducedIn"`
	Sections     []string `json:"sections"`
	Fields       []string `json:"fields"`
	HideSection  bool     `json:"hideSection"`
}

type capabilitiesDoc struct {
	FieldRules []capabilityRule `json:"fieldRules"`
	Meta       struct {
		SchemaVersion string `json:"schemaVersion"`
		Status        string `json:"status"`
	} `json:"meta"`
}

type schemaCompat struct {
	Major             int      `json:"major"`
	SchemaVersion     string   `json:"schemaVersion"`
	HiddenFields      int      `json:"hiddenFields"`
	HiddenSections    int      `json:"hiddenSections"`
	HiddenFieldList   []string `json:"hiddenFieldList,omitempty"`
	HiddenSectionList []string `json:"hiddenSectionList,omitempty"`
}

var rosVersionRe = regexp.MustCompile(`(\d+)`)

// rosMajorOf 从 "6.49.22" / "v7.25.2" 中解析主版本号；无法解析返回 0（保守：不过滤）。
func rosMajorOf(v string) int {
	m := rosVersionRe.FindStringSubmatch(strings.TrimSpace(v))
	if m == nil {
		return 0
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return 0
	}
	return n
}

func loadCapabilities(publicDir, dataDir string) *capabilitiesDoc {
	dir := os.Getenv("CATALOG_DIR")
	candidates := []string{
		filepath.Join(dir, "capabilities.json"),
		"/app/ros-schema/capabilities.json",
		filepath.Join(filepath.Dir(publicDir), "ros-schema", "capabilities.json"),
		filepath.Join(publicDir, "ros-schema", "capabilities.json"),
		filepath.Join(dataDir, "ros-schema", "capabilities.json"),
	}
	for _, fp := range candidates {
		if dir == "" && fp == "capabilities.json" {
			continue
		}
		b, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		var doc capabilitiesDoc
		if err := json.Unmarshal(b, &doc); err == nil && len(doc.FieldRules) > 0 {
			return &doc
		}
	}
	return nil
}

// buildVersionedCatalog 按主版本裁剪 catalog.json，并附上 _compat 元信息。
// 只做有确凿依据的减法（与 ros-caps.js 同规则）：未标注字段一律保留。
func buildVersionedCatalog(catalog []byte, major int, caps *capabilitiesDoc) ([]byte, schemaCompat, error) {
	var doc map[string]any
	if err := json.Unmarshal(catalog, &doc); err != nil {
		return nil, schemaCompat{}, err
	}
	compat := schemaCompat{Major: major}
	if caps != nil {
		compat.SchemaVersion = caps.Meta.SchemaVersion
	}
	excluded := map[string]map[string]bool{}
	hiddenSections := map[string]bool{}
	if caps != nil && major > 0 {
		for _, rule := range caps.FieldRules {
			if major >= rule.IntroducedIn {
				continue
			}
			if rule.HideSection {
				for _, sid := range rule.Sections {
					hiddenSections[sid] = true
				}
				continue
			}
			for _, sid := range rule.Sections {
				if excluded[sid] == nil {
					excluded[sid] = map[string]bool{}
				}
				for _, key := range rule.Fields {
					excluded[sid][key] = true
				}
			}
		}
	}
	sections, _ := doc["sections"].([]any)
	keptSections := make([]any, 0, len(sections))
	for _, raw := range sections {
		sec, ok := raw.(map[string]any)
		if !ok {
			keptSections = append(keptSections, raw)
			continue
		}
		sid, _ := sec["id"].(string)
		if hiddenSections[sid] {
			compat.HiddenSections++
			compat.HiddenSectionList = append(compat.HiddenSectionList, sid)
			continue
		}
		drop := excluded[sid]
		if len(drop) > 0 {
			fields, _ := sec["fields"].([]any)
			keptFields := make([]any, 0, len(fields))
			for _, f := range fields {
				fm, ok := f.(map[string]any)
				key, _ := fm["key"].(string)
				if ok && drop[key] {
					compat.HiddenFields++
					compat.HiddenFieldList = append(compat.HiddenFieldList, sid+"."+key)
					continue
				}
				keptFields = append(keptFields, f)
			}
			sec["fields"] = keptFields
		}
		keptSections = append(keptSections, sec)
	}
	doc["sections"] = keptSections
	doc["_compat"] = compat
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, schemaCompat{}, err
	}
	return out, compat, nil
}

// initSchemaCompat 预生成 v6 / v7 版本化 schema，避免每次请求重复解析大 JSON。
func (s *Server) initSchemaCompat() {
	s.catalogByMajor = map[int][]byte{}
	s.compatByMajor = map[int]schemaCompat{}
	if s.catalog == nil || s.caps == nil {
		return
	}
	for _, major := range []int{6, 7} {
		b, info, err := buildVersionedCatalog(s.catalog, major, s.caps)
		if err != nil {
			continue
		}
		s.catalogByMajor[major] = b
		s.compatByMajor[major] = info
	}
}

func (s *Server) handleSchema(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	major := rosMajorOf(q.Get("version"))
	if major == 0 {
		major, _ = strconv.Atoi(q.Get("major"))
	}
	if major > 0 {
		if b, ok := s.catalogByMajor[major]; ok {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Write(b)
			return
		}
	}
	if s.catalog == nil {
		s.json(w, 200, map[string]any{"groups": []any{}, "sections": []any{}})
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Write(s.catalog)
}
