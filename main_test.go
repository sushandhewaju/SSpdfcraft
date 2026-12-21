package main

import (
	"os"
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
