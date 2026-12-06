package api

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCopyStaticAssetsSkipsWalkRoot(t *testing.T) {
	src := filepath.Join(t.TempDir(), "public")
	dst := t.TempDir()
	if err := os.MkdirAll(filepath.Join(src, "css"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "index.html"), []byte("index"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "css", "app.css"), []byte("css"), 0644); err != nil {
		t.Fatal(err)
	}

	if err := copyStaticAssets(src, dst); err != nil {
		t.Fatalf("copyStaticAssets returned error: %v", err)
	}

	for rel, want := range map[string]string{
		"index.html":  "index",
		"css/app.css": "css",
	} {
		got, err := os.ReadFile(filepath.Join(dst, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		if string(got) != want {
			t.Fatalf("%s = %q, want %q", rel, got, want)
		}
	}
}
