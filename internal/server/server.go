package server

import (
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sushandhewaju/SSpdfcraft/internal/pdfops"
)

const (
	AppVersion           = "1.0.0"
	DefaultShutdownGrace = 20 * time.Second
)

// Options configures optional server lifecycle behavior.
type Options struct {
	AutoShutdown  bool
	ShutdownGrace time.Duration
	ShutdownFn    func()
}

// Server handles local HTTP API endpoints and serves the embedded web UI.
type Server struct {
	staticFS       fs.FS
	autoShutdown   bool
	shutdownGrace  time.Duration
	shutdownFn     func()
	shutdownOnce   sync.Once
	mu             sync.Mutex
	activeClients  int
	shutdownTimer  *time.Timer
	shutdownGen    uint64
	hasEverConnect bool
}

// New creates a new SSpdfcraft local HTTP server handler with the default 20s shutdown grace period.
func New(staticFS fs.FS, autoShutdown bool, shutdownFn func()) http.Handler {
	return NewWithOptions(staticFS, Options{
		AutoShutdown:  autoShutdown,
		ShutdownGrace: DefaultShutdownGrace,
		ShutdownFn:    shutdownFn,
	})
}

// NewWithOptions creates a new SSpdfcraft local HTTP server handler with custom options.
func NewWithOptions(staticFS fs.FS, opts Options) http.Handler {
	_ = mime.AddExtensionType(".mjs", "application/javascript")
	_ = mime.AddExtensionType(".wasm", "application/wasm")

	grace := opts.ShutdownGrace
	if grace <= 0 {
		grace = DefaultShutdownGrace
	}

	s := &Server{
		staticFS:      staticFS,
		autoShutdown:  opts.AutoShutdown,
		shutdownGrace: grace,
		shutdownFn:    opts.ShutdownFn,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", s.handleHealth)
	mux.HandleFunc("/api/heartbeat", s.handleHeartbeat)
	mux.HandleFunc("/api/shutdown", s.handleShutdown)
	mux.HandleFunc("/api/optimize", s.handleOptimize)
	mux.HandleFunc("/api/repair", s.handleRepair)
	mux.HandleFunc("/api/encrypt", s.handleEncrypt)
	mux.HandleFunc("/api/decrypt", s.handleDecrypt)
	mux.HandleFunc("/api/nup", s.handleNUp)
	mux.HandleFunc("/api/extract-images", s.handleExtractImages)
	mux.HandleFunc("/api/inspect", s.handleInspect)
	mux.HandleFunc("/api/export-docx", s.handleExportDocx)

	fileServer := http.FileServer(http.FS(staticFS))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		// Ensure .mjs files always get application/javascript MIME type on Windows
		if strings.HasSuffix(r.URL.Path, ".mjs") {
			w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		}
		if servePrecompressedGzip(staticFS, w, r) {
			return
		}
		fileServer.ServeHTTP(w, r)
	})

	return localSecurityMiddleware(mux)
}

func contentTypeForPath(cleanPath string) string {
	switch strings.ToLower(path.Ext(cleanPath)) {
	case ".wasm":
		return "application/wasm"
	case ".js", ".mjs":
		return "application/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	default:
		if ct := mime.TypeByExtension(filepath.Ext(cleanPath)); ct != "" {
			return ct
		}
		return "application/octet-stream"
	}
}

// servePrecompressedGzip checks whether a requested static file is stored only
// as <path>.gz in staticFS (to keep the embedded exe smaller). If the exact
// file exists (e.g. .traineddata.gz), it returns false so FileServer serves it
// verbatim without setting Content-Encoding: gzip.
func servePrecompressedGzip(staticFS fs.FS, w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	clean := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if clean == "" || clean == "." || strings.HasSuffix(clean, ".gz") {
		return false
	}
	if _, err := fs.Stat(staticFS, clean); err == nil {
		return false
	}
	gzPath := clean + ".gz"
	info, err := fs.Stat(staticFS, gzPath)
	if err != nil || info.IsDir() {
		return false
	}
	data, err := fs.ReadFile(staticFS, gzPath)
	if err != nil {
		return false
	}

	w.Header().Set("Content-Type", contentTypeForPath(clean))
	w.Header().Add("Vary", "Accept-Encoding")
	if strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "gzip") {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(data)
		}
		return true
	}

	gr, err := gzip.NewReader(strings.NewReader(string(data)))
	if err != nil {
		return false
	}
	defer gr.Close()
	raw, err := io.ReadAll(gr)
	if err != nil {
		return false
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(raw)
	}
	return true
}

