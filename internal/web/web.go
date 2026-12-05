// Package web serves the embedded page and the health check.
package web

import (
	"io/fs"
	"net/http"
	"strings"

	assets "wifi-clip/web"
)

// Handler serves the embedded static folder at / and GET /healthz.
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
	mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// the page must never be served stale after an upgrade
		if r.URL.Path == "/" || r.URL.Path == "/index.html" {
			w.Header().Set("Cache-Control", "no-store")
		}
		// no directory listings
		if r.URL.Path != "/" && strings.HasSuffix(r.URL.Path, "/") {
			http.NotFound(w, r)
			return
		}
		files.ServeHTTP(w, r)
	}))
	return mux
}
