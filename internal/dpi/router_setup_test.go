package dpi

import "testing"

func TestResolveSetupDst(t *testing.T) {
	lan := func() string { return "10.0.0.114" }
	cases := []struct {
		name   string
		host   string
		lanIP  func() string
		want   string
		wantOK bool
	}{
		{"lan ip", "10.0.0.13", lan, "10.0.0.13", true},
		{"loopback uses lan ip", "127.0.0.1", lan, "10.0.0.114", true},
		{"loopback without lan ip", "127.0.0.1", nil, "", false},
		{"loopback with invalid lan ip", "127.0.0.1", func() string { return "127.0.0.1" }, "", false},
		{"unspecified", "0.0.0.0", lan, "10.0.0.114", true},
		{"link local", "169.254.1.2", lan, "", false},
		{"hostname", "ros-center.local", lan, "", false},
		{"ipv6", "::1", lan, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := ResolveSetupDst(tc.host, tc.lanIP)
			if ok != tc.wantOK || got != tc.want {
				t.Fatalf("ResolveSetupDst(%q) = (%q, %v), want (%q, %v)", tc.host, got, ok, tc.want, tc.wantOK)
			}
		})
	}
}
