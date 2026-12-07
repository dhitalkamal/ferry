package files

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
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
	st.freeSpace = func(string) (int64, error) { return 1 << 40, nil }
	// most tests use tiny files; TestSizeBelowOneSealedChunkIs400 uses the real minimum
	st.minSize = 1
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

const sc = minChunk // sealed chunk size used by most tests

func (e *env) create(rid string, size, chunk int64, m string) *http.Response {
	e.t.Helper()
	body := fmt.Sprintf(`{"size":%d,"chunk":%d,"meta":%q}`, size, chunk, m)
	return e.do("POST", "/api/rooms/"+rid+"/uploads", strings.NewReader(body), nil)
}

func (e *env) mustCreate(rid string, size int64) string {
	e.t.Helper()
	resp := e.create(rid, size, sc, meta)
	if resp.StatusCode != http.StatusCreated {
		e.t.Fatalf("create status = %d, want 201", resp.StatusCode)
	}
	var out struct{ ID string }
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		e.t.Fatal(err)
	}
	if !idPattern.MatchString(out.ID) {
		e.t.Fatalf("upload id %q has the wrong shape", out.ID)
	}
	return out.ID
}

func (e *env) put(rid, uid string, n int, data []byte) *http.Response {
	e.t.Helper()
	return e.do("PUT", fmt.Sprintf("/api/rooms/%s/uploads/%s/chunks/%d", rid, uid, n), bytes.NewReader(data), nil)
}

func (e *env) mustPut(rid, uid string, n int, data []byte) {
	e.t.Helper()
	if resp := e.put(rid, uid, n, data); resp.StatusCode != http.StatusNoContent {
		e.t.Fatalf("put chunk %d status = %d, want 204", n, resp.StatusCode)
	}
}

func (e *env) done(rid, uid string) *http.Response {
	e.t.Helper()
	return e.do("POST", "/api/rooms/"+rid+"/uploads/"+uid+"/done", nil, nil)
}

// chunkOf slices data the way a client does with chunk size sc.
func chunkOf(data []byte, n int) []byte {
	lo := n * sc
	hi := min(len(data), lo+sc)
	return data[lo:hi]
}

func chunkCount(size int) int { return (size + sc - 1) / sc }

// upload runs a whole session and returns the first response that is not a
// success, or the done response.
func (e *env) upload(rid string, data []byte) *http.Response {
	e.t.Helper()
	resp := e.create(rid, int64(len(data)), sc, meta)
	if resp.StatusCode != http.StatusCreated {
		return resp
	}
	var out struct{ ID string }
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		e.t.Fatal(err)
	}
	for n := 0; n < chunkCount(len(data)); n++ {
		if r := e.put(rid, out.ID, n, chunkOf(data, n)); r.StatusCode != http.StatusNoContent {
			return r
		}
	}
	return e.done(rid, out.ID)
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

func TestSizeOverMaxFileIs413(t *testing.T) {
	e := newEnv(t)
	e.store.MaxFile = 10
	if resp := e.create(ridA, 11, sc, meta); resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Errorf("status = %d, want 413", resp.StatusCode)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d, %d after a refused create", n, b)
	}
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
		{"POST", "/api/rooms/short/uploads"},
		{"POST", "/api/rooms/" + strings.Repeat("A", 23) + "/uploads"},
		{"POST", "/api/rooms/AAAAAAAAAAAAAAAAAAAA!A/uploads"},
		{"PUT", "/api/rooms/" + ridA + "/uploads/short/chunks/0"},
		{"GET", "/api/rooms/" + ridA + "/uploads/..%2F..%2Fx"},
		{"POST", "/api/rooms/" + ridA + "/uploads/short/done"},
		{"DELETE", "/api/rooms/" + ridA + "/uploads/short"},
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

func TestBadCreateFieldsAre400(t *testing.T) {
	e := newEnv(t)
	cases := map[string]string{
		"missing meta":  `{"size":1,"chunk":65564}`,
		"long meta":     fmt.Sprintf(`{"size":1,"chunk":65564,"meta":%q}`, strings.Repeat("a", 2049)),
		"bad chars":     `{"size":1,"chunk":65564,"meta":"not base64!"}`,
		"padding":       `{"size":1,"chunk":65564,"meta":"YQ=="}`,
		"zero size":     `{"size":0,"chunk":65564,"meta":"YQ"}`,
		"negative size": `{"size":-5,"chunk":65564,"meta":"YQ"}`,
		"small chunk":   `{"size":1,"chunk":65563,"meta":"YQ"}`,
		"big chunk":     `{"size":1,"chunk":16777245,"meta":"YQ"}`,
		"not json":      `size=1`,
	}
	for name, body := range cases {
		resp := e.do("POST", "/api/rooms/"+ridA+"/uploads", strings.NewReader(body), nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400", name, resp.StatusCode)
		}
	}
	// the limits themselves are allowed
	for _, c := range []int64{minChunk, maxChunk} {
		if resp := e.create(ridA, 1, c, strings.Repeat("a", 2048)); resp.StatusCode != http.StatusCreated {
			t.Errorf("chunk %d: status = %d, want 201", c, resp.StatusCode)
		}
	}
}

