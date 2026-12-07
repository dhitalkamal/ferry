// Package web serves the embedded page and the health check.
package web

import (
	"io/fs"
	"mime"
	"net/http"
	"strings"

	assets "ferry/web"
)

// CSP allows only our own origin. The QR is drawn on a canvas and downloads
// use blob: URLs, hence img-src data: blob:.
const CSP = "default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; " +
	"frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

// Secure adds the security headers to every response of next.
func Secure(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", CSP)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func init() {
	// the platform mime tables may lack these, which would break install
	mime.AddExtensionType(".webmanifest", "application/manifest+json")
	mime.AddExtensionType(".svg", "image/svg+xml")
}

// Handler serves the embedded static folder at / and GET /healthz. The
// caller wraps it with Secure; main does that once for every route.
func Handler() http.Handler {
	sub, err := fs.Sub(assets.Static, "static")
	if err != nil {
		// the embed directive guarantees the folder exists
		panic(err)
	}
	files := http.FileServer(http.FS(sub))

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Write([]byte("ok"))
	})
	// the service worker answers this POST; if it is not active the share
	// must not reach the server, so refuse it without reading the body
	mux.HandleFunc("POST /share-target", http.NotFound)
	// the service worker answers /dl/ for streamed downloads; a request that
	// reaches the server means no worker is active, so there is nothing here
	mux.HandleFunc("GET /dl/", http.NotFound)
	mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// nothing may be served stale after an upgrade: the page and its
		// scripts must match, and embedded files have no modtime to revalidate
		w.Header().Set("Cache-Control", "no-store")
		// no directory listings
		if r.URL.Path != "/" && strings.HasSuffix(r.URL.Path, "/") {
			http.NotFound(w, r)
			return
		}
		files.ServeHTTP(w, r)
	}))
	return mux
}
