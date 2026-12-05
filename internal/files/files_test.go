package files

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	ridA = "AAAAAAAAAAAAAAAAAAAAAA"
	ridB = "BBBBBBBBBBBBBBBBBBBBBB"
	meta = "bWV0YWRhdGE"
)

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

type event struct{ rid, typ, data string }

type env struct {
	t      *testing.T
	store  *Store
	srv    *httptest.Server
	dir    string
	clock  *clock
	mu     sync.Mutex
	events []event
}

func newEnv(t *testing.T) *env {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "data")
	clk := &clock{t: time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)}
	st, err := New(dir, clk.now)
	if err != nil {
		t.Fatal(err)
	}
	e := &env{t: t, store: st, dir: dir, clock: clk}
	st.OnEvent = func(rid, typ, data string) {
		e.mu.Lock()
		defer e.mu.Unlock()
		e.events = append(e.events, event{rid, typ, data})
	}
	e.srv = httptest.NewServer(st.Handler())
	t.Cleanup(e.srv.Close)
	return e
}

func (e *env) gotEvents() []event {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]event(nil), e.events...)
}

func (e *env) do(method, path string, body io.Reader, hdr map[string]string) *http.Response {
	e.t.Helper()
	req, err := http.NewRequest(method, e.srv.URL+path, body)
	if err != nil {
		e.t.Fatal(err)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func (e *env) upload(rid string, data []byte) *http.Response {
	e.t.Helper()
	return e.do("POST", "/api/rooms/"+rid+"/files", bytes.NewReader(data), map[string]string{"X-Meta": meta})
}

func (e *env) mustUpload(rid string, data []byte) string {
	e.t.Helper()
	resp := e.upload(rid, data)
	if resp.StatusCode != http.StatusCreated {
		e.t.Fatalf("upload status = %d, want 201", resp.StatusCode)
	}
	var out struct {
		ID      string    `json:"id"`
		Expires time.Time `json:"expires"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		e.t.Fatal(err)
	}
	if !idPattern.MatchString(out.ID) {
		e.t.Fatalf("id %q has the wrong shape", out.ID)
	}
	if want := e.clock.now().Add(24 * time.Hour); !out.Expires.Equal(want) {
		e.t.Fatalf("expires = %v, want %v", out.Expires, want)
	}
	return out.ID
}

func (e *env) get(rid, id string) *http.Response {
	e.t.Helper()
	return e.do("GET", "/api/rooms/"+rid+"/files/"+id, nil, nil)
}

func (e *env) onDisk() []string {
	e.t.Helper()
	list, err := os.ReadDir(e.dir)
	if err != nil {
		e.t.Fatal(err)
	}
	var names []string
	for _, de := range list {
		names = append(names, de.Name())
	}
	return names
}

func TestUploadThenDownloadIsIdentical(t *testing.T) {
	e := newEnv(t)
	data := make([]byte, 100_000)
	for i := range data {
		data[i] = byte(i * 7)
	}
	id := e.mustUpload(ridA, data)

	resp := e.get(ridA, id)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "application/octet-stream" {
		t.Errorf("content type = %q", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("cache control = %q", cc)
	}
	got, _ := io.ReadAll(resp.Body)
	if !bytes.Equal(got, data) {
		t.Error("downloaded bytes differ from uploaded bytes")
	}
	if names := e.onDisk(); len(names) != 1 || names[0] != id {
		t.Errorf("data dir = %v, want only the blob %s", names, id)
	}

	ev := e.gotEvents()
	if len(ev) != 1 || ev[0].rid != ridA || ev[0].typ != "file" {
		t.Fatalf("events = %+v", ev)
	}
	var entry Entry
	if err := json.Unmarshal([]byte(ev[0].data), &entry); err != nil {
		t.Fatal(err)
	}
	if entry.ID != id || entry.Meta != meta || entry.Size != int64(len(data)) {
		t.Errorf("event entry = %+v", entry)
	}
}

func TestBodyOverLimitIs413(t *testing.T) {
	e := newEnv(t)
	e.store.MaxBody = 10

	if resp := e.upload(ridA, make([]byte, 11)); resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Errorf("known length: status = %d, want 413", resp.StatusCode)
	}
	// unknown length: the limit must still hold while reading
	body := io.NopCloser(strings.NewReader(strings.Repeat("x", 50)))
	resp := e.do("POST", "/api/rooms/"+ridA+"/files", body, map[string]string{"X-Meta": meta})
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Errorf("chunked: status = %d, want 413", resp.StatusCode)
	}
	if names := e.onDisk(); len(names) != 0 {
		t.Errorf("data dir = %v, want empty after rejected uploads", names)
	}
	// exactly the limit is fine
	e.mustUpload(ridA, make([]byte, 10))
}

func TestRoomCountLimitIs507(t *testing.T) {
	e := newEnv(t)
	e.store.MaxFiles = 3
	for i := 0; i < 3; i++ {
		e.mustUpload(ridA, []byte("x"))
	}
	if resp := e.upload(ridA, []byte("x")); resp.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("status = %d, want 507", resp.StatusCode)
	}
	// another room has its own budget
	e.mustUpload(ridB, []byte("x"))
	if names := e.onDisk(); len(names) != 4 {
		t.Errorf("data dir = %v, want 4 blobs", names)
	}
}

func TestRoomSizeLimitIs507(t *testing.T) {
	e := newEnv(t)
	e.store.MaxTotal = 20
	e.mustUpload(ridA, make([]byte, 10))
	e.mustUpload(ridA, make([]byte, 10))
	if resp := e.upload(ridA, make([]byte, 1)); resp.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("known length: status = %d, want 507", resp.StatusCode)
	}
	// unknown length is only checked after the body is read
	body := io.NopCloser(strings.NewReader("x"))
	resp := e.do("POST", "/api/rooms/"+ridA+"/files", body, map[string]string{"X-Meta": meta})
	if resp.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("chunked: status = %d, want 507", resp.StatusCode)
	}
	if names := e.onDisk(); len(names) != 2 {
		t.Errorf("data dir = %v, want 2 blobs and no leftovers", names)
	}
	// deleting frees the space
	id := e.mustDeleteFirst(ridA)
	_ = id
	e.mustUpload(ridA, make([]byte, 10))
}

func (e *env) mustDeleteFirst(rid string) string {
	e.t.Helper()
	list := e.store.List(rid)
	if len(list) == 0 {
		e.t.Fatal("no files to delete")
	}
	resp := e.do("DELETE", "/api/rooms/"+rid+"/files/"+list[0].ID, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		e.t.Fatalf("delete status = %d", resp.StatusCode)
	}
	return list[0].ID
}

func TestExpiredFileIs404AndSweptFromDisk(t *testing.T) {
	e := newEnv(t)
	id := e.mustUpload(ridA, []byte("secret"))
	e.clock.advance(24*time.Hour - time.Second)
	if resp := e.get(ridA, id); resp.StatusCode != http.StatusOK {
		t.Fatalf("before expiry: status = %d, want 200", resp.StatusCode)
	}

	e.clock.advance(time.Second)
	if resp := e.get(ridA, id); resp.StatusCode != http.StatusNotFound {
		t.Errorf("at expiry: status = %d, want 404", resp.StatusCode)
	}
	if names := e.onDisk(); len(names) != 1 {
		t.Fatalf("blob should stay until the sweep, dir = %v", names)
	}
	e.store.Sweep()
	if names := e.onDisk(); len(names) != 0 {
		t.Errorf("after sweep dir = %v, want empty", names)
	}
	if got := e.store.List(ridA); len(got) != 0 {
		t.Errorf("list after sweep = %+v", got)
	}
	ev := e.gotEvents()
	if last := ev[len(ev)-1]; last.typ != "file-gone" || last.data != id || last.rid != ridA {
		t.Errorf("last event = %+v, want file-gone %s", last, id)
	}
	// the sweep frees the room's quota
	e.store.MaxFiles = 1
	e.mustUpload(ridA, []byte("again"))
}

func TestDeleteThen404(t *testing.T) {
	e := newEnv(t)
	id := e.mustUpload(ridA, []byte("data"))
	resp := e.do("DELETE", "/api/rooms/"+ridA+"/files/"+id, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete status = %d, want 204", resp.StatusCode)
	}
	if resp := e.get(ridA, id); resp.StatusCode != http.StatusNotFound {
		t.Errorf("get after delete = %d, want 404", resp.StatusCode)
	}
	if resp := e.do("DELETE", "/api/rooms/"+ridA+"/files/"+id, nil, nil); resp.StatusCode != http.StatusNotFound {
		t.Errorf("second delete = %d, want 404", resp.StatusCode)
	}
	if names := e.onDisk(); len(names) != 0 {
		t.Errorf("data dir = %v, want empty", names)
	}
	ev := e.gotEvents()
	if last := ev[len(ev)-1]; last.typ != "file-gone" || last.data != id {
		t.Errorf("last event = %+v", last)
	}
}

func TestBadIdsAreRejectedWithoutTouchingDisk(t *testing.T) {
	e := newEnv(t)
	good := e.mustUpload(ridA, []byte("data"))
	// with the directory gone, any request that reached the file system
	// would fail with 500 or 404 instead of 400
	if err := os.RemoveAll(e.dir); err != nil {
		t.Fatal(err)
	}
	cases := []struct{ method, path string }{
		{"POST", "/api/rooms/short/files"},
		{"POST", "/api/rooms/" + strings.Repeat("A", 23) + "/files"},
		{"POST", "/api/rooms/AAAAAAAAAAAAAAAAAAAA!A/files"},
		{"GET", "/api/rooms/bad/files/" + good},
		{"GET", "/api/rooms/" + ridA + "/files/short"},
		{"GET", "/api/rooms/" + ridA + "/files/..%2F..%2Fetc%2Fpasswd"},
		{"GET", "/api/rooms/" + ridA + "/files/AAAAAAAAAAAAAAAAAAAA.."},
		{"DELETE", "/api/rooms/" + ridA + "/files/" + strings.Repeat("a", 23)},
		{"DELETE", "/api/rooms/x/files/" + good},
	}
	for _, c := range cases {
		resp := e.do(c.method, c.path, strings.NewReader("x"), map[string]string{"X-Meta": meta})
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s %s = %d, want 400", c.method, c.path, resp.StatusCode)
		}
	}
	if _, err := os.Stat(e.dir); !os.IsNotExist(err) {
		t.Errorf("data dir was recreated: %v", err)
	}
}

func TestBadMetaIs400(t *testing.T) {
	e := newEnv(t)
	for name, m := range map[string]string{
		"missing":   "",
		"too long":  strings.Repeat("a", 2049),
		"bad chars": "not base64!",
		"padding":   "YQ==",
	} {
		resp := e.do("POST", "/api/rooms/"+ridA+"/files", strings.NewReader("x"), map[string]string{"X-Meta": m})
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400", name, resp.StatusCode)
		}
	}
	// the limit itself is allowed
	resp := e.do("POST", "/api/rooms/"+ridA+"/files", strings.NewReader("x"), map[string]string{"X-Meta": strings.Repeat("a", 2048)})
	if resp.StatusCode != http.StatusCreated {
		t.Errorf("2048 byte meta: status = %d, want 201", resp.StatusCode)
	}
	if names := e.onDisk(); len(names) != 1 {
		t.Errorf("data dir = %v, want 1 blob", names)
	}
}

func TestForeignOriginIs403(t *testing.T) {
	e := newEnv(t)
	id := e.mustUpload(ridA, []byte("data"))
	host := strings.TrimPrefix(e.srv.URL, "http://")

	bad := map[string]string{"Origin": "https://evil.example", "X-Meta": meta}
	if r := e.do("POST", "/api/rooms/"+ridA+"/files", strings.NewReader("x"), bad); r.StatusCode != http.StatusForbidden {
		t.Errorf("upload = %d, want 403", r.StatusCode)
	}
	if r := e.do("GET", "/api/rooms/"+ridA+"/files/"+id, nil, bad); r.StatusCode != http.StatusForbidden {
		t.Errorf("download = %d, want 403", r.StatusCode)
	}
	if r := e.do("DELETE", "/api/rooms/"+ridA+"/files/"+id, nil, bad); r.StatusCode != http.StatusForbidden {
		t.Errorf("delete = %d, want 403", r.StatusCode)
	}
	if r := e.do("GET", "/api/rooms/"+ridA+"/files/"+id, nil, map[string]string{"Origin": "null"}); r.StatusCode != http.StatusForbidden {
		t.Errorf("null origin = %d, want 403", r.StatusCode)
	}
	if names := e.onDisk(); len(names) != 1 {
		t.Errorf("data dir = %v, want only the first blob", names)
	}

	same := map[string]string{"Origin": "http://" + host}
	if r := e.do("GET", "/api/rooms/"+ridA+"/files/"+id, nil, same); r.StatusCode != http.StatusOK {
		t.Errorf("same origin = %d, want 200", r.StatusCode)
	}
}

func TestFileOfOneRoomIsInvisibleToAnother(t *testing.T) {
	e := newEnv(t)
	id := e.mustUpload(ridA, []byte("room a only"))
	if r := e.get(ridB, id); r.StatusCode != http.StatusNotFound {
		t.Errorf("get under room B = %d, want 404", r.StatusCode)
	}
	if r := e.do("DELETE", "/api/rooms/"+ridB+"/files/"+id, nil, nil); r.StatusCode != http.StatusNotFound {
		t.Errorf("delete under room B = %d, want 404", r.StatusCode)
	}
	if r := e.get(ridA, id); r.StatusCode != http.StatusOK {
		t.Errorf("get under room A = %d, want 200 after the failed delete", r.StatusCode)
	}
	if got := e.store.List(ridB); len(got) != 0 {
		t.Errorf("room B list = %+v", got)
	}
}

func TestNewEmptiesOldBlobsOnly(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "AAAAAAAAAAAAAAAAAAAAAA")
	tmp := filepath.Join(dir, ".tmp-123")
	keep := filepath.Join(dir, "notes.txt")
	for _, p := range []string{old, tmp, keep} {
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := New(dir, time.Now); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{old, tmp} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Errorf("%s should be gone: %v", p, err)
		}
	}
	if _, err := os.Stat(keep); err != nil {
		t.Errorf("unrelated file was removed: %v", err)
	}
}

func TestListHidesExpired(t *testing.T) {
	e := newEnv(t)
	e.mustUpload(ridA, []byte("one"))
	e.clock.advance(23 * time.Hour)
	e.mustUpload(ridA, []byte("two"))
	e.clock.advance(2 * time.Hour)
	list := e.store.List(ridA)
	if len(list) != 1 || list[0].Size != 3 {
		t.Errorf("list = %+v, want only the newer file", list)
	}
}
