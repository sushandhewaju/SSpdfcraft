package main

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/sushandhewaju/SSpdfcraft/internal/launcher"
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

func TestListenWithFallbackBusyPort(t *testing.T) {
	busyLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen busy port: %v", err)
	}
	defer busyLn.Close()
	busyPort := busyLn.Addr().(*net.TCPAddr).Port

	ln, gotPort, err := listenWithFallback("127.0.0.1", busyPort, 20)
	if err != nil {
		t.Fatalf("listenWithFallback failed when port %d was busy: %v", busyPort, err)
	}
	defer ln.Close()

	if gotPort <= busyPort {
		t.Fatalf("expected fallback port > %d, got %d", busyPort, gotPort)
	}
}

func TestSecondInstanceOpensExistingAndExitsQuietly(t *testing.T) {
	dataDir := t.TempDir()
	staticFS := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<html>SSpdfcraft</html>")},
	}

	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()

	readyCh := make(chan string, 1)
	done1 := make(chan error, 1)

	go func() {
		done1 <- runApp(ctx1, appOptions{
			Port:           0,
			NoOpen:         true,
			AutoShutdown:   false,
			SingleInstance: true,
			DataDir:        dataDir,
			WebFS:          staticFS,
			OnReady: func(u string) {
				readyCh <- u
			},
		})
	}()

	var firstURL string
	select {
	case firstURL = <-readyCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for first instance to start")
	}

	// Launch a second copy: it should open firstURL and return immediately without starting a second server.
	var openedURL string
	secondStartedServer := false
	err := runApp(context.Background(), appOptions{
		Port:           0,
		NoOpen:         false,
		AutoShutdown:   true,
		SingleInstance: true,
		DataDir:        dataDir,
		WebFS:          staticFS,
		OpenAppWindow: func(u string) error {
			openedURL = u
			return nil
		},
		OnReady: func(string) {
			secondStartedServer = true
		},
	})
	if err != nil {
		t.Fatalf("second instance returned error: %v", err)
	}
	if secondStartedServer {
		t.Fatalf("second instance should not start a second HTTP server")
	}
	if openedURL != firstURL {
		t.Fatalf("second instance opened %q, want %q", openedURL, firstURL)
	}

	// Shut down first instance and verify instance.json is removed.
	cancel1()
	if err := <-done1; err != nil {
		t.Fatalf("first instance exited with error: %v", err)
	}
	if _, err := os.Stat(launcher.InstanceFilePath(dataDir)); !os.IsNotExist(err) {
		t.Fatalf("expected instance.json to be cleaned up on exit, got err=%v", err)
	}
}

func TestBrowserOpenFailureLogsAndShowsMessageBox(t *testing.T) {
	dataDir := t.TempDir()
	staticFS := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<html>SSpdfcraft</html>")},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	var boxTitle, boxMsg, gotURL string

	done := make(chan error, 1)
	go func() {
		done <- runApp(ctx, appOptions{
			Port:           0,
			NoOpen:         false,
			AutoShutdown:   false,
			SingleInstance: true,
			DataDir:        dataDir,
			WebFS:          staticFS,
			OpenAppWindow: func(u string) error {
				return errors.New("no browser available")
			},
			ShowMessageBox: func(title, msg string) error {
				mu.Lock()
				boxTitle = title
				boxMsg = msg
				mu.Unlock()
				cancel()
				return nil
			},
			OnReady: func(u string) {
				mu.Lock()
				gotURL = u
				mu.Unlock()
			},
		})
	}()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("runApp returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatalf("timed out waiting for ShowMessageBox fallback")
	}

	mu.Lock()
	defer mu.Unlock()
	if boxTitle != "SSpdfcraft" || !strings.Contains(boxMsg, gotURL) {
		t.Fatalf("unexpected MessageBox(%q, %q), expected address %q", boxTitle, boxMsg, gotURL)
	}

	logBytes, err := os.ReadFile(launcher.LogFilePath(dataDir))
	if err != nil {
		t.Fatalf("expected error log file at %s: %v", launcher.LogFilePath(dataDir), err)
	}
	if !strings.Contains(string(logBytes), "no browser available") {
		t.Fatalf("expected log.txt to record browser open error, got: %s", string(logBytes))
	}
}
