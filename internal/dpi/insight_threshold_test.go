package dpi

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestInsightThresholdsConfigurable 固化上网行为设置中「标签阈值」的可配置契约：
// 默认值来自 tagRules，自定义值可保存并读回，非法值被拒绝，切换场景后回落到新场景默认值。
func TestInsightThresholdsConfigurable(t *testing.T) {
	svc, err := Open(newTestDataDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer svc.DB.Close()

	def := svc.GetInsightConfig()
	if got := def.Thresholds["late_night"]; got != [2]int64{1, 3} {
		t.Fatalf("家庭场景深夜上网默认阈值 = %v, want [1 3]", got)
	}

	cfg := def
	cfg.Thresholds = defaultThresholds("home")
	cfg.Thresholds["late_night"] = [2]int64{2, 5}
	out, err := svc.CheckInsightConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if got := out.Thresholds["late_night"]; got != [2]int64{2, 5} {
		t.Fatalf("自定义阈值未保留: %v", got)
	}

	bad := cfg
	bad.Thresholds["late_night"] = [2]int64{5, 2}
	if _, err := svc.CheckInsightConfig(bad); err == nil {
		t.Fatal("中危阈值大于高危阈值时应被拒绝")
	}

	b, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.DB.PutSetting("analysis", string(b)); err != nil {
		t.Fatal(err)
	}
	if got := svc.GetInsightConfig().Thresholds["late_night"]; got != [2]int64{2, 5} {
		t.Fatalf("保存后读回阈值 = %v, want [2 5]", got)
	}

	if err := svc.SetScenario("enterprise"); err != nil {
		t.Fatal(err)
	}
	if got := svc.GetInsightConfig().Thresholds["late_night"]; got != [2]int64{3, 5} {
		t.Fatalf("切换企业场景后应回落默认阈值 [3 5], got %v", got)
	}
}

// TestWorkByDayPerDayWindows 固化「每天独立多时段」契约：
// 各天时段互不干扰，校验非法时段，反推兼容字段 work_days，且能保存读回。
func TestWorkByDayPerDayWindows(t *testing.T) {
	svc, err := Open(newTestDataDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer svc.DB.Close()

	cfg := svc.GetInsightConfig()
	if len(cfg.WorkByDay) == 0 {
		t.Fatal("默认配置应包含按天时段")
	}
	// 周一两段、周二一段、周三空：各自独立
	cfg.WorkByDay["1"] = [][2]string{{"08:00", "12:00"}, {"14:00", "18:00"}}
	cfg.WorkByDay["2"] = [][2]string{{"09:00", "11:00"}}
	cfg.WorkByDay["3"] = [][2]string{}
	out, err := svc.CheckInsightConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.WorkByDay["1"]) != 2 || len(out.WorkByDay["2"]) != 1 || len(out.WorkByDay["3"]) != 0 {
		t.Fatalf("按天时段未独立保留: %+v", out.WorkByDay)
	}
	// 兼容字段 work_days 应包含启用的 1、2，不含空的 3
	if !strings.ContainsRune(out.WorkDays, '1') || !strings.ContainsRune(out.WorkDays, '2') || strings.ContainsRune(out.WorkDays, '3') {
		t.Fatalf("兼容字段 work_days 反推错误: %q", out.WorkDays)
	}
	// 非法时段被拒绝
	bad := cfg
	bad.WorkByDay["4"] = [][2]string{{"18:00", "09:00"}}
	if _, err := svc.CheckInsightConfig(bad); err == nil {
		t.Fatal("起止颠倒的时段应被拒绝")
	}
	// 保存读回
	b, _ := json.Marshal(out)
	if err := svc.DB.PutSetting("analysis", string(b)); err != nil {
		t.Fatal(err)
	}
	got := svc.GetInsightConfig()
	if len(got.WorkByDay["1"]) != 2 || got.WorkByDay["1"][1][0] != "14:00" {
		t.Fatalf("按天时段保存读回错误: %+v", got.WorkByDay["1"])
	}
}
