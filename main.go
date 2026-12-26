package main

import (
	"context"
	"embed"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/sushandhewaju/SSpdfcraft/internal/launcher"
	"github.com/sushandhewaju/SSpdfcraft/internal/server"
)

// version is overridden at release build time via -ldflags "-X main.version=<tag>".
var version = "dev"

//go:embed all:web/dist
var embeddedWeb embed.FS

func formatVersion() string {
	return fmt.Sprintf("SSpdfcraft %s", version)
}

const defaultPortFallbackAttempts = 50

// listenWithFallback binds host:requestedPort, or if requestedPort > 0 and busy,
// tries successive ports up to maxAttempts until a free port is bound.
// When requestedPort <= 0, the OS chooses a free ephemeral port (:0).
func listenWithFallback(host string, requestedPort int, maxAttempts int) (net.Listener, int, error) {
	if requestedPort <= 0 {
		ln, err := net.Listen("tcp", fmt.Sprintf("%s:0", host))
		if err != nil {
			return nil, 0, err
		}
		return ln, ln.Addr().(*net.TCPAddr).Port, nil
	}
	if maxAttempts < 1 {
		maxAttempts = 1
	}
	var lastErr error
	for i := 0; i < maxAttempts; i++ {
		p := requestedPort + i
		if p > 65535 {
			break
		}
		ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", host, p))
		if err == nil {
			return ln, ln.Addr().(*net.TCPAddr).Port, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no valid port available starting at %d", requestedPort)
	}
	return nil, 0, lastErr
}

type appOptions struct {
	Port                int
	PortAttempts        int
	NoOpen              bool
	AutoShutdown        bool
	ShutdownGrace       time.Duration
	SingleInstance      bool
	DataDir             string
	WebFS               fs.FS
	OpenDelay           time.Duration
	OpenAppWindow       func(string) error
	ShowMessageBox      func(title, msg string) error
	HTTPClient          *http.Client
	OnReady             func(appURL string)
}

func runApp(parentCtx context.Context, opts appOptions) error {
	if opts.DataDir == "" {
		opts.DataDir = launcher.AppDataDir()
	}
	if opts.PortAttempts <= 0 {
		opts.PortAttempts = defaultPortFallbackAttempts
	}
	if opts.ShutdownGrace <= 0 {
		opts.ShutdownGrace = server.DefaultShutdownGrace
	}
	openFn := opts.OpenAppWindow
	if openFn == nil {
		openFn = launcher.OpenAppWindow
	}
	msgBoxFn := opts.ShowMessageBox
	if msgBoxFn == nil {
		msgBoxFn = launcher.ShowMessageBox
	}
	errLog := launcher.NewRotatingLog(launcher.LogFilePath(opts.DataDir), launcher.MaxLogBytes)
	logErr := func(format string, args ...any) {
		msg := fmt.Sprintf(format, args...)
		log.Printf("%s", msg)
		_ = errLog.Append(msg)
	}

	// Single-instance check: if another SSpdfcraft copy is already serving, open it and exit quietly.
	if opts.SingleInstance {
		if existingURL, ok := launcher.FindRunningInstance(opts.DataDir, opts.HTTPClient); ok {
			if !opts.NoOpen {
				if err := openFn(existingURL); err != nil {
					logErr("could not open existing instance at %s: %v", existingURL, err)
					_ = msgBoxFn(
						"SSpdfcraft",
						fmt.Sprintf("SSpdfcraft is already running, but could not open your browser automatically.\n\nOpen this address in your browser:\n%s", existingURL),
					)
				}
			}
			return nil
		}
	}

	webFS := opts.WebFS
	if webFS == nil {
		var err error
		webFS, err = fs.Sub(embeddedWeb, "web/dist")
		if err != nil {
			logErr("failed to mount embedded web UI: %v", err)
			_ = msgBoxFn("SSpdfcraft Error", fmt.Sprintf("Failed to initialize embedded UI: %v", err))
			return err
		}
	}

	ln, actualPort, err := listenWithFallback("127.0.0.1", opts.Port, opts.PortAttempts)
	if err != nil {
		logErr("failed to bind local port starting at %d: %v", opts.Port, err)
		_ = msgBoxFn("SSpdfcraft Error", fmt.Sprintf("Could not start local server on 127.0.0.1: %v", err))
		return err
	}
	appURL := fmt.Sprintf("http://127.0.0.1:%d", actualPort)

	if opts.SingleInstance {
		if err := launcher.WriteInstance(opts.DataDir, launcher.InstanceInfo{
			URL: appURL,
			PID: os.Getpid(),
		}); err != nil {
			logErr("could not write instance marker: %v", err)
		} else {
			defer launcher.RemoveInstance(opts.DataDir, appURL)
		}
	}

	ctx, stop := context.WithCancel(parentCtx)
	defer stop()

	handler := server.NewWithOptions(webFS, server.Options{
		AutoShutdown:  opts.AutoShutdown,
		ShutdownGrace: opts.ShutdownGrace,
		ShutdownFn:    stop,
	})
	httpSrv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 30 * time.Second,
	}

	serveErrCh := make(chan error, 1)
	go func() {
		if err := httpSrv.Serve(ln); err != nil && err != http.ErrServerClosed {
			logErr("server error: %v", err)
			serveErrCh <- err
			stop()
		}
	}()

	fmt.Printf("%s running at %s (100%% offline)\n", formatVersion(), appURL)
	if opts.OnReady != nil {
		opts.OnReady(appURL)
	}

	if !opts.NoOpen {
		if opts.OpenDelay > 0 {
			time.Sleep(opts.OpenDelay)
		}
		if err := openFn(appURL); err != nil {
			logErr("could not auto-open browser window for %s: %v", appURL, err)
			_ = msgBoxFn(
				"SSpdfcraft",
				fmt.Sprintf("SSpdfcraft is running, but could not open your browser automatically.\n\nOpen this address in your browser:\n%s", appURL),
			)
		}
	}

	<-ctx.Done()

	shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(shutCtx)

	select {
	case err := <-serveErrCh:
		return err
	default:
		return nil
	}
}

func main() {
	portFlag := flag.Int("port", 0, "Port to bind on 127.0.0.1 (0 picks a free port automatically)")
	noOpen := flag.Bool("no-open", false, "Do not automatically open the app window")
	noAutoShutdown := flag.Bool("no-autoshutdown", false, "Keep server running after the app window is closed")
	versionFlag := flag.Bool("version", false, "Print version and exit")
	flag.Parse()

	if *versionFlag {
		fmt.Println(formatVersion())
		return
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	err := runApp(ctx, appOptions{
		Port:           *portFlag,
		PortAttempts:   defaultPortFallbackAttempts,
		NoOpen:         *noOpen,
		AutoShutdown:   !*noAutoShutdown && !*noOpen,
		ShutdownGrace:  server.DefaultShutdownGrace,
		SingleInstance: !*noOpen,
		OpenDelay:      150 * time.Millisecond,
	})
	if err != nil {
		os.Exit(1)
	}
}
