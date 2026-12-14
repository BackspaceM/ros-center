package api

import "testing"

func TestLeaseStatusActive(t *testing.T) {
	for _, s := range []string{"bound", "waiting", "BOUND", " Waiting ", "", "unknown"} {
		if !leaseStatusActive(s) {
			t.Fatalf("leaseStatusActive(%q) = false, want true", s)
		}
	}
	for _, s := range []string{"busy", "expired", "offered", "disabled", "testing"} {
		if leaseStatusActive(s) {
			t.Fatalf("leaseStatusActive(%q) = true, want false", s)
		}
	}
}

func TestRefreshCustomFromLeasesSkipsInactive(t *testing.T) {
	custom := []any{map[string]any{"id": "pc1", "mac": "02:00:00:00:00:50", "ip": "10.0.0.50", "name": "PC-1"}}
	leases := []map[string]any{
		{"mac": "02:00:00:00:00:50", "address": "10.0.0.99", "hostname": "Expired-Name", "status": "expired"},
	}
	refreshCustomFromLeases(custom, leases)
	n := custom[0].(map[string]any)
	if n["ip"] != "10.0.0.50" || n["name"] != "PC-1" {
		t.Fatalf("inactive lease must not override custom node, got ip=%v name=%v", n["ip"], n["name"])
	}
	leases[0]["status"] = "bound"
	refreshCustomFromLeases(custom, leases)
	if n["ip"] != "10.0.0.99" || n["name"] != "Expired-Name" {
		t.Fatalf("active lease should override custom node, got ip=%v name=%v", n["ip"], n["name"])
	}
}
