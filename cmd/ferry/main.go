// Command ferry serves a no-login shared clipboard.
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
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"ferry/internal/files"
	"ferry/internal/hub"
	"ferry/internal/room"
	"ferry/internal/web"
)

func main() {
	if err := run(os.Args[1:], os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "ferry:", err)
		os.Exit(1)
	}
}

// parseSize reads a byte count with an optional K, M or G suffix (powers of 1024).
func parseSize(s string) (int64, error) {
	mult := int64(1)
	t := strings.ToUpper(strings.TrimSpace(s))
	t = strings.TrimSuffix(t, "B")
	if t != "" {
		switch t[len(t)-1] {
		case 'K':
			mult = 1 << 10
		case 'M':
			mult = 1 << 20
		case 'G':
			mult = 1 << 30
		}
		if mult != 1 {
			t = t[:len(t)-1]
		}
	}
	n, err := strconv.ParseInt(t, 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("bad size %q: use a positive number with an optional K, M or G, like 512M", s)
	}
	return n * mult, nil
}

// options are the parsed command line flags.
type options struct {
	addr       string
	trustProxy bool
	dataDir    string
	storageCap int64
	fileCap    int64
}

func parseFlags(args []string, out io.Writer) (options, error) {
	var o options
	fs := flag.NewFlagSet("ferry", flag.ContinueOnError)
	fs.SetOutput(out)
	fs.StringVar(&o.addr, "addr", ":8080", "listen address")
	// trust the last X-Forwarded-For entry when behind our own reverse proxy
	fs.BoolVar(&o.trustProxy, "trust-proxy", false, "trust X-Forwarded-For")
	fs.StringVar(&o.dataDir, "data-dir", "", "folder for uploaded ciphertext (default: new temp folder)")
	maxStorage := fs.String("max-storage", "50G", "cap on all stored uploads, e.g. 512M or 50G")
	maxFile := fs.String("max-file", "10G", "largest single file (plaintext), e.g. 512M or 10G")
	if err := fs.Parse(args); err != nil {
		return o, fmt.Errorf("parse flags: %w", err)
	}
	var err error
	if o.storageCap, err = parseSize(*maxStorage); err != nil {
		return o, fmt.Errorf("-max-storage: %w", err)
	}
	if o.fileCap, err = parseSize(*maxFile); err != nil {
		return o, fmt.Errorf("-max-file: %w", err)
	}
	return o, nil
}

// apply sets the size limits. The file allowance covers the 28 bytes sealed
// onto each 8 MiB chunk.
func (o options) apply(store *files.Store) {
	store.MaxStorage = o.storageCap
	store.MaxFile = o.fileCap + fileAllowance
}

const fileAllowance = 1 << 20

func run(args []string, out io.Writer) error {
	opts, err := parseFlags(args, out)
	if err != nil {
		return err
	}
	addr, trustProxy, dataDir := &opts.addr, &opts.trustProxy, &opts.dataDir

	// the temp dir goes last: sweepers and handlers must be done with it
	if *dataDir == "" {
		d, err := os.MkdirTemp("", "ferry-")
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
	opts.apply(store)

	h := hub.New()
	h.Files = store
	store.OnEvent = h.Broadcast
	store.Live = h.HasClients
	keyOf := func(r *http.Request) string {
		return room.Key(room.ClientIP(r, *trustProxy))
	}
	store.KeyOf = keyOf
	mux := http.NewServeMux()
	mux.Handle("GET /ws", h.Handler(keyOf))
	mux.Handle("/api/", store.Handler())
	mux.Handle("/", web.Handler())

	// no server-wide Read/WriteTimeout: they would kill long-lived WebSockets.
	// Uploads and downloads set their own deadlines.
	srv := &http.Server{
		Addr:              *addr,
		Handler:           web.Secure(mux),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	sigctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// sweepers outlive srv.Shutdown, so they have their own context
	bgctx, stopBg := context.WithCancel(context.Background())
	var bg sync.WaitGroup
	bg.Add(2)
	go func() {
		defer bg.Done()
		h.Pairs.Run(bgctx, time.Minute)
	}()
	go func() {
		defer bg.Done()
		store.Run(bgctx, time.Minute)
	}()
	stopSweepers := func() {
		stopBg()
		bg.Wait()
	}

	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	fmt.Fprintf(out, "listening on %s\n", *addr)

	select {
	case err := <-errc:
		stopSweepers()
		return fmt.Errorf("serve: %w", err)
	case <-sigctx.Done():
	}

	// WebSockets are hijacked, so Shutdown does not wait for them: close them
	// with a going-away frame first
	h.Close()
	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	shutErr := srv.Shutdown(sctx)
	if shutErr != nil {
		// end running upload handlers before the data dir is removed
		srv.Close()
	}
	stopSweepers()
	if shutErr != nil {
		return fmt.Errorf("shutdown: %w", shutErr)
	}
	if err := <-errc; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("serve: %w", err)
	}
	return nil
}
