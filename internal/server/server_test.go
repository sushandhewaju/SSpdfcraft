package server

import (
	"archive/zip"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func newTestHandler() (http.Handler, *bool) {
	shutdownCalled := false
	staticFS := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<html>SSpdfcraft</html>")},
	}
	h := New(staticFS, false, func() {
		shutdownCalled = true
	})
	return h, &shutdownCalled
}

func TestHostAllowlist(t *testing.T) {
	h, _ := newTestHandler()

	allowedHosts := []string{
		"127.0.0.1",
		"127.0.0.1:8787",
		"localhost",
		"localhost:8787",
		"LOCALHOST:8787",
	}
	for _, host := range allowedHosts {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/api/health", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected Host %q to be allowed (200), got %d (%s)", host, rec.Code, rec.Body.String())
		}
	}

	rejectedHosts := []string{
		"",
		"evil.example",
		"evil.example:8787",
		"127.0.0.1.evil.example:8787",
		"localhost.evil.example",
		"192.168.1.10:8787",
		"0.0.0.0:8787",
		"[::1]:8787",
		"127.0.0.1:",
	}
	for _, host := range rejectedHosts {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/api/health", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected Host %q to be rejected with 403, got %d", host, rec.Code)
		}
	}
}

func TestPostOriginValidation(t *testing.T) {
	h, shutdownCalled := newTestHandler()
	body := []byte(`{"title":"Test","filename":"test.pdf","pages":[{"pageNumber":1,"lines":["Hi"]}]}`)

	// 1. Same-origin POST is allowed
	reqSame := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8787/api/export-docx", bytes.NewReader(body))
	reqSame.Host = "127.0.0.1:8787"
	reqSame.Header.Set("Origin", "http://127.0.0.1:8787")
	reqSame.Header.Set("Content-Type", "application/json")
	recSame := httptest.NewRecorder()
	h.ServeHTTP(recSame, reqSame)
	if recSame.Code != http.StatusOK {
		t.Fatalf("expected same-origin POST to succeed (200), got %d: %s", recSame.Code, recSame.Body.String())
	}
	if _, err := zip.NewReader(bytes.NewReader(recSame.Body.Bytes()), int64(recSame.Body.Len())); err != nil {
		t.Fatalf("expected valid docx zip output from same-origin POST, got err: %v", err)
	}

	// 2. Same-origin localhost POST is allowed
	reqLocalhost := httptest.NewRequest(http.MethodPost, "http://localhost:8787/api/export-docx", bytes.NewReader(body))
	reqLocalhost.Host = "localhost:8787"
	reqLocalhost.Header.Set("Origin", "http://localhost:8787")
	reqLocalhost.Header.Set("Content-Type", "application/json")
	recLocalhost := httptest.NewRecorder()
	h.ServeHTTP(recLocalhost, reqLocalhost)
	if recLocalhost.Code != http.StatusOK {
		t.Fatalf("expected same-origin localhost POST to succeed (200), got %d", recLocalhost.Code)
	}

	// 3. Local CLI / non-browser POST without Origin header is allowed
	reqNoOrigin := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8787/api/export-docx", bytes.NewReader(body))
	reqNoOrigin.Host = "127.0.0.1:8787"
	reqNoOrigin.Header.Set("Content-Type", "application/json")
	recNoOrigin := httptest.NewRecorder()
	h.ServeHTTP(recNoOrigin, reqNoOrigin)
	if recNoOrigin.Code != http.StatusOK {
		t.Fatalf("expected no-Origin CLI POST to succeed (200), got %d", recNoOrigin.Code)
	}

	// 4. POSTs from another Origin must be rejected (including /api/shutdown)
	badOrigins := []string{
		"https://evil.example",
		"http://evil.example:8787",
		"null",
		"file://",
		"http://127.0.0.1:9999",
		"http://localhost:8787", // Mismatched against Host: 127.0.0.1:8787
		"http://127.0.0.1:8787/extra-path",
	}
	for _, origin := range badOrigins {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8787/api/shutdown", nil)
		req.Host = "127.0.0.1:8787"
		req.Header.Set("Origin", origin)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected POST from Origin %q to be rejected with 403, got %d", origin, rec.Code)
		}
		if *shutdownCalled {
			t.Fatalf("shutdown handler must not execute on rejected Origin %q", origin)
		}
	}
}

