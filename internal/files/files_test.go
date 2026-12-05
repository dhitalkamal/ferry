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
	// offline holds rids with no connected client
	offline map[string]bool
}

func newEnv(t *testing.T) *env {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "data")
	clk := &clock{t: time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)}
	st, err := New(dir, clk.now)
	if err != nil {
		t.Fatal(err)
	}
	e := &env{t: t, store: st, dir: dir, clock: clk, offline: map[string]bool{}}
	st.Live = func(rid string) bool {
		e.mu.Lock()
		defer e.mu.Unlock()
		return !e.offline[rid]
	}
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

func (e *env) setOffline(rid string, off bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.offline[rid] = off
}

func TestUploadToRoomWithoutLiveClientIs404(t *testing.T) {
	e := newEnv(t)
	id := e.mustUpload(ridA, []byte("kept"))
	e.setOffline(ridA, true)
	if resp := e.upload(ridA, []byte("x")); resp.StatusCode != http.StatusNotFound {
		t.Errorf("upload status = %d, want 404", resp.StatusCode)
	}
	if resp := e.get(ridA, id); resp.StatusCode != http.StatusOK {
		t.Errorf("download of existing file status = %d, want 200", resp.StatusCode)
	}
	resp := e.do("DELETE", "/api/rooms/"+ridA+"/files/"+id, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Errorf("delete status = %d, want 204", resp.StatusCode)
	}
	// no hook wired at all: fail closed
	e.store.Live = nil
	if resp := e.upload(ridB, []byte("x")); resp.StatusCode != http.StatusNotFound {
		t.Errorf("nil Live: status = %d, want 404", resp.StatusCode)
	}
}

func TestMissingContentLengthIs411(t *testing.T) {
	e := newEnv(t)
	body := io.NopCloser(strings.NewReader("x"))
	resp := e.do("POST", "/api/rooms/"+ridA+"/files", body, map[string]string{"X-Meta": meta})
	if resp.StatusCode != http.StatusLengthRequired {
		t.Errorf("status = %d, want 411", resp.StatusCode)
	}
	if names := e.onDisk(); len(names) != 0 {
		t.Errorf("data dir = %v, want empty", names)
	}
}

func (e *env) pendingState() (int, int64) {
	e.store.mu.Lock()
	defer e.store.mu.Unlock()
	var n int
	var b int64
	for _, rf := range e.store.rooms {
		n += rf.pending
		b += rf.pendingBytes
	}
	return n, b
}

func TestGlobalByteCapIs507AndReleases(t *testing.T) {
	e := newEnv(t)
	e.store.MaxStorage = 25
	e.mustUpload(ridA, make([]byte, 10))
	e.mustUpload(ridB, make([]byte, 10))
	if resp := e.upload(ridA, make([]byte, 6)); resp.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("status = %d, want 507", resp.StatusCode)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d slots, %d bytes after a refused upload, want 0", n, b)
	}
	e.mustUpload(ridA, make([]byte, 5))
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d slots, %d bytes after commit, want 0", n, b)
	}
}

func TestInFlightUploadHoldsItsBytes(t *testing.T) {
	e := newEnv(t)
	e.store.MaxStorage = 10
	pr, pw := io.Pipe()
	req, err := http.NewRequest("POST", e.srv.URL+"/api/rooms/"+ridA+"/files", pr)
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = 8
	req.Header.Set("X-Meta", meta)
	done := make(chan *http.Response, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Error(err)
			done <- nil
			return
		}
		done <- resp
	}()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if n, _ := e.pendingState(); n == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("upload never reserved its slot")
		}
		time.Sleep(time.Millisecond)
	}
	if resp := e.upload(ridB, make([]byte, 5)); resp.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("status = %d, want 507 while 8 bytes are reserved", resp.StatusCode)
	}
	pw.Write(make([]byte, 8))
	pw.Close()
	if resp := <-done; resp != nil {
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Errorf("held upload status = %d, want 201", resp.StatusCode)
		}
	}
}

func TestRoomsWithFilesCapIs507(t *testing.T) {
	e := newEnv(t)
	e.store.MaxRooms = 1
	e.mustUpload(ridA, []byte("x"))
	if resp := e.upload(ridB, []byte("x")); resp.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("status = %d, want 507", resp.StatusCode)
	}
	e.mustUpload(ridA, []byte("y"))
}

func TestExpiredFilesFreeQuotaBeforeSweep(t *testing.T) {
	e := newEnv(t)
	e.store.MaxStorage = 10
	e.store.MaxRooms = 1
	e.store.MaxFiles = 1
	e.mustUpload(ridA, make([]byte, 10))
	if resp := e.upload(ridB, make([]byte, 10)); resp.StatusCode != http.StatusInsufficientStorage {
		t.Fatalf("before expiry: status = %d, want 507", resp.StatusCode)
	}
	e.clock.advance(25 * time.Hour)
	// no Sweep call: the old blob is still on disk
	e.mustUpload(ridB, make([]byte, 10))
}