func TestForeignOriginIs403(t *testing.T) {
	e := newEnv(t)
	id := e.mustUpload(ridA, []byte("data"))
	host := strings.TrimPrefix(e.srv.URL, "http://")

	bad := map[string]string{"Origin": "https://evil.example"}
	if r := e.do("POST", "/api/rooms/"+ridA+"/uploads", strings.NewReader(`{"size":1,"chunk":65564,"meta":"YQ"}`), bad); r.StatusCode != http.StatusForbidden {
		t.Errorf("create upload = %d, want 403", r.StatusCode)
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
	uid := e.mustCreate(ridA, 10)
	body := io.NopCloser(strings.NewReader("0123456789"))
	resp := e.do("PUT", "/api/rooms/"+ridA+"/uploads/"+uid+"/chunks/0", body, nil)
	if resp.StatusCode != http.StatusLengthRequired {
		t.Errorf("status = %d, want 411", resp.StatusCode)
	}
	if got := e.have(ridA, uid); len(got) != 0 {
		t.Errorf("have = %v, want none", got)
	}
}

func (e *env) have(rid, uid string) []int {
	e.t.Helper()
	resp := e.do("GET", "/api/rooms/"+rid+"/uploads/"+uid, nil, nil)
	if resp.StatusCode != http.StatusOK {
		e.t.Fatalf("have status = %d", resp.StatusCode)
	}
	var out struct{ Have []int }
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		e.t.Fatal(err)
	}
	return out.Have
}

// state reports open sessions, their key slots and chunk bodies.
func (e *env) state() (sessions, slots, bodies int) {
	e.store.mu.Lock()
	defer e.store.mu.Unlock()
	for _, n := range e.store.uploads {
		slots += n
	}
	for _, n := range e.store.bodies {
		bodies += n
	}
	return len(e.store.sessions), slots, bodies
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

func TestOpenSessionHoldsItsBytes(t *testing.T) {
	e := newEnv(t)
	e.store.MaxStorage = 10
	uid := e.mustCreate(ridA, 8)
	if resp := e.upload(ridB, make([]byte, 5)); resp.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("status = %d, want 507 while 8 bytes are reserved", resp.StatusCode)
	}
	e.mustPut(ridA, uid, 0, make([]byte, 8))
	if resp := e.done(ridA, uid); resp.StatusCode != http.StatusCreated {
		t.Errorf("done status = %d, want 201", resp.StatusCode)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d, %d after done", n, b)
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

func pattern(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i*31 + i>>8)
	}
	return b
}

func TestChunksOutOfOrderThenDoneIsIdentical(t *testing.T) {
	e := newEnv(t)
	data := pattern(2*sc + 1234)
	uid := e.mustCreate(ridA, int64(len(data)))
	for _, n := range []int{2, 0, 1} {
		e.mustPut(ridA, uid, n, chunkOf(data, n))
	}
	if got := e.have(ridA, uid); len(got) != 3 || got[0] != 0 || got[1] != 1 || got[2] != 2 {
		t.Errorf("have = %v, want [0 1 2]", got)
	}
	resp := e.done(ridA, uid)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("done status = %d, want 201", resp.StatusCode)
	}
	var out struct{ ID string }
	json.NewDecoder(resp.Body).Decode(&out)
	if out.ID != uid {
		t.Errorf("file id = %q, want the upload id %q", out.ID, uid)
	}
	got, _ := io.ReadAll(e.get(ridA, out.ID).Body)
	if !bytes.Equal(got, data) {
		t.Error("downloaded bytes differ from uploaded bytes")
	}
	if names := e.onDisk(); len(names) != 1 || names[0] != out.ID {
		t.Errorf("data dir = %v, want only the blob", names)
	}
	list := e.store.List(ridA)
	if len(list) != 1 || list[0].Size != int64(len(data)) || list[0].Meta != meta {
		t.Errorf("list = %+v", list)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d, %d after done", n, b)
	}
	if s, k, _ := e.state(); s != 0 || k != 0 {
		t.Errorf("sessions = %d, key slots = %d after done", s, k)
	}
}

func TestDuplicateChunkOverwrites(t *testing.T) {
	e := newEnv(t)
	data := pattern(sc + 10)
	uid := e.mustCreate(ridA, int64(len(data)))
	e.mustPut(ridA, uid, 0, make([]byte, sc))
	e.mustPut(ridA, uid, 0, chunkOf(data, 0))
	e.mustPut(ridA, uid, 1, chunkOf(data, 1))
	if got := e.have(ridA, uid); len(got) != 2 {
		t.Errorf("have = %v, want 2 entries", got)
	}
	if r := e.done(ridA, uid); r.StatusCode != http.StatusCreated {
		t.Fatalf("done status = %d", r.StatusCode)
	}
	got, _ := io.ReadAll(e.get(ridA, uid).Body)
	if !bytes.Equal(got, data) {
		t.Error("the resent chunk did not replace the first copy")
	}
}

