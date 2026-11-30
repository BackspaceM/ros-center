package api

import (
	"time"
)

// snapshotFor 返回 WS 初始快照：实时帧 + 内存曲线，前端据此立即渲染。
func (s *Server) snapshotFor(id string) map[string]any {
	if id == "" {
		return nil
	}
	rt := s.getRuntime(id)
	rt.mu.Lock()
	out := map[string]any{}
	for k, v := range rt.packet {
		out[k] = v
	}
	out["history"] = append([]any{}, rt.history...)
	out["resourceHistory"] = append([]any{}, rt.resourceHistory...)
	mode := rt.mode
	if mode == "" {
		mode = "connecting"
	}
	rt.mu.Unlock()
	if _, ok := out["deviceId"]; !ok {
		out["deviceId"] = id
	}
	if _, ok := out["ts"]; !ok {
		out["ts"] = time.Now().UnixMilli()
	}
	if _, ok := out["mode"]; !ok {
		out["mode"] = mode
	}
	if _, ok := out["ifaces"]; !ok {
		out["ifaces"] = []any{}
	}
	if _, ok := out["connections"]; !ok {
		out["connections"] = map[string]any{"v4": 0, "v6": 0, "total": 0, "tcp": 0, "udp": 0}
	}
	if _, ok := out["streaming"]; !ok {
		out["streaming"] = false
	}
	if st := s.mon.get(id); st != nil {
		if _, ok := out["error"]; !ok && st.Error != "" {
			out["error"] = st.Error
		}
	}
	for _, d := range s.loadDevices().list() {
		if d.ID != id {
			continue
		}
		if _, ok := out["deviceName"]; !ok {
			out["deviceName"] = d.Name
		}
		if _, ok := out["host"]; !ok {
			out["host"] = d.Host
		}
		break
	}
	return out
}
