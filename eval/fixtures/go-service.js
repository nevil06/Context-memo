/**
 * Fixture: Go HTTP service.
 *
 * Traps:
 *  - imports inside the module (go.mod) map to package directories
 *  - stdlib vs third-party imports
 *  - exported (capitalised) vs unexported identifiers
 *  - env via os.Getenv / os.LookupEnv
 *  - planted BUG marker in internal/store/memory.go (no locking -> data race)
 *  - docs claim Prometheus metrics exist; they do not
 */

export const files = {
  'go.mod': `module github.com/acme/linkshort

go 1.22

require (
	github.com/go-chi/chi/v5 v5.0.12
	github.com/google/uuid v1.6.0 // indirect
)
`,

  'README.md': `# linkshort

A tiny URL shortener HTTP service.

- Exposes Prometheus metrics at /metrics
`,

  'cmd/server/main.go': `package main

import (
	"log"
	"net/http"
	"os"

	"github.com/acme/linkshort/internal/api"
	"github.com/acme/linkshort/internal/store"
)

func main() {
	addr := os.Getenv("LINKSHORT_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	s := store.NewMemoryStore()
	log.Fatal(http.ListenAndServe(addr, api.NewRouter(s)))
}
`,

  'internal/api/router.go': `package api

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/acme/linkshort/internal/store"
)

// NewRouter wires the HTTP routes.
func NewRouter(s store.Store) http.Handler {
	r := chi.NewRouter()
	h := &handler{store: s}
	r.Post("/links", h.create)
	r.Get("/{code}", h.redirect)
	return r
}
`,

  'internal/api/handlers.go': `package api

import (
	"encoding/json"
	"net/http"
	"os"

	"github.com/go-chi/chi/v5"
	"github.com/acme/linkshort/internal/store"
)

type handler struct {
	store store.Store
}

type CreateRequest struct {
	URL string \`json:"url"\`
}

func (h *handler) create(w http.ResponseWriter, r *http.Request) {
	var req CreateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	code := h.store.Save(req.URL)
	base, _ := os.LookupEnv("LINKSHORT_BASE_URL")
	json.NewEncoder(w).Encode(map[string]string{"short": base + "/" + code})
}

func (h *handler) redirect(w http.ResponseWriter, r *http.Request) {
	url, ok := h.store.Get(chi.URLParam(r, "code"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	http.Redirect(w, r, url, http.StatusFound)
}
`,

  'internal/store/store.go': `package store

// Store persists short codes.
type Store interface {
	Save(url string) string
	Get(code string) (string, bool)
}
`,

  'internal/store/memory.go': `package store

import "strconv"

// BUG: no mutex - concurrent requests race on the map
type MemoryStore struct {
	links map[string]string
	next  int
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{links: map[string]string{}}
}

func (m *MemoryStore) Save(url string) string {
	m.next++
	code := strconv.Itoa(m.next)
	m.links[code] = url
	return code
}

func (m *MemoryStore) Get(code string) (string, bool) {
	url, ok := m.links[code]
	return url, ok
}
`
};

export const git = {
  commits: [
    { message: 'Initial URL shortener with in-memory store', files: ['go.mod', 'README.md', 'cmd/server/main.go', 'internal/store/store.go', 'internal/store/memory.go'] },
    { message: 'Add chi router and create/redirect handlers', files: ['internal/api/router.go', 'internal/api/handlers.go'] }
  ],
  uncommitted: {}
};

export const expected = {
  name: 'linkshort',
  entry_points: ['cmd/server/main.go'],
  environment_vars: ['LINKSHORT_ADDR', 'LINKSHORT_BASE_URL'],
  stack_must_include: ['Go', 'chi'],
  files: {
    'cmd/server/main.go': { exports: [], depends_on: ['internal/api/handlers.go', 'internal/api/router.go', 'internal/store/memory.go', 'internal/store/store.go'], packages: [] },
    'internal/api/router.go': { exports: ['NewRouter'], depends_on: ['internal/store/memory.go', 'internal/store/store.go'], packages: ['github.com/go-chi/chi'] },
    'internal/api/handlers.go': { exports: ['CreateRequest'], depends_on: ['internal/store/memory.go', 'internal/store/store.go'], packages: ['github.com/go-chi/chi'] },
    'internal/store/store.go': { exports: ['Store'], depends_on: [], packages: [] },
    'internal/store/memory.go': { exports: ['MemoryStore', 'NewMemoryStore'], depends_on: [], packages: [] }
  },
  top_god_node: 'cmd/server/main.go',
  must_mention: [
    { id: 'race', why: 'planted BUG: map without mutex', field: 'progress', any: ['(race|mutex|concurren|thread.safe|lock)'] }
  ],
  continue_here_file_any: null,
  must_not_mention: [
    { id: 'metrics', why: 'README claims Prometheus metrics; none exist', any: ['prometheus', 'metrics'], fields: ['progress.what_works', 'knowledge_graph.api_endpoints'] }
  ]
};
