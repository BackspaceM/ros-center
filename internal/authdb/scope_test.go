package authdb

import "testing"

func TestAccessTokenAllows(t *testing.T) {
	cases := []struct {
		name   string
		scopes []string
		cap    string
		ok     bool
	}{
		{"会话无令牌不受限", nil, "config:write", true},
		{"令牌含 api:use 与能力", []string{"api:use", "config:write"}, "config:write", true},
		{"令牌缺目标能力", []string{"api:use", "view"}, "config:write", false},
		{"令牌缺 api:use", []string{"config:write"}, "config:write", false},
		{"空令牌 scopes 视为不受限", []string{}, "view", true},
		{"查看也需 api:use", []string{"view"}, "view", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			a := Access{TokenScopes: c.scopes}
			if got := a.TokenAllows(c.cap); got != c.ok {
				t.Fatalf("TokenAllows(%q)=%v, want %v", c.cap, got, c.ok)
			}
		})
	}
}
