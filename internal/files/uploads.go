package files

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	// sealed chunk size bounds: 64 KiB and 16 MiB of plaintext plus the
	// 28 bytes of iv and tag
	minChunk = 64<<10 + 28
	maxChunk = 16<<20 + 28
	// diskMargin is kept free on top of every new upload.
	diskMargin = 1 << 30
	// idleWait is how long a transfer may make no progress.
	idleWait = 60 * time.Second
)

// session is one open upload: a temp file filled chunk by chunk.
type session struct {
	id, rid, meta string
	key           string
	hasKey        bool
	size, chunk   int64
	count         int
	path          string
	last          atomic.Int64 // unix nanos of the last activity

	mu     sync.Mutex // guards the fields below; take it before Store.mu
	f      *os.File
	have   []bool
	nhave  int
	closed bool
}

func (se *session) chunkLen(n int) int64 {
	if n == se.count-1 {
		return se.size - int64(n)*se.chunk
	}
	return se.chunk
}

// discard closes and removes the temp file. It waits for a chunk write in
// progress, so no write can land after it.
func (se *session) discard() {
	se.mu.Lock()
	defer se.mu.Unlock()
	if se.closed {
		return
	}
	se.closed = true
	se.f.Close()
	os.Remove(se.path)
}

func freeSpace(dir string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0, fmt.Errorf("statfs data dir: %w", err)
	}
	return int64(st.Bavail) * int64(st.Bsize), nil
}

// claimLocked takes a session out of the index and gives back its
// reservation and key slot. Call with s.mu held. The caller then closes the
// session.
func (s *Store) claimLocked(uid string, se *session) {
	delete(s.sessions, uid)
	s.release(se.rid, se.size)
	if se.hasKey {
		drop(s.uploads, se.key)
	}
}

func (s *Store) session(r *http.Request) *session {
	uid := r.PathValue("uid")
	s.mu.Lock()
	defer s.mu.Unlock()
	if se := s.sessions[uid]; se != nil && se.rid == r.PathValue("rid") {
		return se
	}
	return nil
}