func TestWrongChunkLengthsAreRefused(t *testing.T) {
	e := newEnv(t)
	uid := e.mustCreate(ridA, 2*sc+100) // chunks of sc, sc, 100
	cases := []struct {
		name string
		n    int
		len  int
		want int
	}{
		{"short", 0, sc - 1, http.StatusBadRequest},
		{"long", 0, sc + 1, http.StatusRequestEntityTooLarge},
		{"empty", 1, 0, http.StatusBadRequest},
		{"last too long", 2, 101, http.StatusRequestEntityTooLarge},
		{"last too short", 2, 99, http.StatusBadRequest},
		{"last at full size", 2, sc, http.StatusRequestEntityTooLarge},
	}
	for _, c := range cases {
		if resp := e.put(ridA, uid, c.n, make([]byte, c.len)); resp.StatusCode != c.want {
			t.Errorf("%s: status = %d, want %d", c.name, resp.StatusCode, c.want)
		}
	}
	if got := e.have(ridA, uid); len(got) != 0 {
		t.Errorf("have = %v, want none after refused chunks", got)
	}
	e.mustPut(ridA, uid, 2, make([]byte, 100))
}

func TestChunkNumberOutOfRangeIs400(t *testing.T) {
	e := newEnv(t)
	uid := e.mustCreate(ridA, sc+1)
	for _, n := range []string{"2", "-1", "x", "99999999999999999999"} {
		resp := e.do("PUT", "/api/rooms/"+ridA+"/uploads/"+uid+"/chunks/"+n, bytes.NewReader(make([]byte, 1)), nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("chunk %s: status = %d, want 400", n, resp.StatusCode)
		}
	}
}

func (e *env) waitState(ok func(sessions, slots, bodies int) bool) {
	e.t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		s, k, b := e.state()
		if ok(s, k, b) {
			return
		}
		if time.Now().After(deadline) {
			e.t.Fatalf("state never settled: %d sessions, %d slots, %d bodies", s, k, b)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestShortBodyLeavesChunkMissing(t *testing.T) {
	e := newEnv(t)
	uid := e.mustCreate(ridA, 100)
	pr, pw := io.Pipe()
	req, _ := http.NewRequest("PUT", e.srv.URL+"/api/rooms/"+ridA+"/uploads/"+uid+"/chunks/0", pr)
	req.ContentLength = 100
	errc := make(chan error, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			resp.Body.Close()
		}
		errc <- err
	}()
	pw.Write(make([]byte, 40))
	pw.CloseWithError(io.ErrUnexpectedEOF)
	<-errc
	if got := e.have(ridA, uid); len(got) != 0 {
		t.Errorf("have = %v, want none after a cut body", got)
	}
	if resp := e.done(ridA, uid); resp.StatusCode != http.StatusConflict {
		t.Errorf("done status = %d, want 409", resp.StatusCode)
	}
}

func TestDoneWithMissingChunkIs409(t *testing.T) {
	e := newEnv(t)
	uid := e.mustCreate(ridA, 2*sc)
	e.mustPut(ridA, uid, 1, make([]byte, sc))
	if resp := e.done(ridA, uid); resp.StatusCode != http.StatusConflict {
		t.Fatalf("done status = %d, want 409", resp.StatusCode)
	}
	if len(e.store.List(ridA)) != 0 || len(e.gotEvents()) != 0 {
		t.Error("a file or event appeared for an incomplete upload")
	}
	// the session survives, and the missing chunk completes it
	e.mustPut(ridA, uid, 0, make([]byte, sc))
	if resp := e.done(ridA, uid); resp.StatusCode != http.StatusCreated {
		t.Errorf("done after the last chunk = %d, want 201", resp.StatusCode)
	}
	if ev := e.gotEvents(); len(ev) != 1 || ev[0].typ != "file" || ev[0].rid != ridA {
		t.Errorf("events = %+v, want one file event", ev)
	}
}

func TestCancelFreesReservationAndKeySlot(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return "k" }
	e.store.MaxFiles = 1
	uid := e.mustCreate(ridA, 50)
	e.mustPut(ridA, uid, 0, make([]byte, 50))
	if s, k, _ := e.state(); s != 1 || k != 1 {
		t.Fatalf("sessions = %d, slots = %d, want 1 and 1", s, k)
	}
	if resp := e.create(ridA, 50, sc, meta); resp.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("second create = %d, want 507 while the first holds the slot", resp.StatusCode)
	}
	resp := e.do("DELETE", "/api/rooms/"+ridA+"/uploads/"+uid, nil, nil)
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("cancel status = %d, want 204", resp.StatusCode)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d, %d after cancel", n, b)
	}
	if s, k, _ := e.state(); s != 0 || k != 0 {
		t.Errorf("sessions = %d, slots = %d after cancel", s, k)
	}
	if names := e.onDisk(); len(names) != 0 {
		t.Errorf("data dir = %v, want empty", names)
	}
	if r := e.do("DELETE", "/api/rooms/"+ridA+"/uploads/"+uid, nil, nil); r.StatusCode != http.StatusNotFound {
		t.Errorf("second cancel = %d, want 404", r.StatusCode)
	}
	e.mustUpload(ridA, []byte("fits again"))
}

