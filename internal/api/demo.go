package api

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// 演示模式的内存配置库：data/demo-seed.json（由 Node 版 catalog 的 seed 导出）播种，
// 每台演示设备独立一份，增删改只影响内存，重启后回到种子状态。

func loadDemoSeed(publicDir string) map[string][]map[string]any {
	out := map[string][]map[string]any{}
	candidates := []string{
		filepath.Join(os.Getenv("CATALOG_DIR"), "demo-seed.json"),
		"/app/demo-seed.json",
		filepath.Join(filepath.Dir(publicDir), "demo-seed.json"),
	}
	for _, fp := range candidates {
		if os.Getenv("CATALOG_DIR") == "" && strings.HasPrefix(fp, "demo-seed.json") {
			continue
		}
		b, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		if json.Unmarshal(b, &out) == nil {
			return out
		}
	}
	return map[string][]map[string]any{}
}

func copyRow(r map[string]any) map[string]any {
	out := make(map[string]any, len(r))
	for k, v := range r {
		out[k] = v
	}
	return out
}

// demoSectionLocked 返回设备的演示行（调用方需持有 s.demoMu）。首次访问时从种子复制。
func (s *Server) demoSectionLocked(devID, section string) []map[string]any {
	per := s.demoRows[devID]
	if per == nil {
		per = map[string][]map[string]any{}
		s.demoRows[devID] = per
	}
	rows, ok := per[section]
	if !ok {
		seed := s.demoSeed[section]
		rows = make([]map[string]any, 0, len(seed))
		for _, r := range seed {
			rows = append(rows, copyRow(r))
		}
		per[section] = rows
	}
	return rows
}

func (s *Server) demoRowsFor(devID, section string) []map[string]any {
	s.demoMu.Lock()
	defer s.demoMu.Unlock()
	rows := s.demoSectionLocked(devID, section)
	out := make([]map[string]any, 0, len(rows))
	for _, r := range rows {
		out = append(out, copyRow(r))
	}
	return out
}

// demoConnectionRows 复刻 Node 版：每条连接用稳定伪速率随时间增长字节数，
// 让演示模式的「实时流量」页面看起来在变化。
func (s *Server) demoConnectionRows(devID, section string) []map[string]any {
	rows := s.demoRowsFor(devID, section)
	t := float64(time.Now().UnixMilli()) / 1000
	out := make([]map[string]any, 0, len(rows))
	for i, r := range rows {
		row := copyRow(r)
		speed := 1800 + float64((i*3719)%9000)
		add := math.Round(speed*math.Mod(t, 3600) + float64(i*530))
		_, hasOrig := row["orig-bytes"]
		_, hasRepl := row["repl-bytes"]
		if hasOrig || hasRepl {
			row["orig-bytes"] = fmt.Sprintf("%.0f", numF(row["orig-bytes"])+add)
			row["repl-bytes"] = fmt.Sprintf("%.0f", numF(row["repl-bytes"])+math.Round(add*0.6))
		} else {
			row["bytes"] = fmt.Sprintf("%.0f", numF(row["bytes"])+add)
		}
		out = append(out, normalizeConnectionRow(row))
	}
	return out
}

func demoRowApply(row map[string]any, section string, values map[string]any) {
	for k, v := range values {
		if k == ".id" {
			continue
		}
		row[k] = v
	}
	if section == "interfaces" {
		if _, has := values["disabled"]; has {
			if toBool(row["disabled"]) {
				row["running"] = "false"
			} else {
				row["running"] = "true"
			}
		}
	}
}

// demoLogClear 清空演示设备的日志缓冲区（仅内存，重启恢复种子）。
func (s *Server) demoLogClear(devID string) {
	s.demoMu.Lock()
	defer s.demoMu.Unlock()
	s.demoRows[devID]["logs"] = []map[string]any{}
}

func (s *Server) demoApply(devID, section, action string, ids []string, values map[string]any) (map[string]any, error) {
	if section == "" {
		return nil, apiError("未知配置分类 / unknown section")
	}
	s.demoMu.Lock()
	defer s.demoMu.Unlock()
	rows := s.demoSectionLocked(devID, section)
	find := func(id string) int {
		for i := range rows {
			if fmt.Sprint(rows[i][".id"]) == id {
				return i
			}
		}
		return -1
	}
	switch action {
	case "add":
		if s.demoSeq[devID] == 0 {
			s.demoSeq[devID] = 100
		}
		s.demoSeq[devID]++
		row := map[string]any{".id": fmt.Sprintf("*D%d", s.demoSeq[devID])}
		demoRowApply(row, section, values)
		if section == "interfaces" {
			if strings.TrimSpace(fmt.Sprint(row["type"])) == "" {
				row["type"] = "ether"
			}
			if _, has := row["running"]; !has {
				row["running"] = "true"
			}
		}
		s.demoRows[devID][section] = append(rows, row)
		return map[string]any{"changed": 1, "row": copyRow(row)}, nil
	case "set":
		if len(ids) == 0 {
			if len(rows) == 0 {
				rows = append(rows, map[string]any{".id": "*1"})
				s.demoRows[devID][section] = rows
			}
			demoRowApply(rows[0], section, values)
			return map[string]any{"changed": 1, "row": copyRow(rows[0])}, nil
		}
		i := find(ids[0])
		if i < 0 {
			return nil, apiError("找不到该条目: " + ids[0])
		}
		demoRowApply(rows[i], section, values)
		return map[string]any{"changed": 1, "row": copyRow(rows[i])}, nil
	case "enable", "disable":
		enable := action == "enable"
		n := 0
		for _, id := range ids {
			i := find(id)
			if i < 0 {
				continue
			}
			if enable {
				rows[i]["disabled"] = "false"
				if section == "interfaces" {
					rows[i]["running"] = "true"
				}
			} else {
				rows[i]["disabled"] = "true"
				if section == "interfaces" {
					rows[i]["running"] = "false"
				}
			}
			n++
		}
		return map[string]any{"changed": n}, nil
	case "remove":
		n := 0
		for _, id := range ids {
			i := find(id)
			if i < 0 {
				continue
			}
			rows = append(rows[:i], rows[i+1:]...)
			n++
		}
		s.demoRows[devID][section] = rows
		return map[string]any{"changed": n}, nil
	case "move":
		/* 把 ids[0] 移到 destination 之前，模拟 RouterOS /move 的排序语义 */
		if len(ids) == 0 {
			return nil, apiError("请至少选择一条记录 / no record selected")
		}
		from := find(ids[0])
		destID := fmt.Sprint(values["destination"])
		to := find(destID)
		if from < 0 || to < 0 {
			return nil, apiError("找不到该条目 / record not found")
		}
		moving := rows[from]
		rows = append(rows[:from], rows[from+1:]...)
		if to > from {
			to--
		}
		if to < 0 {
			to = 0
		}
		if to > len(rows) {
			to = len(rows)
		}
		rows = append(rows, nil)
		copy(rows[to+1:], rows[to:])
		rows[to] = moving
		s.demoRows[devID][section] = rows
		return map[string]any{"changed": 1}, nil
	case "run":
		return nil, apiError("演示模式不能运行脚本 / Demo mode cannot run scripts")
	}
	return nil, apiError("不支持的操作 / unsupported action")
}