func TestFailedRemoveKeepsEntryForRetry(t *testing.T) {
	e := newEnv(t)
	id := e.mustUpload(ridA, []byte("x"))
	blob := filepath.Join(e.dir, id)
	// a non-empty directory in place of the blob makes os.Remove fail with
	// an error other than NotExist
	if err := os.Remove(blob); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(blob, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(blob, "keep"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	resp := e.do("DELETE", "/api/rooms/"+ridA+"/files/"+id, nil, nil)
	if resp.StatusCode != http.StatusInternalServerError {
		t.Errorf("delete status = %d, want 500", resp.StatusCode)
	}
	if len(e.store.List(ridA)) != 1 {
		t.Error("entry dropped although the blob is still on disk")
	}
	e.clock.advance(25 * time.Hour)
	e.store.Sweep()
	e.store.mu.Lock()
	_, kept := e.store.rooms[ridA].files[id]
	e.store.mu.Unlock()
	if !kept {
		t.Error("sweep dropped an entry whose blob could not be removed")
	}
	if err := os.RemoveAll(blob); err != nil {
		t.Fatal(err)
	}
	e.store.Sweep()
	e.store.mu.Lock()
	_, rest := e.store.rooms[ridA]
	e.store.mu.Unlock()
	if rest {
		t.Error("entry still indexed after the blob is gone")
	}
}

func TestDownloadHasNosniff(t *testing.T) {
	e := newEnv(t)
	id := e.mustUpload(ridA, []byte("x"))
	resp := e.get(ridA, id)
	if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
}

// slowUpload starts an upload whose body stays open until the returned
// pipe is closed. The result arrives on the channel.
func (e *env) slowUpload(rid string, size int64) (*io.PipeWriter, <-chan *http.Response) {
	e.t.Helper()
	pr, pw := io.Pipe()
	req, err := http.NewRequest("POST", e.srv.URL+"/api/rooms/"+rid+"/files", pr)
	if err != nil {
		e.t.Fatal(err)
	}
	req.ContentLength = size
	req.Header.Set("X-Meta", meta)
	done := make(chan *http.Response, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			e.t.Error(err)
			done <- nil
			return
		}
		done <- resp
	}()
	return pw, done
}

func (e *env) waitPending(n int) {
	e.t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if got, _ := e.pendingState(); got == n {
			return
		}
		if time.Now().After(deadline) {
			e.t.Fatalf("pending uploads never reached %d", n)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestRoomGoneBeforeCommitIs404AndReleases(t *testing.T) {
	e := newEnv(t)
	pw, done := e.slowUpload(ridA, 8)
	e.waitPending(1)
	e.mu.Lock()
	e.offline[ridA] = true
	e.mu.Unlock()
	pw.Write(make([]byte, 8))
	pw.Close()
	resp := <-done
	if resp == nil {
		t.Fatal("no response")
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
	if n := len(e.store.List(ridA)); n != 0 {
		t.Errorf("%d files listed, want none", n)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("reservation left: %d uploads, %d bytes", n, b)
	}
	list, err := os.ReadDir(e.dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 0 {
		t.Errorf("data dir has %d entries, want none", len(list))
	}
}

func TestUploadsPerKeyAreLimitedTo4(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return r.Header.Get("X-Key") }
	var writers []*io.PipeWriter
	var dones []<-chan *http.Response
	for i := 0; i < DefaultMaxUploadsPerKey; i++ {
		pw, done := e.slowUpload(ridA, 1)
		writers, dones = append(writers, pw), append(dones, done)
	}
	e.waitPending(DefaultMaxUploadsPerKey)
	if resp := e.upload(ridA, []byte("x")); resp.StatusCode != http.StatusTooManyRequests {
		t.Errorf("5th upload status = %d, want 429", resp.StatusCode)
	}
	other := e.do("POST", "/api/rooms/"+ridB+"/files", bytes.NewReader([]byte("x")),
		map[string]string{"X-Meta": meta, "X-Key": "other"})
	if other.StatusCode != http.StatusCreated {
		t.Errorf("other key status = %d, want 201", other.StatusCode)
	}
	for i, pw := range writers {
		pw.Write([]byte("x"))
		pw.Close()
		if r := <-dones[i]; r != nil {
			r.Body.Close()
		}
	}
	if resp := e.upload(ridA, []byte("x")); resp.StatusCode != http.StatusCreated {
		t.Errorf("upload after release status = %d, want 201", resp.StatusCode)
	}
}