func TestIdleSessionIsSwept(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return "k" }
	e.store.UploadIdle = time.Hour
	uid := e.mustCreate(ridA, 2*sc)
	e.mustPut(ridA, uid, 0, make([]byte, sc))

	e.clock.advance(59 * time.Minute)
	e.store.Sweep()
	if s, _, _ := e.state(); s != 1 {
		t.Fatal("session dropped before it was idle for an hour")
	}
	// a chunk counts as activity
	e.mustPut(ridA, uid, 1, make([]byte, sc))
	e.clock.advance(59 * time.Minute)
	e.store.Sweep()
	if s, _, _ := e.state(); s != 1 {
		t.Fatal("a chunk did not reset the idle timer")
	}
	e.clock.advance(time.Minute)
	e.store.Sweep()
	if s, k, _ := e.state(); s != 0 || k != 0 {
		t.Errorf("sessions = %d, slots = %d after the sweep", s, k)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d, %d after the sweep", n, b)
	}
	if names := e.onDisk(); len(names) != 0 {
		t.Errorf("data dir = %v, want empty", names)
	}
	if r := e.put(ridA, uid, 0, make([]byte, sc)); r.StatusCode != http.StatusNotFound {
		t.Errorf("put after sweep = %d, want 404", r.StatusCode)
	}
	if r := e.done(ridA, uid); r.StatusCode != http.StatusNotFound {
		t.Errorf("done after sweep = %d, want 404", r.StatusCode)
	}
	e.store.mu.Lock()
	_, room := e.store.rooms[ridA]
	e.store.mu.Unlock()
	if room {
		t.Error("empty room entry kept after the sweep")
	}
}

func TestSessionCaps(t *testing.T) {
	e := newEnv(t)
	e.store.MaxTotal = 100
	e.store.MaxStorage = 150
	e.store.MaxFiles = 2
	e.mustCreate(ridA, 60)
	if r := e.create(ridA, 41, sc, meta); r.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("room bytes: status = %d, want 507", r.StatusCode)
	}
	e.mustCreate(ridA, 40)
	if r := e.create(ridA, 1, sc, meta); r.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("room files: status = %d, want 507", r.StatusCode)
	}
	e.mustCreate(ridB, 50)
	if r := e.create(ridB, 1, sc, meta); r.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("storage: status = %d, want 507", r.StatusCode)
	}
	if n, b := e.pendingState(); n != 3 || b != 150 {
		t.Errorf("pending = %d, %d, want 3 and 150", n, b)
	}
}

func TestSessionsPerKeyAreLimited(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return r.Header.Get("X-Key") }
	mk := func(key string) *http.Response {
		return e.do("POST", "/api/rooms/"+ridA+"/uploads",
			strings.NewReader(fmt.Sprintf(`{"size":1,"chunk":%d,"meta":"YQ"}`, sc)), map[string]string{"X-Key": key})
	}
	var first string
	for i := 0; i < DefaultMaxUploadsPerKey; i++ {
		r := mk("k")
		if r.StatusCode != http.StatusCreated {
			t.Fatalf("create %d = %d", i, r.StatusCode)
		}
		if i == 0 {
			var out struct{ ID string }
			json.NewDecoder(r.Body).Decode(&out)
			first = out.ID
		}
	}
	if r := mk("k"); r.StatusCode != http.StatusTooManyRequests {
		t.Errorf("5th create = %d, want 429", r.StatusCode)
	}
	if n, _ := e.pendingState(); n != DefaultMaxUploadsPerKey {
		t.Errorf("pending = %d, a refused create must not reserve", n)
	}
	if r := mk("other"); r.StatusCode != http.StatusCreated {
		t.Errorf("other key = %d, want 201", r.StatusCode)
	}
	e.do("DELETE", "/api/rooms/"+ridA+"/uploads/"+first, nil, nil)
	if r := mk("k"); r.StatusCode != http.StatusCreated {
		t.Errorf("create after a cancel = %d, want 201", r.StatusCode)
	}
}

