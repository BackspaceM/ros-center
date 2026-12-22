package api

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"testing"
)

func TestRosMajorOf(t *testing.T) {
	cases := map[string]int{
		"6.49.22": 6, "7.25.2": 7, "v7.25.2": 7, " 6.49.16 ": 6,
		"": 0, "unknown": 0, "0.0.0": 0,
	}
	for in, want := range cases {
		if got := rosMajorOf(in); got != want {
			t.Errorf("rosMajorOf(%q) = %d, want %d", in, got, want)
		}
	}
}

func TestBuildVersionedCatalog(t *testing.T) {
	catalog, err := os.ReadFile("../../data/catalog.json")
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile("../../data/ros-schema/capabilities.json")
	if err != nil {
		t.Fatal(err)
	}
	var caps capabilitiesDoc
	if err := json.Unmarshal(b, &caps); err != nil {
		t.Fatal(err)
	}

	// v6：隐藏 76 个字段与 11 个整节
	v6, info, err := buildVersionedCatalog(catalog, 6, &caps)
	if err != nil {
		t.Fatal(err)
	}
	if info.HiddenFields != 75 || info.HiddenSections != 11 {
		t.Fatalf("v6 hidden = %d fields / %d sections, want 75 / 11", info.HiddenFields, info.HiddenSections)
	}
	var doc6 map[string]any
	if err := json.Unmarshal(v6, &doc6); err != nil {
		t.Fatal(err)
	}
	if _, ok := doc6["_compat"].(map[string]any); !ok {
		t.Fatal("v6 schema missing _compat")
	}
	hideSec := map[string]bool{}
	for _, rule := range caps.FieldRules {
		if rule.HideSection && 6 < rule.IntroducedIn {
			for _, sid := range rule.Sections {
				hideSec[sid] = true
			}
		}
	}
	excluded := map[string]map[string]bool{}
	for _, rule := range caps.FieldRules {
		if rule.HideSection || 6 >= rule.IntroducedIn {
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
	for _, raw := range doc6["sections"].([]any) {
		sec := raw.(map[string]any)
		sid, _ := sec["id"].(string)
		if hideSec[sid] {
			t.Errorf("v6 still contains hidden section %s", sid)
		}
		for _, f := range sec["fields"].([]any) {
			key, _ := f.(map[string]any)["key"].(string)
			if excluded[sid][key] {
				t.Errorf("v6 still contains hidden field %s.%s", sid, key)
			}
		}
	}

	// v7：字段与整节全部保留，无隐藏
	v7, info7, err := buildVersionedCatalog(catalog, 7, &caps)
	if err != nil {
		t.Fatal(err)
	}
	if info7.HiddenFields != 0 || info7.HiddenSections != 0 {
		t.Fatalf("v7 hidden = %d / %d, want 0 / 0", info7.HiddenFields, info7.HiddenSections)
	}
	var orig, doc7 map[string]any
	_ = json.Unmarshal(catalog, &orig)
	_ = json.Unmarshal(v7, &doc7)
	if len(doc7["sections"].([]any)) != len(orig["sections"].([]any)) {
		t.Fatalf("v7 sections count differs: %d vs %d", len(doc7["sections"].([]any)), len(orig["sections"].([]any)))
	}
}

func TestHandleSchemaVersioned(t *testing.T) {
	catalog, err := os.ReadFile("../../data/catalog.json")
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile("../../data/ros-schema/capabilities.json")
	if err != nil {
		t.Fatal(err)
	}
	var caps capabilitiesDoc
	if err := json.Unmarshal(b, &caps); err != nil {
		t.Fatal(err)
	}
	s := &Server{catalog: catalog, caps: &caps}
	s.initSchemaCompat()
	cases := []struct {
		url      string
		wantComp bool
		major    float64
		hidden   float64
	}{
		{"/api/schema?version=6.49.22", true, 6, 86},
		{"/api/schema?major=6", true, 6, 86},
		{"/api/schema?version=7.25.2", true, 7, 0},
		{"/api/schema", false, 0, 0},
		{"/api/schema?version=unknown", false, 0, 0},
	}
	for _, tc := range cases {
		req := httptest.NewRequest("GET", tc.url, nil)
		rr := httptest.NewRecorder()
		s.handleSchema(rr, req)
		var doc map[string]any
		if err := json.Unmarshal(rr.Body.Bytes(), &doc); err != nil {
			t.Fatalf("%s: %v", tc.url, err)
		}
		raw, has := doc["_compat"]
		if has != tc.wantComp {
			t.Errorf("%s: _compat present = %v, want %v", tc.url, has, tc.wantComp)
			continue
		}
		if !has {
			continue
		}
		c := raw.(map[string]any)
		if c["major"].(float64) != tc.major {
			t.Errorf("%s: major = %v, want %v", tc.url, c["major"], tc.major)
		}
		got := c["hiddenFields"].(float64) + c["hiddenSections"].(float64)
		if got != tc.hidden {
			t.Errorf("%s: hidden total = %v, want %v", tc.url, got, tc.hidden)
		}
	}
}
