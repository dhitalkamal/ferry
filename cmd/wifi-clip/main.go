// Command wifi-clip serves a no-login shared clipboard.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"wifi-clip/internal/files"
	"wifi-clip/internal/hub"
	"wifi-clip/internal/room"
	"wifi-clip/internal/web"
)

func main() {
	if err := run(os.Args[1:], os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "wifi-clip:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("wifi-clip", flag.ContinueOnError)
	fs.SetOutput(out)
	addr := fs.String("addr", ":8080", "listen address")
	// trust the last X-Forwarded-For entry when behind our own reverse proxy
	trustProxy := fs.Bool("trust-proxy", false, "trust X-Forwarded-For")
	dataDir := fs.String("data-dir", "", "folder for uploaded ciphertext (default: new temp folder)")
	if err := fs.Parse(args); err != nil {
		return fmt.Errorf("parse flags: %w", err)
	}

	if *dataDir == "" {
		d, err := os.MkdirTemp("", "wifi-clip-")
		if err != nil {
			return fmt.Errorf("create data dir: %w", err)
		}
		defer os.RemoveAll(d)
		*dataDir = d
	}
	store, err := files.New(*dataDir, time.Now)
	if err != nil {
		return fmt.Errorf("open file store: %w", err)
	}

	h := hub.New()
	h.Files = store
	store.OnEvent = h.Broadcast
	mux := http.NewServeMux()
	mux.Handle("GET /ws", h.Handler(func(r *http.Request) string {
		return room.Key(room.ClientIP(r, *trustProxy))
	}))
	mux.Handle("/api/", store.Handler())
	mux.Handle("/", web.Handler())

	srv := &http.Server{
		Addr:              *addr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go h.Pairs.Run(ctx, time.Minute)
	go store.Run(ctx, time.Minute)

	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	fmt.Fprintf(out, "listening on %s\n", *addr)

	select {
	case err := <-errc:
		return fmt.Errorf("serve: %w", err)
	case <-ctx.Done():
	}

	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Shutdown(sctx); err != nil {
		return fmt.Errorf("shutdown: %w", err)
	}
	if err := <-errc; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("serve: %w", err)
	}
	return nil
}
