package hub

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"ferry/internal/files"
)

func newFilesEnv(t *testing.T) (*env, *httptest.Server) {
	t.Helper()
	st, err := files.New(t.TempDir(), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	h := New()
	h.Files = st
	st.Live = h.HasClients
	st.OnEvent = h.Broadcast
	mux := http.NewServeMux()
	mux.Handle("/", h.Handler(func(r *http.Request) string {
		return r.Header.Get("X-Test-Room")
	}))
	mux.Handle("/api/", st.Handler())
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return &env{t: t, hub: h, srv: srv}, srv
}

// upload stores body as a one-chunk file through the session API.
func upload(t *testing.T, srv *httptest.Server, rid, meta, body string) string {
	t.Helper()
	base := srv.URL + "/api/rooms/" + rid + "/uploads"
	req := fmt.Sprintf(`{"size":%d,"chunk":%d,"meta":%q}`, len(body), 64<<10+28, meta)
	resp, err := http.Post(base, "application/json", strings.NewReader(req))
	if err != nil {
		t.Fatal(err)
	}
	var sess struct{ ID string }
	err = json.NewDecoder(resp.Body).Decode(&sess)
	resp.Body.Close()
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create upload status = %d, err = %v", resp.StatusCode, err)
	}
	put, _ := http.NewRequest("PUT", base+"/"+sess.ID+"/chunks/0", strings.NewReader(body))
	resp, err = http.DefaultClient.Do(put)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("chunk status = %d", resp.StatusCode)
	}
	resp, err = http.Post(base+"/"+sess.ID+"/done", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("done status = %d", resp.StatusCode)
	}
	var out struct{ ID string }
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	return out.ID
}

func TestUploadBroadcastsFileToRoomOnly(t *testing.T) {
	e, srv := newFilesEnv(t)
	a := e.dial("net-a")
	b := e.dial("net-a")
	other := e.dial("net-b")
	if a.rid != b.rid || a.rid == other.rid {
		t.Fatal("unexpected room layout")
	}

	id := upload(t, srv, a.rid, "bWV0YQ", sealedBody)
	for _, c := range []*conn{a, b} {
		m := c.nextOfType(t, "file")
		var f struct {
			ID, Meta string
			Size     int64
			Expires  string
		}
		if err := json.Unmarshal([]byte(m.Data), &f); err != nil {
			t.Fatalf("data %q: %v", m.Data, err)
		}
		if f.ID != id || f.Meta != "bWV0YQ" || f.Size != int64(len(sealedBody)) || f.Expires == "" {
			t.Errorf("file = %+v", f)
		}
	}

	// the first upload finished before this one, so a leak into the other
	// room would arrive first
	otherID := upload(t, srv, other.rid, "bWV0YQ", sealedBody)
	var f struct{ ID string }
	json.Unmarshal([]byte(other.nextOfType(t, "file").Data), &f)
	if f.ID != otherID {
		t.Fatalf("other room got file %q, want only its own %q", f.ID, otherID)
	}
}

// dialRaw connects without reading hello.
func (e *env) dialRaw(room string) *conn {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	url := "ws" + strings.TrimPrefix(e.srv.URL, "http")
	c, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{
		HTTPHeader: http.Header{"X-Test-Room": {room}},
	})
	if err != nil {
		e.t.Fatalf("dial: %v", err)
	}
	e.t.Cleanup(func() { c.CloseNow() })
	return &conn{c: c}
}

func TestLateJoinerGetsFilesBetweenHelloAndPeers(t *testing.T) {
	e, srv := newFilesEnv(t)
	a := e.dial("net-a")
	id := upload(t, srv, a.rid, "bWV0YQ", sealedBody)

	late := e.dialRaw("net-a")
	hello := late.next(t)
	second := late.next(t)
	third := late.next(t)
	if hello.Type != "hello" || second.Type != "files" || third.Type != "peers" {
		t.Fatalf("order = %s, %s, %s", hello.Type, second.Type, third.Type)
	}
	var list []struct{ ID string }
	if err := json.Unmarshal([]byte(second.Data), &list); err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].ID != id {
		t.Errorf("list = %+v, want [%s]", list, id)
	}

	// an empty room still gets an empty array
	empty := e.dialRaw("net-empty")
	empty.next(t)
	if m := empty.next(t); m.Type != "files" || m.Data != "[]" {
		t.Errorf("empty room files = %+v", m)
	}
}

func TestDeleteBroadcastsFileGone(t *testing.T) {
	e, srv := newFilesEnv(t)
	a := e.dial("net-a")
	b := e.dial("net-a")
	id := upload(t, srv, a.rid, "bWV0YQ", sealedBody)
	a.nextOfType(t, "file")
	b.nextOfType(t, "file")

	req, _ := http.NewRequest("DELETE", srv.URL+"/api/rooms/"+a.rid+"/files/"+id, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete status = %d", resp.StatusCode)
	}
	for _, c := range []*conn{a, b} {
		if m := c.nextOfType(t, "file-gone"); m.Data != id {
			t.Errorf("file-gone data = %q, want %q", m.Data, id)
		}
	}
}

// sealedBody is long enough to pass the server's 28 byte minimum.
const sealedBody = "cipher-cipher-cipher-cipher-cipher"