func TestChunkBodiesPerKeyAreLimited(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return "k" }
	e.store.MaxUploadsPerKey = 10
	e.store.MaxBodiesPerKey = 2
	uid := e.mustCreate(ridA, 3*sc)
	var pws []*io.PipeWriter
	var dones []chan error
	for n := 0; n < 2; n++ {
		pr, pw := io.Pipe()
		req, _ := http.NewRequest("PUT", fmt.Sprintf("%s/api/rooms/%s/uploads/%s/chunks/%d", e.srv.URL, ridA, uid, n), pr)
		req.ContentLength = sc
		ch := make(chan error, 1)
		go func() {
			resp, err := http.DefaultClient.Do(req)
			if err == nil {
				resp.Body.Close()
			}
			ch <- err
		}()
		pws, dones = append(pws, pw), append(dones, ch)
	}
	e.waitState(func(_, _, bodies int) bool { return bodies == 2 })
	if r := e.put(ridA, uid, 2, make([]byte, sc)); r.StatusCode != http.StatusTooManyRequests {
		t.Errorf("third body = %d, want 429", r.StatusCode)
	}
	for i, pw := range pws {
		pw.Write(make([]byte, sc))
		pw.Close()
		if err := <-dones[i]; err != nil {
			t.Error(err)
		}
	}
	e.waitState(func(_, _, bodies int) bool { return bodies == 0 })
	e.mustPut(ridA, uid, 2, make([]byte, sc))
}

func TestUploadOfAnotherRoomIs404(t *testing.T) {
	e := newEnv(t)
	uid := e.mustCreate(ridA, 10)
	e.mustPut(ridA, uid, 0, make([]byte, 10))
	if r := e.put(ridB, uid, 0, make([]byte, 10)); r.StatusCode != http.StatusNotFound {
		t.Errorf("put = %d, want 404", r.StatusCode)
	}
	if r := e.do("GET", "/api/rooms/"+ridB+"/uploads/"+uid, nil, nil); r.StatusCode != http.StatusNotFound {
		t.Errorf("have = %d, want 404", r.StatusCode)
	}
	if r := e.done(ridB, uid); r.StatusCode != http.StatusNotFound {
		t.Errorf("done = %d, want 404", r.StatusCode)
	}
	if r := e.do("DELETE", "/api/rooms/"+ridB+"/uploads/"+uid, nil, nil); r.StatusCode != http.StatusNotFound {
		t.Errorf("cancel = %d, want 404", r.StatusCode)
	}
	if r := e.done(ridA, uid); r.StatusCode != http.StatusCreated {
		t.Errorf("owner done = %d, want 201 after the foreign attempts", r.StatusCode)
	}
}

func TestPutAfterDoneIs404AndDoesNotChangeTheFile(t *testing.T) {
	e := newEnv(t)
	data := pattern(100)
	uid := e.mustCreate(ridA, 100)
	e.mustPut(ridA, uid, 0, data)
	if r := e.done(ridA, uid); r.StatusCode != http.StatusCreated {
		t.Fatalf("done = %d", r.StatusCode)
	}
	if r := e.put(ridA, uid, 0, make([]byte, 100)); r.StatusCode != http.StatusNotFound {
		t.Errorf("put after done = %d, want 404", r.StatusCode)
	}
	if r := e.done(ridA, uid); r.StatusCode != http.StatusNotFound {
		t.Errorf("second done = %d, want 404", r.StatusCode)
	}
	got, _ := io.ReadAll(e.get(ridA, uid).Body)
	if !bytes.Equal(got, data) {
		t.Error("a late chunk changed the committed file")
	}
}

func TestRoomGoneAtCreateIs404(t *testing.T) {
	e := newEnv(t)
	e.setOffline(ridA, true)
	if r := e.create(ridA, 10, sc, meta); r.StatusCode != http.StatusNotFound {
		t.Errorf("create = %d, want 404", r.StatusCode)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d, %d", n, b)
	}
	e.store.Live = nil
	if r := e.create(ridB, 10, sc, meta); r.StatusCode != http.StatusNotFound {
		t.Errorf("nil Live: create = %d, want 404", r.StatusCode)
	}
}

func TestRoomGoneBeforeDoneIs404AndReleases(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return "k" }
	uid := e.mustCreate(ridA, 8)
	e.mustPut(ridA, uid, 0, make([]byte, 8))
	e.setOffline(ridA, true)
	if r := e.done(ridA, uid); r.StatusCode != http.StatusNotFound {
		t.Fatalf("done = %d, want 404", r.StatusCode)
	}
	if n := len(e.store.List(ridA)); n != 0 {
		t.Errorf("%d files listed, want none", n)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("reservation left: %d uploads, %d bytes", n, b)
	}
	if s, k, _ := e.state(); s != 0 || k != 0 {
		t.Errorf("sessions = %d, slots = %d", s, k)
	}
	if names := e.onDisk(); len(names) != 0 {
		t.Errorf("data dir = %v, want empty", names)
	}
	if len(e.gotEvents()) != 0 {
		t.Error("an event was sent for a dropped upload")
	}
}

