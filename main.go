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

	webFS, err := fs.Sub(embeddedWeb, "web/dist")
	if err != nil {
		log.Fatalf("failed to mount embedded web UI: %v", err)
	}

	addr := fmt.Sprintf("127.0.0.1:%d", *portFlag)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("failed to listen on %s: %v", addr, err)
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port
	appURL := fmt.Sprintf("http://127.0.0.1:%d", actualPort)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	autoShutdown := !*noAutoShutdown && *portFlag == 0
	var httpSrv *http.Server

	shutdownFn := func() {
		stop()
	}

	handler := server.New(webFS, autoShutdown, shutdownFn)
	httpSrv = &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 30 * time.Second,
	}

	go func() {
		if err := httpSrv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Printf("server error: %v", err)
		}
	}()

	fmt.Printf("SSpdfcraft v%s running at %s (100%% offline, unlimited)\n", server.AppVersion, appURL)

	if !*noOpen {
		// Short delay to guarantee listener is accepting connections before browser opens
		time.Sleep(150 * time.Millisecond)
		if err := launcher.OpenAppWindow(appURL); err != nil {
			log.Printf("could not auto-open window: %v (open %s manually)", err, appURL)
		}
	}

	<-ctx.Done()

	shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(shutCtx)
}
