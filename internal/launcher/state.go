package launcher

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// MaxLogBytes is the maximum retained tail size for log.txt (100 KB).
const MaxLogBytes int64 = 100 * 1024

// AppDataDir returns the per-user SSpdfcraft state directory:
// %LOCALAPPDATA%\SSpdfcraft on Windows, or <UserConfigDir>/SSpdfcraft elsewhere.
func AppDataDir() string {
	if local := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); local != "" {
		return filepath.Join(local, "SSpdfcraft")
	}
	if cfg, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfg) != "" {
		return filepath.Join(cfg, "SSpdfcraft")
	}
	return filepath.Join(os.TempDir(), "SSpdfcraft")
}

// LogFilePath returns the path to log.txt inside dir.
func LogFilePath(dir string) string {
	return filepath.Join(dir, "log.txt")
}

// InstanceFilePath returns the path to the running-instance marker file inside dir.
func InstanceFilePath(dir string) string {
	return filepath.Join(dir, "instance.json")
}

// RotatingLog appends error entries to a file and trims it so only the last
// maxBytes bytes are kept.
type RotatingLog struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
}

// NewRotatingLog creates a bounded error log at path. If maxBytes <= 0, MaxLogBytes is used.
func NewRotatingLog(path string, maxBytes int64) *RotatingLog {
	if maxBytes <= 0 {
		maxBytes = MaxLogBytes
	}
	return &RotatingLog{path: path, maxBytes: maxBytes}
}

// Append writes one timestamped line to the log file and trims to maxBytes if needed.
func (l *RotatingLog) Append(msg string) error {
	l.mu.Lock()
	defer l.mu.Unlock()

	if err := os.MkdirAll(filepath.Dir(l.path), 0o755); err != nil {
		return err
	}

	line := fmt.Sprintf("%s %s\n", time.Now().UTC().Format(time.RFC3339), strings.TrimSpace(msg))
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, writeErr := f.WriteString(line)
	closeErr := f.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}

	info, err := os.Stat(l.path)
	if err != nil || info.Size() <= l.maxBytes {
		return nil
	}
	return l.trimLocked()
}

func (l *RotatingLog) trimLocked() error {
	data, err := os.ReadFile(l.path)
	if err != nil {
		return err
	}
	if int64(len(data)) <= l.maxBytes {
		return nil
	}
	tail := data[len(data)-int(l.maxBytes):]
	// Prefer starting on a clean line boundary while keeping the tail <= maxBytes.
	if nl := bytes.IndexByte(tail, '\n'); nl >= 0 && nl+1 < len(tail) {
		tail = tail[nl+1:]
	}
	tmp := l.path + ".tmp"
	if err := os.WriteFile(tmp, tail, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, l.path)
}

// InstanceInfo records an active local SSpdfcraft server instance.
type InstanceInfo struct {
	URL string `json:"url"`
	PID int    `json:"pid"`
}

// WriteInstance atomically writes the active instance descriptor inside dir.
func WriteInstance(dir string, info InstanceInfo) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	data, err := json.Marshal(info)
	if err != nil {
		return err
	}
	target := InstanceFilePath(dir)
	tmp := fmt.Sprintf("%s.%d.tmp", target, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, target)
}

// ReadInstance reads the stored instance descriptor from dir.
func ReadInstance(dir string) (InstanceInfo, error) {
	var info InstanceInfo
	data, err := os.ReadFile(InstanceFilePath(dir))
	if err != nil {
		return info, err
	}
	if err := json.Unmarshal(data, &info); err != nil {
		return info, err
	}
	return info, nil
}

// RemoveInstance deletes instance.json if it still refers to expectedURL.
func RemoveInstance(dir, expectedURL string) {
	info, err := ReadInstance(dir)
	if err != nil {
		return
	}
	if info.URL == expectedURL {
		_ = os.Remove(InstanceFilePath(dir))
	}
}

func isLoopbackInstanceURL(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "http" {
		return false
	}
	host, port, err := net.SplitHostPort(u.Host)
	if err != nil || port == "" {
		return false
	}
	return strings.EqualFold(host, "127.0.0.1") || strings.EqualFold(host, "localhost")
}

// FindRunningInstance checks whether an instance recorded in dir is currently alive
// and serving SSpdfcraft's /api/health endpoint.
func FindRunningInstance(dir string, client *http.Client) (string, bool) {
	info, err := ReadInstance(dir)
	if err != nil || !isLoopbackInstanceURL(info.URL) {
		return "", false
	}
	if client == nil {
		client = &http.Client{Timeout: 600 * time.Millisecond}
	}
	req, err := http.NewRequest(http.MethodGet, strings.TrimRight(info.URL, "/")+"/api/health", nil)
	if err != nil {
		return "", false
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", false
	}
	var payload struct {
		Status string `json:"status"`
		App    string `json:"app"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return "", false
	}
	if payload.Status != "ok" || payload.App != "SSpdfcraft" {
		return "", false
	}
	return info.URL, true
}