func TestRangeDownloadReturnsExactChunk(t *testing.T) {
	e := newEnv(t)
	data := pattern(3*sc + 77)
	id := e.mustUpload(ridA, data)
	hdr := map[string]string{"Range": fmt.Sprintf("bytes=%d-%d", sc, 2*sc-1)}
	resp := e.do("GET", "/api/rooms/"+ridA+"/files/"+id, nil, hdr)
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("status = %d, want 206", resp.StatusCode)
	}
	got, _ := io.ReadAll(resp.Body)
	if !bytes.Equal(got, data[sc:2*sc]) {
		t.Error("range bytes differ")
	}
	if cr := resp.Header.Get("Content-Range"); cr != fmt.Sprintf("bytes %d-%d/%d", sc, 2*sc-1, len(data)) {
		t.Errorf("Content-Range = %q", cr)
	}
	for k, want := range map[string]string{
		"Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
	} {
		if got := resp.Header.Get(k); got != want {
			t.Errorf("%s = %q, want %q", k, got, want)
		}
	}
	if cd := resp.Header.Get("Content-Disposition"); cd != "" {
		t.Errorf("Content-Disposition = %q, want none", cd)
	}
	// the short last chunk
	hdr = map[string]string{"Range": fmt.Sprintf("bytes=%d-%d", 3*sc, len(data)-1)}
	resp = e.do("GET", "/api/rooms/"+ridA+"/files/"+id, nil, hdr)
	got, _ = io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusPartialContent || !bytes.Equal(got, data[3*sc:]) {
		t.Errorf("last chunk: status = %d, %d bytes", resp.StatusCode, len(got))
	}
	hdr = map[string]string{"Range": "bytes=0-1,5-6"}
	if r := e.do("GET", "/api/rooms/"+ridA+"/files/"+id, nil, hdr); r.StatusCode != http.StatusRequestedRangeNotSatisfiable {
		t.Errorf("two ranges = %d, want 416", r.StatusCode)
	}
	hdr = map[string]string{"Range": fmt.Sprintf("bytes=%d-", len(data))}
	if r := e.do("GET", "/api/rooms/"+ridA+"/files/"+id, nil, hdr); r.StatusCode != http.StatusRequestedRangeNotSatisfiable {
		t.Errorf("past the end = %d, want 416", r.StatusCode)
	}
}

func TestFreeDiskCheck(t *testing.T) {
	e := newEnv(t)
	const size = 1000
	e.store.freeSpace = func(string) (int64, error) { return size + diskMargin - 1, nil }
	if r := e.create(ridA, size, sc, meta); r.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("one byte short: status = %d, want 507", r.StatusCode)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d, %d after a refusal", n, b)
	}
	e.store.freeSpace = func(string) (int64, error) { return size + diskMargin, nil }
	e.mustCreate(ridA, size)
	// the first reservation counts against the free space of the second
	if r := e.create(ridA, size, sc, meta); r.StatusCode != http.StatusInsufficientStorage {
		t.Errorf("second session: status = %d, want 507", r.StatusCode)
	}
	e.store.freeSpace = func(string) (int64, error) { return 0, errors.New("boom") }
	if r := e.create(ridB, size, sc, meta); r.StatusCode != http.StatusInternalServerError {
		t.Errorf("statfs error: status = %d, want 500", r.StatusCode)
	}
}

func TestRealFreeSpaceIsPositive(t *testing.T) {
	n, err := freeSpace(t.TempDir())
	if err != nil || n <= 0 {
		t.Errorf("freeSpace = %d, %v", n, err)
	}
}

func TestOldPostFilesRouteIsGone(t *testing.T) {
	e := newEnv(t)
	resp := e.do("POST", "/api/rooms/"+ridA+"/files", strings.NewReader("x"), map[string]string{"X-Meta": meta})
	if resp.StatusCode != http.StatusNotFound && resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("status = %d, want 404 or 405", resp.StatusCode)
	}
}

func TestSizeBelowOneSealedChunkIs400(t *testing.T) {
	e := newEnv(t)
	e.store.minSize = chunkOverhead // the real minimum, which newEnv lowers
	if r := e.create(ridA, chunkOverhead-1, sc, meta); r.StatusCode != http.StatusBadRequest {
		t.Errorf("size 27 = %d, want 400", r.StatusCode)
	}
	if r := e.create(ridA, chunkOverhead, sc, meta); r.StatusCode != http.StatusCreated {
		t.Errorf("size 28 = %d, want 201", r.StatusCode)
	}
	if n, _ := e.pendingState(); n != 1 {
		t.Errorf("pending = %d, a refused create must not reserve", n)
	}
}

