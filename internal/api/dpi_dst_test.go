package api

import (
	"encoding/json"
	"testing"
)

func TestNormalizeDPIDst(t *testing.T) {
	cases := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{"", "", false},
		{"  10.0.0.114  ", "10.0.0.114", false},
		{"203.0.113.8", "203.0.113.8", false},
		{"127.0.0.1", "", true},
		{"0.0.0.0", "", true},
		{"169.254.1.2", "", true},
		{"224.0.0.1", "", true},
		{"ros-center.example.com", "", true},
		{"10.0.0.114:2055", "", true},
	}
	for _, tc := range cases {
		got, err := normalizeDPIDst(tc.in)
		if (err != nil) != tc.wantErr || got != tc.want {
			t.Fatalf("normalizeDPIDst(%q) = (%q, %v), want (%q, err=%v)", tc.in, got, err, tc.want, tc.wantErr)
		}
	}
}

func TestDeviceDPIDstJSON(t *testing.T) {
	d := device{ID: "branch", Name: "branch", DPIDst: "10.99.0.2"}
	b, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	var got device
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if got.DPIDst != "10.99.0.2" {
		t.Fatalf("dpiDst lost in JSON roundtrip: %s", b)
	}
	var empty device
	if err := json.Unmarshal([]byte(`{"id":"home"}`), &empty); err != nil {
		t.Fatal(err)
	}
	if empty.DPIDst != "" {
		t.Fatalf("unexpected default dpiDst: %q", empty.DPIDst)
	}
}
