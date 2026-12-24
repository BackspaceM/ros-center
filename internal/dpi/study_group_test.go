package dpi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestStudyDeptKind 固化「任意成员组可设为学习用途」的存储契约：
// 旧库补列默认 general，新增/编辑可设为 study，LoadPeople 读回用途。
func TestStudyDeptKind(t *testing.T) {
	dir := newTestDataDir(t)
	st, err := OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	if got := normDeptKind("STUDY"); got != "study" {
		t.Fatalf("normDeptKind(STUDY) = %q", got)
	}
	if got := normDeptKind("unknown"); got != "general" {
		t.Fatalf("normDeptKind(unknown) = %q", got)
	}

	id, err := st.AddDept("home", "孩子", "study")
	if err != nil {
		t.Fatal(err)
	}
	oid, err := st.AddDept("home", "家人", "")
	if err != nil {
		t.Fatal(err)
	}
	snap, err := st.LoadPeople("home")
	if err != nil {
		t.Fatal(err)
	}
	if snap.DeptKinds[id] != "study" || snap.DeptKinds[oid] != "general" {
		t.Fatalf("DeptKinds = %v", snap.DeptKinds)
	}
	if err := st.RenameDept("home", id, "孩子", "general"); err != nil {
		t.Fatal(err)
	}
	snap, _ = st.LoadPeople("home")
	if snap.DeptKinds[id] != "general" {
		t.Fatalf("取消学习用途后 DeptKinds = %v", snap.DeptKinds)
	}
	if err := st.RenameDept("home", oid, "家人", "study"); err != nil {
		t.Fatal(err)
	}
	snap, _ = st.LoadPeople("home")
	if snap.DeptKinds[oid] != "study" {
		t.Fatalf("设为学习用途后 DeptKinds = %v", snap.DeptKinds)
	}
}

// TestStudyWindowsConfig 固化独立学习时段配置的校验、保存读回与分组分析配置派生。
func TestStudyWindowsConfig(t *testing.T) {
	svc, err := Open(newTestDataDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer svc.DB.Close()

	cfg := svc.GetInsightConfig()
	cfg.StudyByDay = map[string][][2]string{
		"1": {{"08:00", "12:00"}, {"14:00", "17:30"}},
		"3": {{"19:00", "21:00"}},
	}
	out, err := svc.CheckInsightConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.StudyByDay["1"]) != 2 || len(out.StudyByDay["3"]) != 1 {
		t.Fatalf("学习时段未按天保留: %v", out.StudyByDay)
	}
	b, _ := json.Marshal(out)
	if err := svc.DB.PutSetting("analysis", string(b)); err != nil {
		t.Fatal(err)
	}
	if got := svc.GetInsightConfig().StudyByDay; len(got["1"]) != 2 {
		t.Fatalf("学习时段保存读回失败: %v", got)
	}

	bad := cfg
	bad.StudyByDay = map[string][][2]string{"2": {{"18:00", "17:00"}}}
	if _, err := svc.CheckInsightConfig(bad); err == nil {
		t.Fatal("结束早于开始的学习时段应被拒绝")
	}

	sc, nc := studyConfig(out), normalConfig(out)
	if sc.WorkByDay == nil || len(sc.WorkByDay["1"]) != 2 {
		t.Fatalf("学习组未使用独立学习时段: %v", sc.WorkByDay)
	}
	if _, ok := sc.Thresholds["study_leisure"]; !ok {
		t.Fatal("学习组在有学习时段时应保留 study_leisure 标签")
	}
	if _, ok := nc.Thresholds["study_leisure"]; ok {
		t.Fatal("普通组不应判定 study_leisure")
	}

	empty := out
	empty.StudyByDay = nil
	if _, ok := studyConfig(empty).Thresholds["study_leisure"]; ok {
		t.Fatal("未设置学习时段时不应判定 study_leisure")
	}
}

// TestStudyLeisureOnlyForStudyGroup 验证同一份娱乐流量下，只有用途设为学习的成员组
// 按学习时段触发「学习时娱乐」标签；普通组与未设学习时段的学习组不触发。
func TestStudyLeisureOnlyForStudyGroup(t *testing.T) {
	svc, err := Open(newTestDataDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer svc.DB.Close()

	cfg := svc.GetInsightConfig()
	now := time.Now()
	day := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.Local)
	start, end := day.Unix(), day.Add(24*time.Hour).Unix()
	wd := int(day.Weekday())
	if wd == 0 {
		wd = 7
	}
	key := string(rune('0' + wd))
	// 学习时段 14:00-17:00，娱乐流量落在 15:00-16:00（3600 秒 > 1800 中危阈值）
	cfg.StudyByDay = map[string][][2]string{key: {{"14:00", "17:00"}}}
	cfg.Thresholds = defaultThresholds("home")
	cfg.Leisure = append(append([]string{}, cfg.Leisure...), "unknown") // 测试库无应用识别库，未知类按娱乐计
	rows := []InsightRow{{Host: "10.0.0.50", App: "douyin", TSStart: day.Add(15 * time.Hour).Unix(), TSEnd: day.Add(16 * time.Hour).Unix()}}
	groups := map[string][]string{"1": {"10.0.0.50"}, "2": {"10.0.0.50"}}

	sc, nc := studyConfig(cfg), normalConfig(cfg)
	studyRes := svc.Eng.AnalyzeMany(map[string][]string{"1": groups["1"]}, start, end, &sc, rows)
	normalRes := svc.Eng.AnalyzeMany(map[string][]string{"2": groups["2"]}, start, end, &nc, rows)

	hasTag := func(res map[string]map[string]interface{}, k string) bool {
		for _, tag := range res[k]["tags"].([]map[string]interface{}) {
			if tag["id"] == "study_leisure" {
				return true
			}
		}
		return false
	}
	if !hasTag(studyRes, "1") {
		t.Fatal("学习组在学习时段内娱乐应触发 study_leisure")
	}
	if hasTag(normalRes, "2") {
		t.Fatal("普通组不应触发 study_leisure")
	}
}

// TestEnterpriseNoStudy 固化「企业场景没有学习时段」：部门用途强制为 general，
// 即使直接调用接口传 kind=study 也不会写入学习用途。
func TestEnterpriseNoStudy(t *testing.T) {
	svc, err := Open(newTestDataDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer svc.DB.Close()
	if _, err := svc.SaveSettings(map[string]interface{}{"scenario": "enterprise"}); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/dpi/depts", strings.NewReader(`{"name":"研发","kind":"study"}`))
	w := httptest.NewRecorder()
	svc.apiDeptAdd(w, req)
	if w.Code != 200 {
		t.Fatalf("新增部门失败: %d %s", w.Code, w.Body.String())
	}
	var resp struct {
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Kind != "general" {
		t.Fatalf("企业场景部门用途应为 general，实际 %q", resp.Kind)
	}
	snap, err := svc.DB.LoadPeople("enterprise")
	if err != nil {
		t.Fatal(err)
	}
	for id, k := range snap.DeptKinds {
		if k == "study" {
			t.Fatalf("企业场景不应存在学习用途部门: %d", id)
		}
	}
}