func isAllowedLocalHost(hostport string) bool {
	if hostport == "" {
		return false
	}
	host := hostport
	if strings.Contains(hostport, ":") {
		h, port, err := net.SplitHostPort(hostport)
		if err != nil || port == "" {
			return false
		}
		host = h
	}
	return strings.EqualFold(host, "127.0.0.1") || strings.EqualFold(host, "localhost")
}

func isSameOrigin(originHeader, requestHost string) bool {
	u, err := url.Parse(originHeader)
	if err != nil {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	if u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	return strings.EqualFold(u.Host, requestHost)
}

func localSecurityMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isAllowedLocalHost(r.Host) {
			writeError(w, http.StatusForbidden, "forbidden host")
			return
		}
		if r.Method == http.MethodPost {
			if origin := r.Header.Get("Origin"); origin != "" {
				if !isSameOrigin(origin, r.Host) {
					writeError(w, http.StatusForbidden, "forbidden origin")
					return
				}
			} else if strings.EqualFold(r.Header.Get("Sec-Fetch-Site"), "cross-site") {
				writeError(w, http.StatusForbidden, "forbidden cross-site request")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func readUploadedFile(r *http.Request, field string) ([]byte, string, error) {
	// Parse up to 64 MB in memory, spilling larger files to temp files automatically — no hard file-size limit!
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		return nil, "", fmt.Errorf("failed to parse upload: %w", err)
	}
	file, header, err := r.FormFile(field)
	if err != nil {
		return nil, "", fmt.Errorf("missing file field %q: %w", field, err)
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, "", fmt.Errorf("failed to read uploaded file: %w", err)
	}
	return data, header.Filename, nil
}

func (s *Server) triggerShutdown() {
	if s.shutdownFn == nil {
		return
	}
	s.shutdownOnce.Do(s.shutdownFn)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "ok",
		"app":     "SSpdfcraft",
		"version": AppVersion,
		"offline": true,
	})
}

func (s *Server) handleHeartbeat(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	s.mu.Lock()
	s.activeClients++
	s.hasEverConnect = true
	s.shutdownGen++
	if s.shutdownTimer != nil {
		s.shutdownTimer.Stop()
		s.shutdownTimer = nil
	}
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		s.activeClients--
		if s.autoShutdown && s.hasEverConnect && s.activeClients <= 0 && s.shutdownFn != nil {
			s.shutdownGen++
			gen := s.shutdownGen
			if s.shutdownTimer != nil {
				s.shutdownTimer.Stop()
			}
			s.shutdownTimer = time.AfterFunc(s.shutdownGrace, func() {
				s.mu.Lock()
				shouldStop := s.activeClients <= 0 && s.shutdownGen == gen
				s.mu.Unlock()
				if shouldStop {
					s.triggerShutdown()
				}
			})
		}
		s.mu.Unlock()
	}()

	_, _ = fmt.Fprintf(w, "data: connected\n\n")
	flusher.Flush()

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			_, _ = fmt.Fprintf(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	s.mu.Lock()
	s.shutdownGen++
	if s.shutdownTimer != nil {
		s.shutdownTimer.Stop()
		s.shutdownTimer = nil
	}
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]string{"status": "shutting_down"})
	if s.shutdownFn != nil {
		go func() {
			time.Sleep(100 * time.Millisecond)
			s.triggerShutdown()
		}()
	}
}

func (s *Server) handleOptimize(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	data, filename, err := readUploadedFile(r, "file")
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()

	out, err := pdfops.Optimize(ctx, data)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}

	outName := suffixFilename(filename, "-optimized.pdf")
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, outName))
	w.Header().Set("X-Original-Size", strconv.Itoa(len(data)))
	w.Header().Set("X-Optimized-Size", strconv.Itoa(len(out)))
	w.Header().Set("Access-Control-Expose-Headers", "X-Original-Size, X-Optimized-Size")
	_, _ = w.Write(out)
}

func (s *Server) handleRepair(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	data, filename, err := readUploadedFile(r, "file")
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()

	out, err := pdfops.Repair(ctx, data)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}

	outName := suffixFilename(filename, "-repaired.pdf")
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, outName))
	_, _ = w.Write(out)
}