func TestDefaultMinSizeIs28(t *testing.T) {
	st, err := New(t.TempDir(), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	if st.minSize != 28 {
		t.Errorf("minSize = %d, want 28", st.minSize)
	}
}

func TestSessionsOnTheServerAreLimited(t *testing.T) {
	e := newEnv(t)
	e.store.MaxSessions = 2
	a := e.mustCreate(ridA, 30)
	e.mustCreate(ridB, 30)
	r := e.create(ridA, 30, sc, meta)
	if r.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("third create = %d, want 503", r.StatusCode)
	}
	if b, _ := io.ReadAll(r.Body); !strings.Contains(string(b), "server busy, try again later") {
		t.Errorf("body = %q", b)
	}
	if n, _ := e.pendingState(); n != 2 {
		t.Errorf("pending = %d, a refused create must not reserve", n)
	}
	e.do("DELETE", "/api/rooms/"+ridA+"/uploads/"+a, nil, nil)
	e.mustCreate(ridA, 30)
}

func TestSessionCountDefaultIs200(t *testing.T) {
	st, err := New(t.TempDir(), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	if st.MaxSessions != 200 || st.MaxBodies != 16 || st.UploadMaxAge != 12*time.Hour ||
		st.MaxReservedPerKey != 20<<30 || st.ChunkTimeout != 5*time.Minute {
		t.Errorf("defaults = %d %d %v %d %v", st.MaxSessions, st.MaxBodies, st.UploadMaxAge, st.MaxReservedPerKey, st.ChunkTimeout)
	}
}

func TestReservedBytesPerKeyAreCapped(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return r.Header.Get("X-Key") }
	e.store.MaxReservedPerKey = 100
	e.store.MaxUploadsPerKey = 10
	mk := func(rid, key string, size int) *http.Response {
		body := fmt.Sprintf(`{"size":%d,"chunk":%d,"meta":"YQ"}`, size, sc)
		return e.do("POST", "/api/rooms/"+rid+"/uploads", strings.NewReader(body), map[string]string{"X-Key": key})
	}
	first := mk(ridA, "k", 60)
	if first.StatusCode != http.StatusCreated {
		t.Fatalf("first = %d", first.StatusCode)
	}
	var out struct{ ID string }
	json.NewDecoder(first.Body).Decode(&out)
	r := mk(ridA, "k", 41)
	if r.StatusCode != http.StatusInsufficientStorage {
		t.Fatalf("over the cap = %d, want 507", r.StatusCode)
	}
	if b, _ := io.ReadAll(r.Body); !strings.Contains(string(b), "too much reserved by this network") {
		t.Errorf("body = %q", b)
	}
	if r := mk(ridB, "other", 100); r.StatusCode != http.StatusCreated {
		t.Errorf("other network = %d, want 201", r.StatusCode)
	}
	if r := mk(ridA, "k", 40); r.StatusCode != http.StatusCreated {
		t.Errorf("exactly at the cap = %d, want 201", r.StatusCode)
	}
	// a cancel gives the bytes back
	e.do("DELETE", "/api/rooms/"+ridA+"/uploads/"+out.ID, nil, nil)
	if r := mk(ridA, "k", 60); r.StatusCode != http.StatusCreated {
		t.Errorf("after a cancel = %d, want 201", r.StatusCode)
	}
}

func TestReservedBytesAreReleasedWhenAnUploadFinishes(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return "k" }
	e.store.MaxReservedPerKey = 50
	e.mustUpload(ridA, make([]byte, 50))
	e.mustUpload(ridA, make([]byte, 50))
	e.store.mu.Lock()
	left := len(e.store.reserved)
	e.store.mu.Unlock()
	if left != 0 {
		t.Errorf("reserved map has %d entries after the uploads finished", left)
	}
}

func TestSessionHasAHardLifetime(t *testing.T) {
	e := newEnv(t)
	e.store.UploadIdle = time.Hour
	e.store.UploadMaxAge = 3 * time.Hour
	uid := e.mustCreate(ridA, 2*sc)
	for i := 0; i < 5; i++ {
		e.clock.advance(35 * time.Minute)
		e.mustPut(ridA, uid, 0, make([]byte, sc)) // always active
		e.store.Sweep()
		if s, _, _ := e.state(); s != 1 && i < 4 {
			t.Fatalf("session dropped after %d min, before its lifetime", 35*(i+1))
		}
	}
	// 5 x 35 min is 175 min: still alive
	if s, _, _ := e.state(); s != 1 {
		t.Fatal("session dropped before 3 h")
	}
	e.clock.advance(10 * time.Minute)
	e.mustPut(ridA, uid, 1, make([]byte, sc))
	e.store.Sweep()
	if s, _, _ := e.state(); s != 0 {
		t.Error("an active session outlived its hard lifetime")
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d, %d after the sweep", n, b)
	}
	if names := e.onDisk(); len(names) != 0 {
		t.Errorf("data dir = %v, want empty", names)
	}
}

func TestChunkPutNeedsALiveRoom(t *testing.T) {
	e := newEnv(t)
	uid := e.mustCreate(ridA, 8)
	e.setOffline(ridA, true)
	r := e.put(ridA, uid, 0, make([]byte, 8))
	if r.StatusCode != http.StatusNotFound {
		t.Fatalf("put to an empty room = %d, want 404", r.StatusCode)
	}
	if b, _ := io.ReadAll(r.Body); !strings.Contains(string(b), "no such room") {
		t.Errorf("body = %q", b)
	}
	e.setOffline(ridA, false)
	if got := e.have(ridA, uid); len(got) != 0 {
		t.Errorf("have = %v, want none", got)
	}
	e.mustPut(ridA, uid, 0, make([]byte, 8))
}

