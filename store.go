package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	AuthorYou    = "you"
	AuthorClaude = "claude"
	AuthorGitHub = "github"

	SideNew = "new"
	SideOld = "old"

	StatusStreaming = "streaming"
	StatusDone      = "done"
	StatusError     = "error"
	StatusStopped   = "stopped"

	relocateWindow = 300
)

type Comment struct {
	ID        string    `json:"id"`
	Author    string    `json:"author"`
	Body      string    `json:"body"`
	HTML      string    `json:"html"`
	Login     string    `json:"login,omitempty"`
	URL       string    `json:"url,omitempty"`
	Review    string    `json:"review,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// Thread is a review conversation pinned to a line range on one side of the diff.
type Thread struct {
	ID        string      `json:"id"`
	Path      string      `json:"path"`
	Side      string      `json:"side"`
	Ref       string      `json:"ref,omitempty"`
	StartLine int         `json:"startLine"`
	EndLine   int         `json:"endLine"`
	Anchor    string      `json:"anchor"`
	Outdated  bool        `json:"outdated"`
	Resolved  bool        `json:"resolved"`
	Comments  []*Comment  `json:"comments"`
	CreatedAt time.Time   `json:"createdAt"`
	GitHub    *GitHubLink `json:"github,omitempty"`
}

// ContextItem is something the user attached to a chat message.
type ContextItem struct {
	Kind     string `json:"kind"`
	Path     string `json:"path,omitempty"`
	Ref      string `json:"ref,omitempty"`
	Start    int    `json:"start,omitempty"`
	End      int    `json:"end,omitempty"`
	ThreadID string `json:"threadId,omitempty"`
	Image    string `json:"image,omitempty"`
}

const (
	PartText = "text"
	PartTool = "tool"
	PartRule = "rule"
)

type Part struct {
	Kind   string `json:"kind"`
	Text   string `json:"text,omitempty"`
	HTML   string `json:"html,omitempty"`
	Tool   string `json:"tool,omitempty"`
	Detail string `json:"detail,omitempty"`
	Path   string `json:"path,omitempty"`
	// A rule part is a proposed edit to a file under ~/.claude.
	File    string `json:"file,omitempty"`
	Find    string `json:"find,omitempty"`
	Replace string `json:"replace,omitempty"`
	State   string `json:"state,omitempty"`
}

type ChatMessage struct {
	ID        string        `json:"id"`
	Role      string        `json:"role"`
	Mode      RunMode       `json:"mode,omitempty"`
	Text      string        `json:"text,omitempty"`
	Contexts  []ContextItem `json:"contexts,omitempty"`
	Parts     []*Part       `json:"parts,omitempty"`
	Status    string        `json:"status,omitempty"`
	Error     string        `json:"error,omitempty"`
	CostUSD   float64       `json:"costUsd,omitempty"`
	CreatedAt time.Time     `json:"createdAt"`
}

// Review is everything lreview keeps for one branch.
type Review struct {
	Branch    string            `json:"branch"`
	Threads   []*Thread         `json:"threads"`
	Viewed    map[string]string `json:"viewed"`
	Chat      []*ChatMessage    `json:"chat"`
	SessionID string            `json:"sessionId,omitempty"`
	Verdict   string            `json:"verdict,omitempty"`
	GitHub    *GitHubState      `json:"github,omitempty"`
	// Version grows on each save, so the browser can drop older snapshots.
	Version int64 `json:"version"`
}

func (rv *Review) thread(id string) *Thread {
	for _, t := range rv.Threads {
		if t.ID == id {
			return t
		}
	}
	return nil
}

func (rv *Review) message(id string) *ChatMessage {
	for _, m := range rv.Chat {
		if m.ID == id {
			return m
		}
	}
	return nil
}

func (rv *Review) comment(id string) (*Thread, int) {
	for _, t := range rv.Threads {
		for i, c := range t.Comments {
			if c.ID == id {
				return t, i
			}
		}
	}
	return nil, -1
}

// renderText renders the Markdown of each text part to HTML.
func (m *ChatMessage) renderText() {
	for _, p := range m.Parts {
		if p.Kind == PartText {
			p.HTML = renderMarkdown(p.Text)
		}
	}
}

func newComment(author, body string) *Comment {
	return &Comment{ID: newID(), Author: author, Body: body, HTML: renderMarkdown(body), CreatedAt: time.Now()}
}

// Store keeps reviews as JSON files under .git, so they never get committed.
type Store struct {
	dir      string
	mu       sync.Mutex
	reviews  map[string]*Review
	onChange func(branch string, snapshot []byte)
}

func OpenStore(dir string) (*Store, error) {
	if err := os.MkdirAll(filepath.Join(dir, "reviews"), 0o700); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(dir, "attachments"), 0o700); err != nil {
		return nil, err
	}
	return &Store{dir: dir, reviews: map[string]*Review{}}, nil
}

func (s *Store) AttachmentDir() string { return filepath.Join(s.dir, "attachments") }

func (s *Store) file(branch string) string {
	return filepath.Join(s.dir, "reviews", url.PathEscape(branch)+".json")
}

// load returns the cached review of a branch, or reads it from disk. An unreadable file is kept as .bak and the branch starts empty.
func (s *Store) load(branch string) *Review {
	if rv, ok := s.reviews[branch]; ok {
		return rv
	}
	rv := &Review{Branch: branch}
	data, err := os.ReadFile(s.file(branch))
	switch {
	case err == nil:
		if err := json.Unmarshal(data, rv); err != nil {
			log.Printf("review file for %s is corrupt, keeping it as .bak: %v", branch, err)
			_ = os.Rename(s.file(branch), s.file(branch)+".bak")
			rv = &Review{Branch: branch}
		}
	case !errors.Is(err, fs.ErrNotExist):
		log.Printf("cannot read review file for %s, keeping it as .bak: %v", branch, err)
		_ = os.Rename(s.file(branch), s.file(branch)+".bak")
	}
	if rv.Viewed == nil {
		rv.Viewed = map[string]string{}
	}
	if rv.Threads == nil {
		rv.Threads = []*Thread{}
	}
	if rv.Chat == nil {
		rv.Chat = []*ChatMessage{}
	}

	for _, m := range rv.Chat {
		if m.Status == StatusStreaming {
			m.Status = StatusStopped
		}
	}
	s.reviews[branch] = rv
	return rv
}

func (s *Store) save(rv *Review) error {
	data, err := json.MarshalIndent(rv, "", " ")
	if err != nil {
		return err
	}
	tmp := s.file(rv.Branch) + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.file(rv.Branch))
}

// errUnchanged tells Update that fn changed nothing, so there is nothing to save or broadcast.
var errUnchanged = errors.New("review unchanged")

// Update changes, saves, and broadcasts a review. fn must not change it when it returns an error.
func (s *Store) Update(branch string, fn func(*Review) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	rv := s.load(branch)
	if err := fn(rv); err != nil {
		if errors.Is(err, errUnchanged) {
			return nil
		}
		return err
	}
	rv.Version++
	if err := s.save(rv); err != nil {
		delete(s.reviews, branch)
		return err
	}
	if s.onChange != nil {
		data, _ := json.Marshal(rv)
		s.onChange(branch, data)
	}
	return nil
}

// Patch changes or reads a review in memory only.
func (s *Store) Patch(branch string, fn func(*Review)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(s.load(branch))
}

func (s *Store) Snapshot(branch string) json.RawMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, _ := json.Marshal(s.load(branch))
	return data
}

// moveThread moves a thread to its anchor line, or flags it outdated. It reports a change.
func moveThread(t *Thread, lines []string) bool {
	end := relocate(lines, t.EndLine, t.Anchor)
	if end == 0 {
		changed := !t.Outdated
		t.Outdated = true
		return changed
	}
	changed := t.Outdated || end != t.EndLine
	t.Outdated = false
	t.StartLine, t.EndLine = t.StartLine+end-t.EndLine, end
	return changed
}

// relocate finds the anchor's line near endLine, or returns 0.
func relocate(lines []string, endLine int, anchor string) int {
	at := func(i int) bool { return i >= 1 && i <= len(lines) && lines[i-1] == anchor }
	if at(endLine) {
		return endLine
	}
	for d := 1; d <= relocateWindow; d++ {
		if at(endLine - d) {
			return endLine - d
		}
		if at(endLine + d) {
			return endLine + d
		}
	}
	return 0
}

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
