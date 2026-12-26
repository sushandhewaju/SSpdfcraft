package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestReadmeMatchesGoModVersion(t *testing.T) {
	goModBytes, err := os.ReadFile("go.mod")
	if err != nil {
		t.Fatalf("read go.mod: %v", err)
	}
	re := regexp.MustCompile(`(?m)^go\s+(\d+\.\d+)(?:\.\d+)?\s*$`)
	m := re.FindSubmatch(goModBytes)
	if m == nil {
		t.Fatalf("could not find go directive in go.mod")
	}
	wantBadge := "Go " + string(m[1]) + "+"

	readmeBytes, err := os.ReadFile("README.md")
	if err != nil {
		t.Fatalf("read README.md: %v", err)
	}
	if !strings.Contains(string(readmeBytes), wantBadge) {
		t.Fatalf("expected README.md to document %q to match go.mod", wantBadge)
	}
}

func TestVersionFlag(t *testing.T) {
	if got := formatVersion(); got != "SSpdfcraft dev" {
		t.Fatalf("formatVersion() = %q, want %q", got, "SSpdfcraft dev")
	}

	tmpBin := filepath.Join(t.TempDir(), "sspdfcraft-test")
	build := exec.Command("go", "build", "-ldflags", "-X main.version=v1.2.3", "-o", tmpBin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build failed: %v\n%s", err, string(out))
	}

	out, err := exec.Command(tmpBin, "--version").CombinedOutput()
	if err != nil {
		t.Fatalf("--version failed: %v\n%s", err, string(out))
	}
	got := strings.TrimSpace(string(out))
	if got != "SSpdfcraft v1.2.3" {
		t.Fatalf("--version output = %q, want %q", got, "SSpdfcraft v1.2.3")
	}
}

func TestReleaseHygiene(t *testing.T) {
	gi, err := os.ReadFile(".gitignore")
	if err != nil {
		t.Fatalf("read .gitignore: %v", err)
	}
	if !strings.Contains(string(gi), "SSpdfcraft.exe") {
		t.Fatalf(".gitignore must ignore SSpdfcraft.exe")
	}
	readme, err := os.ReadFile("README.md")
	if err != nil {
		t.Fatalf("read README.md: %v", err)
	}
	text := string(readme)
	for _, want := range []string{"releases/latest", "SmartScreen", "SHA256"} {
		if !strings.Contains(text, want) {
			t.Fatalf("README.md missing expected release text %q", want)
		}
	}
}
