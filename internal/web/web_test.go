package web

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func get(t *testing.T, path string) (*http.Response, string) {
	t.Helper()
	srv := httptest.NewServer(Secure(Handler()))
	t.Cleanup(srv.Close)
	resp, err := http.Get(srv.URL + path)
	if err != nil {
		t.Fatalf("get %s: %v", path, err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return resp, string(b)
}

func TestIndex(t *testing.T) {
	resp, body := get(t, "/")
	if resp.StatusCode != 200 {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Errorf("Content-Type = %q, want text/html", ct)
	}
	if !strings.Contains(body, "<title>ferry</title>") {
		t.Errorf("body missing page title: %q", body)
	}
}

func TestScriptContentType(t *testing.T) {
	resp, body := get(t, "/js/main.js")
	if resp.StatusCode != 200 {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	ct := resp.Header.Get("Content-Type")
	if !strings.Contains(ct, "javascript") {
		t.Errorf("Content-Type = %q, want javascript", ct)
	}
	if !strings.Contains(body, "connecting") {
		t.Errorf("compiled script missing status text: %q", body)
	}
}

func TestStyleContentType(t *testing.T) {
	resp, _ := get(t, "/style.css")
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/css") {
		t.Errorf("Content-Type = %q, want text/css", ct)
	}
}

func TestHealthz(t *testing.T) {
	resp, body := get(t, "/healthz")
	if resp.StatusCode != 200 || body != "ok" {
		t.Errorf("got %d %q, want 200 ok", resp.StatusCode, body)
	}
}

func TestNotFound(t *testing.T) {
	resp, _ := get(t, "/nope")
	if resp.StatusCode != 404 {
		t.Errorf("status = %d, want 404", resp.StatusCode)
	}
}

func TestNoDirectoryListing(t *testing.T) {
	for _, p := range []string{"/js/", "/js"} {
		resp, body := get(t, p)
		if resp.StatusCode != 404 {
			t.Errorf("%s status = %d, want 404 (body %q)", p, resp.StatusCode, body)
		}
	}
}

func TestVendoredQRServed(t *testing.T) {
	resp, body := get(t, "/vendor/qrcode.js")
	if resp.StatusCode != 200 {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if !strings.Contains(body, "Kazuhiko Arase") || !strings.Contains(body, "MIT license") {
		t.Error("vendored QR encoder lost its license header")
	}
}

func TestSecurityHeaders(t *testing.T) {
	for _, path := range []string{"/", "/healthz", "/js/main.js", "/missing"} {
		resp, _ := get(t, path)
		csp := resp.Header.Get("Content-Security-Policy")
		for _, want := range []string{"default-src 'self'", "img-src 'self' data: blob:", "connect-src 'self'",
			"frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"} {
			if !strings.Contains(csp, want) {
				t.Errorf("%s: CSP %q missing %q", path, csp, want)
			}
		}
		if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
			t.Errorf("%s: X-Content-Type-Options = %q", path, got)
		}
		if got := resp.Header.Get("Referrer-Policy"); got != "no-referrer" {
			t.Errorf("%s: Referrer-Policy = %q", path, got)
		}
	}
}

// Assets change with every deploy and the embedded files carry no modification
// time to revalidate against, so no cache (browser or CDN) may keep them.
func TestAssetsNotCached(t *testing.T) {
	for _, p := range []string{"/style.css", "/js/main.js", "/vendor/qrcode.js"} {
		resp, _ := get(t, p)
		if got := resp.Header.Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s Cache-Control = %q, want no-store", p, got)
		}
	}
}