func (s *Server) handleEncrypt(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	data, filename, err := readUploadedFile(r, "file")
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	opts := pdfops.EncryptOptions{
		UserPassword:  r.FormValue("userPassword"),
		OwnerPassword: r.FormValue("ownerPassword"),
		AllowPrint:    r.FormValue("allowPrint") != "false",
		AllowCopy:     r.FormValue("allowCopy") != "false",
		AllowModify:   r.FormValue("allowModify") == "true",
	}

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()

	out, err := pdfops.Encrypt(ctx, data, opts)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}

	outName := suffixFilename(filename, "-protected.pdf")
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, outName))
	_, _ = w.Write(out)
}

func (s *Server) handleDecrypt(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	data, filename, err := readUploadedFile(r, "file")
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	password := r.FormValue("password")

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()

	out, err := pdfops.Decrypt(ctx, data, password)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, "Could not unlock PDF. Please verify the password: "+err.Error())
		return
	}

	outName := suffixFilename(filename, "-unlocked.pdf")
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, outName))
	_, _ = w.Write(out)
}

func (s *Server) handleNUp(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	data, filename, err := readUploadedFile(r, "file")
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	n, _ := strconv.Atoi(r.FormValue("n"))
	if n == 0 {
		n = 2
	}
	border := r.FormValue("border") != "false"
	margin, _ := strconv.Atoi(r.FormValue("margin"))

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()

	out, err := pdfops.NUp(ctx, data, n, border, margin)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}

	outName := suffixFilename(filename, fmt.Sprintf("-%dup.pdf", n))
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, outName))
	_, _ = w.Write(out)
}

func (s *Server) handleExtractImages(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	data, filename, err := readUploadedFile(r, "file")
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()

	images, err := pdfops.ExtractImages(ctx, data)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}

	if r.URL.Query().Get("format") == "zip" || r.FormValue("format") == "zip" {
		if len(images) == 0 {
			writeError(w, http.StatusNotFound, "No embedded raster images were found in this PDF.")
			return
		}
		zipBytes, err := pdfops.ZipExtractedImages(images)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		outName := suffixFilename(filename, "-images.zip")
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, outName))
		_, _ = w.Write(zipBytes)
		return
	}

	type imagePreview struct {
		Filename string `json:"filename"`
		Page     int    `json:"page"`
		Width    int    `json:"width"`
		Height   int    `json:"height"`
		FileType string `json:"fileType"`
		Size     int    `json:"size"`
		DataURL  string `json:"dataUrl"`
	}

	previews := make([]imagePreview, 0, len(images))
	for _, img := range images {
		mimeType := "image/png"
		switch img.FileType {
		case "jpg", "jpeg":
			mimeType = "image/jpeg"
		case "webp":
			mimeType = "image/webp"
		case "tif", "tiff":
			mimeType = "image/tiff"
		}
		previews = append(previews, imagePreview{
			Filename: img.Filename,
			Page:     img.Page,
			Width:    img.Width,
			Height:   img.Height,
			FileType: img.FileType,
			Size:     img.Size,
			DataURL:  "data:" + mimeType + ";base64," + base64.StdEncoding.EncodeToString(img.Data),
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"count":  len(previews),
		"images": previews,
	})
}

func (s *Server) handleInspect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	data, filename, err := readUploadedFile(r, "file")
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	password := r.FormValue("password")

	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()

	res, err := pdfops.Inspect(ctx, data, filename, password)
	if err != nil && res == nil {
		writeError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleExportDocx(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var payload struct {
		Title    string            `json:"title"`
		Filename string            `json:"filename"`
		Pages    []pdfops.DocxPage `json:"pages"`
	}
	if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload: "+err.Error())
		return
	}
	docxBytes, err := pdfops.BuildDocx(payload.Title, payload.Pages)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	outName := suffixFilename(payload.Filename, ".docx")
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, outName))
	_, _ = w.Write(docxBytes)
}

func suffixFilename(orig, suffix string) string {
	base := filepath.Base(orig)
	if base == "" || base == "." {
		base = "document.pdf"
	}
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if stem == "" {
		stem = "document"
	}
	// Sanitize quotes/newlines for Content-Disposition safety
	stem = strings.NewReplacer(`"`, "", "\r", "", "\n", "").Replace(stem)
	return stem + suffix
}
