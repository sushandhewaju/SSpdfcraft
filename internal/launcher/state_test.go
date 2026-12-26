package launcher

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAppDataDirUsesLocalAppData(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("LOCALAPPDATA", tmp)

	dir := AppDataDir()
	wantDir := filepath.Join(tmp, "SSpdfcraft")
	if dir != wantDir {
		t.Fatalf("AppDataDir() = %q, want %q", dir, wantDir)
	}
	wantLog := filepath.Join(tmp, "SSpdfcraft", "log.txt")
	if got := LogFilePath(dir); got != wantLog {
		t.Fatalf("LogFilePath() = %q, want %q", got, wantLog)
	}
}

func TestRotatingLogKeepsLast100KB(t *testing.T) {
	logPath := LogFilePath(t.TempDir())
	rl := NewRotatingLog(logPath, MaxLogBytes)

	payload := strings.Repeat("A", 1024)
	for i := 0; i < 160; i++ {
		if err := rl.Append(fmt.Sprintf("entry-%04d %s", i, payload)); err != nil {
			t.Fatalf("Append(%d) failed: %v", i, err)
		}
	}

	info, err := os.Stat(logPath)
	if err != nil {
		t.Fatalf("stat log.txt: %v", err)
	}
	if info.Size() > MaxLogBytes {
		t.Fatalf("log.txt size = %d bytes, exceeds MaxLogBytes (%d)", info.Size(), MaxLogBytes)
	}
	if info.Size() < MaxLogBytes/2 {
		t.Fatalf("log.txt size = %d bytes, unexpectedly small after trim", info.Size())
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read log.txt: %v", err)
	}
	text := string(raw)
	if strings.Contains(text, "entry-0000") {
		t.Fatalf("expected oldest entry-0000 to be trimmed out")
	}
	if !strings.Contains(text, "entry-0159") {
		t.Fatalf("expected newest entry-0159 to be retained")
	}
}

func TestFindRunningInstance(t *testing.T) {
	dir := t.TempDir()

	// 1. Live healthy SSpdfcraft server is detected
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","app":"SSpdfcraft"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	if err := WriteInstance(dir, InstanceInfo{URL: srv.URL, PID: os.Getpid()}); err != nil {
		t.Fatalf("WriteInstance: %v", err)
	}
	gotURL, ok := FindRunningInstance(dir, srv.Client())
	if !ok || gotURL != srv.URL {
		t.Fatalf("FindRunningInstance() = (%q, %v), want (%q, true)", gotURL, ok, srv.URL)
	}

	// 2. RemoveInstance only removes when URL matches
	RemoveInstance(dir, "http://127.0.0.1:1")
	if _, err := ReadInstance(dir); err != nil {
		t.Fatalf("RemoveInstance with mismatched URL should not delete file: %v", err)
	}
	RemoveInstance(dir, srv.URL)
	if _, err := ReadInstance(dir); !os.IsNotExist(err) {
		t.Fatalf("expected instance.json to be removed, got err=%v", err)
	}

	// 3. Stale closed server returns false
	srv.Close()
	if err := WriteInstance(dir, InstanceInfo{URL: srv.URL, PID: 99999}); err != nil {
		t.Fatalf("WriteInstance stale: %v", err)
	}
	if _, ok := FindRunningInstance(dir, nil); ok {
		t.Fatalf("expected stale instance to return false")
	}

	// 4. Non-loopback URL is rejected
	if err := WriteInstance(dir, InstanceInfo{URL: "http://example.com:8787", PID: 1}); err != nil {
		t.Fatalf("WriteInstance external: %v", err)
	}
	if _, ok := FindRunningInstance(dir, nil); ok {
		t.Fatalf("expected non-loopback instance URL to be rejected")
	}
}