// holdPut starts a chunk PUT whose body stays open until the returned
// writer is used.
func (e *env) holdPut(rid, uid string, n int, size int64, key string) (*io.PipeWriter, chan *http.Response) {
	pr, pw := io.Pipe()
	req, _ := http.NewRequest("PUT", fmt.Sprintf("%s/api/rooms/%s/uploads/%s/chunks/%d", e.srv.URL, rid, uid, n), pr)
	req.ContentLength = size
	req.Header.Set("X-Key", key)
	ch := make(chan *http.Response, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			resp = nil
		}
		ch <- resp
	}()
	return pw, ch
}

func TestChunkBodiesOnTheServerAreLimited(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return r.Header.Get("X-Key") }
	e.store.MaxBodies = 2
	e.store.MaxBodiesPerKey = 8
	e.store.MaxUploadsPerKey = 10
	uid := e.mustCreate(ridA, 4*sc)
	pw1, d1 := e.holdPut(ridA, uid, 0, sc, "k1")
	pw2, d2 := e.holdPut(ridA, uid, 1, sc, "k2")
	e.waitState(func(_, _, bodies int) bool { return bodies == 2 })
	r := e.do("PUT", fmt.Sprintf("/api/rooms/%s/uploads/%s/chunks/2", ridA, uid), bytes.NewReader(make([]byte, sc)), map[string]string{"X-Key": "k3"})
	if r.StatusCode != http.StatusTooManyRequests {
		t.Errorf("third body from a third network = %d, want 429", r.StatusCode)
	}
	pw1.Write(make([]byte, sc))
	pw1.Close()
	pw2.Write(make([]byte, sc))
	pw2.Close()
	for _, d := range []chan *http.Response{d1, d2} {
		if resp := <-d; resp == nil || resp.StatusCode != http.StatusNoContent {
			t.Errorf("held put = %v, want 204", resp)
		}
	}
	e.waitState(func(_, _, bodies int) bool { return bodies == 0 })
	e.store.mu.Lock()
	all := e.store.bodiesAll
	e.store.mu.Unlock()
	if all != 0 {
		t.Errorf("bodiesAll = %d after the bodies ended, want 0", all)
	}
	e.mustPut(ridA, uid, 2, make([]byte, sc))
}

func TestSlowChunkHitsTheHardDeadline(t *testing.T) {
	e := newEnv(t)
	e.store.ChunkTimeout = 300 * time.Millisecond
	uid := e.mustCreate(ridA, sc)
	pw, done := e.holdPut(ridA, uid, 0, sc, "k")
	// a trickle keeps the idle deadline alive, so only the hard one can end it
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				if _, err := pw.Write([]byte{1}); err != nil {
					return
				}
			}
		}
	}()
	var resp *http.Response
	select {
	case resp = <-done:
	case <-time.After(5 * time.Second):
		close(stop)
		t.Fatal("a slow chunk was never cut off")
	}
	close(stop)
	pw.Close()
	if resp == nil || resp.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("slow chunk = %v, want 408", resp)
	}
	resp.Body.Close()
	if got := e.have(ridA, uid); len(got) != 0 {
		t.Errorf("have = %v, want none", got)
	}
	e.waitState(func(_, _, bodies int) bool { return bodies == 0 })
	e.mustPut(ridA, uid, 0, make([]byte, sc))
}

func TestFailedRenameClosesTheSession(t *testing.T) {
	e := newEnv(t)
	e.store.KeyOf = func(r *http.Request) string { return "k" }
	e.store.rename = func(from, to string) error { return errors.New("disk on fire") }
	uid := e.mustCreate(ridA, 8)
	e.mustPut(ridA, uid, 0, make([]byte, 8))
	if r := e.done(ridA, uid); r.StatusCode != http.StatusInternalServerError {
		t.Fatalf("done = %d, want 500", r.StatusCode)
	}
	if s, k, _ := e.state(); s != 0 || k != 0 {
		t.Errorf("sessions = %d, slots = %d after a failed rename", s, k)
	}
	if n, b := e.pendingState(); n != 0 || b != 0 {
		t.Errorf("pending = %d, %d after a failed rename", n, b)
	}
	if names := e.onDisk(); len(names) != 0 {
		t.Errorf("data dir = %v, want empty", names)
	}
	if r := e.done(ridA, uid); r.StatusCode != http.StatusNotFound {
		t.Errorf("retry = %d, want 404 (the session is closed)", r.StatusCode)
	}
	if len(e.store.List(ridA)) != 0 || len(e.gotEvents()) != 0 {
		t.Error("a file or event appeared for a failed upload")
	}
}