func (s *Store) createUpload(w http.ResponseWriter, r *http.Request) {
	rid := r.PathValue("rid")
	if s.Live == nil || !s.Live(rid) {
		http.Error(w, "no such room", http.StatusNotFound)
		return
	}
	var req struct {
		Size  int64  `json:"size"`
		Chunk int64  `json:"chunk"`
		Meta  string `json:"meta"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10))
	if err := dec.Decode(&req); err != nil {
		http.Error(w, "bad upload request: send JSON with size, chunk and meta", http.StatusBadRequest)
		return
	}
	if req.Meta == "" || len(req.Meta) > maxMeta || !metaPattern.MatchString(req.Meta) {
		http.Error(w, "bad meta", http.StatusBadRequest)
		return
	}
	if req.Chunk < minChunk || req.Chunk > maxChunk || req.Size < 1 {
		http.Error(w, "bad size or chunk", http.StatusBadRequest)
		return
	}
	if req.Size > s.MaxFile {
		http.Error(w, "file too large", http.StatusRequestEntityTooLarge)
		return
	}
	id, err := newID()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	se := &session{
		id: id, rid: rid, meta: req.Meta, size: req.Size, chunk: req.Chunk,
		count: int((req.Size + req.Chunk - 1) / req.Chunk),
	}
	se.have = make([]bool, se.count)
	se.last.Store(s.now().UnixNano())

	if s.KeyOf != nil {
		se.key, se.hasKey = s.KeyOf(r), true
	}
	s.mu.Lock()
	if se.hasKey && !acquire(s.uploads, se.key, s.MaxUploadsPerKey) {
		s.mu.Unlock()
		http.Error(w, "too many uploads at once", http.StatusTooManyRequests)
		return
	}
	s.mu.Unlock()
	st := s.reserve(rid, se.size)
	if st != 0 {
		if se.hasKey {
			s.mu.Lock()
			drop(s.uploads, se.key)
			s.mu.Unlock()
		}
		http.Error(w, "storage is full", st)
		return
	}
	undo := func() {
		s.mu.Lock()
		s.release(rid, se.size)
		if se.hasKey {
			drop(s.uploads, se.key)
		}
		s.mu.Unlock()
	}
	f, err := os.CreateTemp(s.dir, tmpPrefix)
	if err != nil {
		undo()
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	se.f, se.path = f, f.Name()
	s.mu.Lock()
	s.sessions[id] = se
	s.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]string{"id": id})
}

// idleReader pushes the read deadline out whenever bytes arrive.
type idleReader struct {
	io.Reader
	set func(time.Time) error
}

func (r idleReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if n > 0 {
		_ = r.set(time.Now().Add(idleWait))
	}
	return n, err
}

// idleWriter does the same for the write deadline of a download.
type idleWriter struct {
	http.ResponseWriter
	set func(time.Time) error
}

func newIdleWriter(w http.ResponseWriter) http.ResponseWriter {
	set := http.NewResponseController(w).SetWriteDeadline
	_ = set(time.Now().Add(idleWait))
	return idleWriter{w, set}
}

func (w idleWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	if n > 0 {
		_ = w.set(time.Now().Add(idleWait))
	}
	return n, err
}

func (w idleWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (s *Store) putChunk(w http.ResponseWriter, r *http.Request) {
	se := s.session(r)
	if se == nil {
		http.Error(w, "no such upload", http.StatusNotFound)
		return
	}
	n, err := strconv.Atoi(r.PathValue("n"))
	if err != nil || n < 0 || n >= se.count {
		http.Error(w, "chunk number out of range", http.StatusBadRequest)
		return
	}
	want := se.chunkLen(n)
	switch {
	case r.ContentLength < 0:
		http.Error(w, "Content-Length required", http.StatusLengthRequired)
		return
	case r.ContentLength > want:
		http.Error(w, "chunk too long", http.StatusRequestEntityTooLarge)
		return
	case r.ContentLength < want:
		http.Error(w, "chunk too short", http.StatusBadRequest)
		return
	}
	if s.KeyOf != nil {
		key := s.KeyOf(r)
		if !s.acquireBody(key) {
			http.Error(w, "too many chunks at once", http.StatusTooManyRequests)
			return
		}
		defer s.releaseBody(key)
	}
	se.last.Store(s.now().UnixNano())
	set := http.NewResponseController(w).SetReadDeadline
	_ = set(time.Now().Add(idleWait))
	// the whole chunk is read before the session lock is taken, so a slow
	// sender cannot hold up done or cancel
	buf := make([]byte, want)
	body := idleReader{http.MaxBytesReader(w, r.Body, want), set}
	if _, err := io.ReadFull(body, buf); err != nil {
		http.Error(w, "chunk body incomplete, send it again", http.StatusBadRequest)
		return
	}

	se.mu.Lock()
	defer se.mu.Unlock()
	if se.closed {
		http.Error(w, "no such upload", http.StatusNotFound)
		return
	}
	if _, err := se.f.WriteAt(buf, int64(n)*se.chunk); err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if !se.have[n] {
		se.have[n] = true
		se.nhave++
	}
	se.last.Store(s.now().UnixNano())
	w.WriteHeader(http.StatusNoContent)
}

func (s *Store) haveChunks(w http.ResponseWriter, r *http.Request) {
	se := s.session(r)
	if se == nil {
		http.Error(w, "no such upload", http.StatusNotFound)
		return
	}
	se.mu.Lock()
	have := []int{}
	for i, ok := range se.have {
		if ok {
			have = append(have, i)
		}
	}
	se.mu.Unlock()
	sort.Ints(have)
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string][]int{"have": have})
}

func (s *Store) cancelUpload(w http.ResponseWriter, r *http.Request) {
	se := s.session(r)
	if se == nil {
		http.Error(w, "no such upload", http.StatusNotFound)
		return
	}
	s.mu.Lock()
	if s.sessions[se.id] != se {
		s.mu.Unlock()
		http.Error(w, "no such upload", http.StatusNotFound)
		return
	}
	s.claimLocked(se.id, se)
	s.mu.Unlock()
	se.discard()
	w.WriteHeader(http.StatusNoContent)
}

func (s *Store) finishUpload(w http.ResponseWriter, r *http.Request) {
	se := s.session(r)
	if se == nil {
		http.Error(w, "no such upload", http.StatusNotFound)
		return
	}
	se.mu.Lock()
	defer se.mu.Unlock()
	if se.closed {
		http.Error(w, "no such upload", http.StatusNotFound)
		return
	}
	if se.nhave != se.count {
		http.Error(w, fmt.Sprintf("%d chunks are missing, send them and retry", se.count-se.nhave), http.StatusConflict)
		return
	}
	// the room may have emptied during a slow upload. Live takes the hub lock,
	// so it must be called before s.mu, never under it.
	if !s.Live(se.rid) {
		s.mu.Lock()
		if s.sessions[se.id] == se {
			s.claimLocked(se.id, se)
		}
		s.mu.Unlock()
		se.closed = true
		se.f.Close()
		os.Remove(se.path)
		http.Error(w, "no such room", http.StatusNotFound)
		return
	}
	if err := se.f.Close(); err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	e := Entry{ID: se.id, Meta: se.meta, Size: se.size}
	s.mu.Lock()
	if s.sessions[se.id] != se {
		s.mu.Unlock()
		http.Error(w, "no such upload", http.StatusNotFound)
		return
	}
	if err := os.Rename(se.path, filepath.Join(s.dir, se.id)); err != nil {
		s.mu.Unlock()
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	se.closed = true
	e.Expires = s.now().Add(s.TTL)
	s.rooms[se.rid].files[se.id] = e
	s.claimLocked(se.id, se)
	s.mu.Unlock()

	b, err := json.Marshal(e)
	if err != nil {
		// Entry holds only plain fields
		panic(err)
	}
	s.emit(se.rid, "file", string(b))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(struct {
		ID      string    `json:"id"`
		Expires time.Time `json:"expires"`
	}{e.ID, e.Expires})
}