func TestPrecompressedGzipStaticAssets(t *testing.T) {
	gzipBytes := func(raw []byte) []byte {
		var buf bytes.Buffer
		gw := gzip.NewWriter(&buf)
		_, _ = gw.Write(raw)
		_ = gw.Close()
		return buf.Bytes()
	}

	rawWasm := []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00}
	gzWasm := gzipBytes(rawWasm)
	gzModel := gzipBytes([]byte("traineddata-payload"))

	staticFS := fstest.MapFS{
		"ocr/core.wasm.gz":                 &fstest.MapFile{Data: gzWasm},
		"ocr/tessdata/eng.traineddata.gz":  &fstest.MapFile{Data: gzModel},
	}
	h := New(staticFS, false, nil)

	// 1. Client accepting gzip gets Content-Encoding: gzip and application/wasm
	reqGz := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/ocr/core.wasm", nil)
	reqGz.Host = "127.0.0.1:8787"
	reqGz.Header.Set("Accept-Encoding", "gzip, deflate")
	recGz := httptest.NewRecorder()
	h.ServeHTTP(recGz, reqGz)
	if recGz.Code != http.StatusOK {
		t.Fatalf("expected 200 for gzipped wasm, got %d", recGz.Code)
	}
	if recGz.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip, got %q", recGz.Header().Get("Content-Encoding"))
	}
	if recGz.Header().Get("Content-Type") != "application/wasm" {
		t.Fatalf("expected Content-Type: application/wasm, got %q", recGz.Header().Get("Content-Type"))
	}
	if !bytes.Equal(recGz.Body.Bytes(), gzWasm) {
		t.Fatalf("expected gzipped bytes verbatim")
	}

	// 2. Client not accepting gzip gets decompressed raw bytes
	reqRaw := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/ocr/core.wasm", nil)
	reqRaw.Host = "127.0.0.1:8787"
	recRaw := httptest.NewRecorder()
	h.ServeHTTP(recRaw, reqRaw)
	if recRaw.Code != http.StatusOK {
		t.Fatalf("expected 200 for raw fallback wasm, got %d", recRaw.Code)
	}
	if recRaw.Header().Get("Content-Encoding") != "" {
		t.Fatalf("expected no Content-Encoding for non-gzip client, got %q", recRaw.Header().Get("Content-Encoding"))
	}
	if !bytes.Equal(recRaw.Body.Bytes(), rawWasm) {
		t.Fatalf("expected decompressed wasm bytes, got %x", recRaw.Body.Bytes())
	}

	// 3. Literal .traineddata.gz must NOT set Content-Encoding: gzip (tesseract.js gunzips it itself)
	reqModel := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/ocr/tessdata/eng.traineddata.gz", nil)
	reqModel.Host = "127.0.0.1:8787"
	reqModel.Header.Set("Accept-Encoding", "gzip")
	recModel := httptest.NewRecorder()
	h.ServeHTTP(recModel, reqModel)
	if recModel.Code != http.StatusOK {
		t.Fatalf("expected 200 for traineddata.gz, got %d", recModel.Code)
	}
	if recModel.Header().Get("Content-Encoding") != "" {
		t.Fatalf("expected no Content-Encoding on literal .traineddata.gz, got %q", recModel.Header().Get("Content-Encoding"))
	}
	if !bytes.Equal(recModel.Body.Bytes(), gzModel) {
		t.Fatalf("expected exact .traineddata.gz bytes")
	}
}

func TestDefaultShutdownGraceIs20Seconds(t *testing.T) {
	if DefaultShutdownGrace != 20*time.Second {
		t.Fatalf("DefaultShutdownGrace = %v, want 20s", DefaultShutdownGrace)
	}
}

func connectHeartbeat(t *testing.T, baseURL string) (cancel func(), closeResp func()) {
	t.Helper()
	ctx, cancelFn := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/heartbeat", nil)
	if err != nil {
		cancelFn()
		t.Fatalf("new heartbeat request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancelFn()
		t.Fatalf("connect heartbeat: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		cancelFn()
		t.Fatalf("heartbeat status = %d, want 200", resp.StatusCode)
	}
	scanner := bufio.NewScanner(resp.Body)
	if !scanner.Scan() || !strings.Contains(scanner.Text(), "data: connected") {
		resp.Body.Close()
		cancelFn()
		t.Fatalf("expected 'data: connected', got %q (err=%v)", scanner.Text(), scanner.Err())
	}
	return cancelFn, func() { _ = resp.Body.Close() }
}

func TestAutoShutdownGraceAndReload(t *testing.T) {
	shutdownCh := make(chan struct{}, 2)
	staticFS := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<html>SSpdfcraft</html>")},
	}
	h := NewWithOptions(staticFS, Options{
		AutoShutdown:  true,
		ShutdownGrace: 220 * time.Millisecond,
		ShutdownFn: func() {
			shutdownCh <- struct{}{}
		},
	})
	ts := httptest.NewServer(h)
	defer ts.Close()

	// 1. Open tab 1, then close it (simulating reload / tab restore) and reconnect before grace expires.
	cancel1, close1 := connectHeartbeat(t, ts.URL)
	cancel1()
	close1()

	time.Sleep(60 * time.Millisecond)
	cancel2, close2 := connectHeartbeat(t, ts.URL)

	// Wait longer than the grace period: reload/restore must NOT kill the server.
	select {
	case <-shutdownCh:
		cancel2()
		close2()
		t.Fatalf("server shut down despite client reconnecting within grace period")
	case <-time.After(320 * time.Millisecond):
	}

	// 2. Open a second tab while tab 2 is still open; closing one tab must NOT trigger shutdown.
	cancel3, close3 := connectHeartbeat(t, ts.URL)
	cancel2()
	close2()
	select {
	case <-shutdownCh:
		cancel3()
		close3()
		t.Fatalf("server shut down while another tab was still connected")
	case <-time.After(320 * time.Millisecond):
	}

	// 3. Closing the last tab must trigger shutdown after the grace period.
	cancel3()
	close3()
	select {
	case <-shutdownCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected auto-shutdown after closing last tab")
	}
}

func TestShutdownEndpointQuitsImmediately(t *testing.T) {
	shutdownCh := make(chan struct{}, 1)
	staticFS := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<html>SSpdfcraft</html>")},
	}
	h := NewWithOptions(staticFS, Options{
		AutoShutdown:  true,
		ShutdownGrace: 20 * time.Second,
		ShutdownFn: func() {
			shutdownCh <- struct{}{}
		},
	})
	ts := httptest.NewServer(h)
	defer ts.Close()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/shutdown", nil)
	if err != nil {
		t.Fatalf("new shutdown request: %v", err)
	}
	req.Header.Set("Origin", ts.URL)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /api/shutdown: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/shutdown status = %d, want 200", resp.StatusCode)
	}

	select {
	case <-shutdownCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected POST /api/shutdown to trigger shutdown promptly")
	}
}

