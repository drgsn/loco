package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxJSONBody       = 1 << 20
	maxImageBytes     = 10 << 20
	usageLimit        = 500
	symbolSearchLimit = 60
	hoverDefsLimit    = 4
	maxCommentBytes   = 64 << 10
	watchInterval     = 2 * time.Second
	ssePing           = 25 * time.Second
)

var (
	errOnGitHub    = httpError{409, "This thread is on GitHub. Reply to it or resolve it on GitHub."}
	identifier     = regexp.MustCompile(`^[A-Za-z_$][\w$]*$`)
	attachmentName = regexp.MustCompile(`^[0-9a-f]{16}\.(png|jpg|gif|webp)$`)
	imageExts      = map[string]string{"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}
)

type httpError struct {
	status int
	msg    string
}

func (e httpError) Error() string { return e.msg }

// validateBody checks that a comment body is not empty and not too long.
func validateBody(body string) error {
	switch {
	case strings.TrimSpace(body) == "":
		return httpError{400, "comment is empty"}
	case len(body) > maxCommentBytes:
		return httpError{400, "comment is too long"}
	}
	return nil
}

// localThread finds a thread that lreview owns, not one mirrored from GitHub.
func (rv *Review) localThread(id string) (*Thread, error) {
	t := rv.thread(id)
	if t == nil {
		return nil, httpError{404, "thread not found"}
	}
	if t.GitHub != nil {
		return nil, errOnGitHub
	}
	return t, nil
}

// localComment finds a comment and its thread when lreview owns the thread.
func (rv *Review) localComment(id string) (*Thread, int, error) {
	t, i := rv.comment(id)
	if t == nil {
		return nil, -1, httpError{404, "comment not found"}
	}
	if t.GitHub != nil {
		return nil, -1, errOnGitHub
	}
	return t, i, nil
}

type Server struct {
	repo   *Repo
	store  *Store
	hub    *Hub
	index  *SymbolIndex
	claude *ClaudeRunner
	commit *Committer
	github *GitHub
	// githubSync lets one GitHub sync run at a time.
	githubSync sync.Mutex
	hosts      map[string]bool
	poke       chan struct{}
}

type apiFunc func(r *http.Request) (any, error)

func (s *Server) routes(static fs.FS) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(static))
	api := func(pattern string, fn apiFunc) { mux.HandleFunc(pattern, s.api(fn)) }
	api("GET /api/info", s.info)
	api("GET /api/changes", s.changes)
	api("GET /api/commits", s.commits)
	api("GET /api/diff", s.diff)
	api("GET /api/file", s.file)
	api("GET /api/tree", s.tree)
	api("GET /api/symbols", s.symbols)
	api("GET /api/definition", s.definition)
	api("GET /api/hover", s.hover)
	api("GET /api/usages", s.usages)
	api("GET /api/review", s.review)
	api("POST /api/threads", s.createThread)
	api("POST /api/threads/{id}/comments", s.reply)
	api("PATCH /api/threads/{id}", s.setResolved)
	api("PATCH /api/comments/{id}", s.editComment)
	api("DELETE /api/comments/{id}", s.deleteComment)
	api("POST /api/viewed", s.setViewed)
	api("POST /api/chat", s.chat)
	api("POST /api/chat/stop", s.stop)
	api("POST /api/chat/reset", s.resetChat)
	api("POST /api/chat/{msg}/parts/{index}/apply", s.applyRule)
	api("GET /api/commit", s.commitPlan)
	api("POST /api/commit", s.startCommit)
	api("POST /api/commit/draft", s.draftCommitMessage)
	api("POST /api/review/submit", s.submitReview)
	api("POST /api/review/claude", s.claudeReview)
	api("POST /api/attachments", s.upload)
	api("POST /api/github/sync", s.refreshGitHub)
	mux.HandleFunc("GET /api/attachments/{name}", s.attachment)
	mux.HandleFunc("GET /api/events", s.events)
	return s.guard(mux)
}

// guard blocks DNS rebinding (Host check) and cross-site writes (Origin check).
func (s *Server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.hosts[r.Host] {
			http.Error(w, "unknown host", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Header.Get("Origin") != "http://"+r.Host {
			http.Error(w, "cross-origin request refused", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) api(fn apiFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		v, err := fn(r)
		if err != nil {
			status := http.StatusInternalServerError
			var he httpError
			if errors.As(err, &he) {
				status = he.status
			} else if errors.Is(err, fs.ErrNotExist) {
				status = http.StatusNotFound
			}
			log.Printf("%s %s: %v", r.Method, r.URL.Path, err)
			writeJSON(w, status, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, v)
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func readJSON(r *http.Request, v any) error {
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		return httpError{415, "send JSON"}
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, maxJSONBody)).Decode(v); err != nil {
		return httpError{400, "bad JSON: " + err.Error()}
	}
	return nil
}

func (s *Server) compare(r *http.Request) (Comparison, error) {
	q := r.URL.Query()
	pr, _ := strconv.Atoi(q.Get("pr"))
	return s.compareFor(CompareRequest{Scope: q.Get("scope"), Base: q.Get("base"), Commit: q.Get("commit"), PR: pr})
}

func (s *Server) info(*http.Request) (any, error) {
	ready, symbols := s.index.Stats()
	return map[string]any{
		"repo":        filepath.Base(s.repo.Root),
		"root":        s.repo.Root,
		"branch":      s.repo.Branch(),
		"defaultBase": s.repo.DefaultBase,
		"model":       s.claude.model,
		"indexReady":  ready,
		"symbols":     symbols,
		"run":         s.claude.State(),
		"commit":      s.commit.Job(),
		"github":      s.github != nil,
	}, nil
}

func (s *Server) changes(r *http.Request) (any, error) {
	c, err := s.compare(r)
	if err != nil {
		return nil, err
	}
	files, err := s.repo.ChangedFiles(c)
	if err != nil {
		return nil, err
	}
	return map[string]any{"comparison": c, "branch": s.repo.Branch(), "files": files}, nil
}

func (s *Server) commits(r *http.Request) (any, error) {
	commits, err := s.repo.BranchCommits(s.branchBase(r.URL.Query().Get("base")))
	if err != nil {
		return nil, err
	}
	return map[string]any{"commits": commits}, nil
}

func (s *Server) diff(r *http.Request) (any, error) {
	c, err := s.compare(r)
	if err != nil {
		return nil, err
	}
	f, err := s.repo.FindChange(c, r.URL.Query().Get("path"))
	if err != nil {
		return nil, err
	}
	return s.repo.FileDiff(c, f)
}

func (s *Server) file(r *http.Request) (any, error) {
	p, ref := r.URL.Query().Get("path"), r.URL.Query().Get("ref")
	content, err := s.repo.ReadVersion(ref, p)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"path": p, "ref": ref, "lines": []string{}, "outline": []Def{}}
	switch {
	case isBinary(content):
		out["binary"] = true
	case len(content) > maxDisplayBytes:
		out["tooLarge"] = true
	default:
		out["lines"] = highlightFile(p, string(content))
		if defs := extractDefs(p, content); defs != nil {
			out["outline"] = defs
		}
	}
	return out, nil
}

func (s *Server) tree(*http.Request) (any, error) {
	files, err := s.repo.AllFiles()
	if err != nil {
		return nil, err
	}
	return map[string]any{"files": files}, nil
}

func (s *Server) symbols(r *http.Request) (any, error) {
	return map[string]any{"symbols": s.index.Search(r.URL.Query().Get("q"), symbolSearchLimit)}, nil
}

func (s *Server) definition(r *http.Request) (any, error) {
	q := r.URL.Query()
	name, from := q.Get("name"), q.Get("path")
	line, _ := strconv.Atoi(q.Get("line"))
	if !identifier.MatchString(name) {
		return nil, httpError{400, "not an identifier"}
	}
	defs := s.index.Definitions(name, from)
	atDefinition := slices.ContainsFunc(defs, func(d Def) bool { return d.Path == from && d.Line == line })
	ready, _ := s.index.Stats()
	return map[string]any{"defs": defs, "atDefinition": atDefinition, "indexReady": ready}, nil
}

type hoverDef struct {
	Def
	Doc string `json:"doc"`
}

func (s *Server) hover(r *http.Request) (any, error) {
	name := r.URL.Query().Get("name")
	if !identifier.MatchString(name) {
		return nil, httpError{400, "not an identifier"}
	}
	defs := s.index.Definitions(name, r.URL.Query().Get("path"))
	out := []hoverDef{}
	for _, d := range defs[:min(len(defs), hoverDefsLimit)] {
		h := hoverDef{Def: d}
		if content, err := s.repo.ReadVersion(SideWorktree, d.Path); err == nil {
			h.Doc = docComment(splitLines(string(content)), d.Line)
		}
		out = append(out, h)
	}
	return map[string]any{"defs": out, "total": len(defs)}, nil
}

func (s *Server) usages(r *http.Request) (any, error) {
	name := r.URL.Query().Get("name")
	if !identifier.MatchString(name) {
		return nil, httpError{400, "not an identifier"}
	}
	usages, truncated, err := s.repo.Usages(name, usageLimit)
	if err != nil {
		return nil, err
	}
	return map[string]any{"name": name, "usages": usages, "truncated": truncated}, nil
}

func (s *Server) review(*http.Request) (any, error) {
	return s.store.Snapshot(s.repo.Branch()), nil
}

type threadInput struct {
	Path  string `json:"path"`
	Side  string `json:"side"`
	Ref   string `json:"ref"`
	Start int    `json:"start"`
	End   int    `json:"end"`
	Body  string `json:"body"`
}

func (in threadInput) validate() error {
	switch {
	case in.Side != SideNew && in.Side != SideOld:
		return httpError{400, "side must be new or old"}
	case in.Start < 1 || in.End < in.Start:
		return httpError{400, "bad line range"}
	}
	return validateBody(in.Body)
}

func (s *Server) createThread(r *http.Request) (any, error) {
	var in threadInput
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	if err := in.validate(); err != nil {
		return nil, err
	}

	anchor, err := s.readRange(in.Ref, in.Path, in.End, in.End)
	if err != nil {
		return nil, httpError{400, err.Error()}
	}
	t := &Thread{
		ID: newID(), Path: filepath.ToSlash(filepath.Clean(in.Path)), Side: in.Side, StartLine: in.Start, EndLine: in.End,
		Ref: in.Ref, Anchor: anchor, Comments: []*Comment{newComment(AuthorYou, in.Body)}, CreatedAt: time.Now(),
	}
	err = s.store.Update(s.repo.Branch(), func(rv *Review) error {
		rv.Threads = append(rv.Threads, t)
		return nil
	})
	return t, err
}

func (s *Server) reply(r *http.Request) (any, error) {
	var in struct {
		Body string `json:"body"`
	}
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	if err := validateBody(in.Body); err != nil {
		return nil, err
	}
	c := newComment(AuthorYou, in.Body)
	return c, s.store.Update(s.repo.Branch(), func(rv *Review) error {
		t, err := rv.localThread(r.PathValue("id"))
		if err != nil {
			return err
		}
		t.Comments = append(t.Comments, c)
		t.Resolved = false
		return nil
	})
}

func (s *Server) setResolved(r *http.Request) (any, error) {
	var in struct {
		Resolved bool `json:"resolved"`
	}
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	return nil, s.store.Update(s.repo.Branch(), func(rv *Review) error {
		t, err := rv.localThread(r.PathValue("id"))
		if err != nil {
			return err
		}
		t.Resolved = in.Resolved
		return nil
	})
}

func (s *Server) editComment(r *http.Request) (any, error) {
	var in struct {
		Body string `json:"body"`
	}
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	if err := validateBody(in.Body); err != nil {
		return nil, err
	}
	return nil, s.store.Update(s.repo.Branch(), func(rv *Review) error {
		t, i, err := rv.localComment(r.PathValue("id"))
		if err != nil {
			return err
		}
		t.Comments[i].Body, t.Comments[i].HTML = in.Body, renderMarkdown(in.Body)
		return nil
	})
}

// deleteComment removes a comment, and its thread when it was the last one.
func (s *Server) deleteComment(r *http.Request) (any, error) {
	return nil, s.store.Update(s.repo.Branch(), func(rv *Review) error {
		t, i, err := rv.localComment(r.PathValue("id"))
		if err != nil {
			return err
		}
		t.Comments = slices.Delete(t.Comments, i, i+1)
		if len(t.Comments) == 0 {
			rv.Threads = slices.DeleteFunc(rv.Threads, func(o *Thread) bool { return o == t })
		}
		return nil
	})
}

func (s *Server) setViewed(r *http.Request) (any, error) {
	var in struct {
		Path   string `json:"path"`
		Hash   string `json:"hash"`
		Viewed bool   `json:"viewed"`
	}
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	return nil, s.store.Update(s.repo.Branch(), func(rv *Review) error {
		if in.Viewed {
			rv.Viewed[in.Path] = in.Hash
		} else {
			delete(rv.Viewed, in.Path)
		}
		return nil
	})
}

type chatInput struct {
	CompareRequest
	Text     string        `json:"text"`
	Contexts []ContextItem `json:"contexts"`
	Mode     RunMode       `json:"mode"`
}

// runContext returns the branch, comparison, and system prompt of a Claude run.
func (s *Server) runContext(req CompareRequest) (string, Comparison, string, error) {
	if s.commit.Job().Running {
		return "", Comparison{}, "", httpError{409, "A commit is running. Wait for it to finish."}
	}
	branch := s.repo.Branch()
	c, err := s.compareFor(req)
	if err != nil {
		return "", c, "", err
	}
	files, err := s.repo.ChangedFiles(c)
	if err != nil {
		return "", c, "", err
	}
	return branch, c, systemPrompt(s.repo, branch, c, files), nil
}

func (s *Server) chat(r *http.Request) (any, error) {
	var in chatInput
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.Text) == "" && len(in.Contexts) == 0 {
		return nil, httpError{400, "message is empty"}
	}
	if in.Mode == "" {
		in.Mode = ModeChat
	}
	if in.Mode != ModeChat {
		return nil, httpError{400, "mode must be ask"}
	}
	for _, item := range in.Contexts {
		if item.Kind == "image" && !attachmentName.MatchString(item.Image) {
			return nil, httpError{400, "unknown attachment"}
		}
	}
	branch, c, system, err := s.runContext(in.CompareRequest)
	if err != nil {
		return nil, err
	}
	var prompt string
	s.store.Patch(branch, func(rv *Review) { prompt = s.chatPrompt(rv, c, in.Text, in.Contexts) })
	user := &ChatMessage{ID: newID(), Role: "user", Mode: in.Mode, Text: in.Text, Contexts: in.Contexts, CreatedAt: time.Now()}
	return nil, s.claude.Start(RunRequest{Branch: branch, Mode: in.Mode, UserMessage: user, Prompt: prompt, SystemPrompt: system, ThreadRef: c.ThreadRef()})
}

func (s *Server) stop(*http.Request) (any, error) {
	s.claude.Stop()
	return nil, nil
}

func (s *Server) resetChat(*http.Request) (any, error) {
	if s.claude.State().Running {
		return nil, httpError{409, "stop Claude before starting a new chat"}
	}
	return nil, s.store.Update(s.repo.Branch(), func(rv *Review) error {
		rv.Chat, rv.SessionID = []*ChatMessage{}, ""
		return nil
	})
}

func (s *Server) submitReview(r *http.Request) (any, error) {
	var in struct {
		CompareRequest
		Event string `json:"event"`
		Body  string `json:"body"`
	}
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	switch in.Event {
	case "approve":
		return nil, s.store.Update(s.repo.Branch(), func(rv *Review) error {
			rv.Verdict = "approved"
			return nil
		})
	case "comment":
		if strings.TrimSpace(in.Body) == "" {
			return nil, httpError{400, "write a summary to send"}
		}
		branch, c, system, err := s.runContext(in.CompareRequest)
		if err != nil {
			return nil, err
		}
		user := &ChatMessage{ID: newID(), Role: "user", Mode: ModeChat, Text: in.Body, CreatedAt: time.Now()}
		return nil, s.claude.Start(RunRequest{Branch: branch, Mode: ModeChat, UserMessage: user, Prompt: in.Body, SystemPrompt: system, ThreadRef: c.ThreadRef()})
	case "request_changes":
		branch, c, system, err := s.runContext(in.CompareRequest)
		if err != nil {
			return nil, err
		}
		var open []*Thread
		var prompt string
		s.store.Patch(branch, func(rv *Review) {
			open = threadsAwaitingClaude(rv)
			prompt = s.fixPrompt(open, in.Body)
		})
		if len(open) == 0 && strings.TrimSpace(in.Body) == "" {
			return nil, httpError{400, "there are no open threads to address; add comments or a summary"}
		}
		contexts := make([]ContextItem, 0, len(open))
		for _, t := range open {
			contexts = append(contexts, ContextItem{Kind: "thread", ThreadID: t.ID, Path: t.Path, Start: t.StartLine, End: t.EndLine})
		}
		text := fmt.Sprintf("Requested changes on %d thread(s).", len(open))
		if strings.TrimSpace(in.Body) != "" {
			text += "\n\n" + in.Body
		}
		user := &ChatMessage{ID: newID(), Role: "user", Mode: ModeFix, Text: text, Contexts: contexts, CreatedAt: time.Now()}
		if err := s.claude.Start(RunRequest{Branch: branch, Mode: ModeFix, UserMessage: user, Prompt: prompt, SystemPrompt: system, ThreadRef: c.ThreadRef()}); err != nil {
			return nil, err
		}
		return nil, s.store.Update(branch, func(rv *Review) error {
			rv.Verdict = "changes_requested"
			return nil
		})
	default:
		return nil, httpError{400, "unknown review event"}
	}
}

// applyRule writes a rule edit that Claude proposed in a chat message.
func (s *Server) applyRule(r *http.Request) (any, error) {
	index, err := strconv.Atoi(r.PathValue("index"))
	if err != nil {
		return nil, httpError{400, "bad part index"}
	}
	return nil, s.store.Update(s.repo.Branch(), func(rv *Review) error {
		msg := rv.message(r.PathValue("msg"))
		if msg == nil || index < 0 || index >= len(msg.Parts) || msg.Parts[index].Kind != PartRule {
			return httpError{404, "no such rule edit"}
		}
		part := msg.Parts[index]
		if part.State == RuleApplied {
			return errUnchanged
		}
		if err := s.claude.rules.Apply(part); err != nil {
			return httpError{409, err.Error()}
		}
		part.State = RuleApplied
		return nil
	})
}

func (s *Server) commitPlan(r *http.Request) (any, error) {
	return s.planCommit(r.URL.Query().Get("scope"))
}

func (s *Server) planCommit(scope string) (CommitPlan, error) {
	branch := s.repo.Branch()
	files, err := s.repo.FilesToCommit(scope == ScopeStaged)
	if err != nil {
		return CommitPlan{}, err
	}
	return CommitPlan{Branch: branch, Files: files, Upstream: s.repo.Upstream(), Blocker: s.commitBlocker(branch), Job: s.commit.Job()}, nil
}

// commitBlocker says why Commit & push must wait, or returns "".
func (s *Server) commitBlocker(branch string) string {
	open := 0
	s.store.Patch(branch, func(rv *Review) {
		for _, t := range rv.Threads {
			if !t.Resolved && t.GitHub == nil {
				open++
			}
		}
	})
	switch {
	case open == 1:
		return "Resolve the open comment first."
	case open > 1:
		return fmt.Sprintf("Resolve the %d open comments first.", open)
	case branch == "HEAD":
		return "HEAD is detached. Check out a branch first."
	case branch == s.repo.BaseBranch():
		return fmt.Sprintf("You are on %s. Create a branch first.", branch)
	case s.claude.State().Running:
		return "Claude is still working. Wait for it to finish."
	}
	return ""
}

func (s *Server) startCommit(r *http.Request) (any, error) {
	var in struct {
		Scope   string `json:"scope"`
		Message string `json:"message"`
	}
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	plan, err := s.planCommit(in.Scope)
	if err != nil {
		return nil, err
	}
	if plan.Blocker != "" {
		return nil, httpError{409, plan.Blocker}
	}
	message := strings.TrimSpace(in.Message)
	if len(plan.Files) > 0 && message == "" {
		return nil, httpError{400, "write a commit message"}
	}
	return nil, s.commit.Start(plan.Files, in.Scope == ScopeStaged, message)
}

func (s *Server) draftCommitMessage(r *http.Request) (any, error) {
	var in struct {
		Scope string `json:"scope"`
	}
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	diff, err := s.repo.CommitDiff(in.Scope == ScopeStaged)
	if err != nil {
		return nil, err
	}
	message := ""
	if strings.TrimSpace(diff) != "" {
		if message, err = s.claude.Draft(r.Context(), draftPrompt+diff); err != nil {
			return nil, err
		}
	}
	return map[string]string{"message": message}, nil
}

// threadsAwaitingClaude are open threads where the reviewer spoke last.
func threadsAwaitingClaude(rv *Review) []*Thread {
	var open []*Thread
	for _, t := range rv.Threads {
		if !t.Resolved && len(t.Comments) > 0 && t.Comments[len(t.Comments)-1].Author == AuthorYou {
			open = append(open, t)
		}
	}
	return open
}

func (s *Server) claudeReview(r *http.Request) (any, error) {
	var in struct {
		CompareRequest
		Focus string `json:"focus"`
	}
	if err := readJSON(r, &in); err != nil {
		return nil, err
	}
	branch, c, system, err := s.runContext(in.CompareRequest)
	if err != nil {
		return nil, err
	}
	text := "Review these changes and leave inline comments."
	if strings.TrimSpace(in.Focus) != "" {
		text += "\n\nFocus: " + in.Focus
	}
	user := &ChatMessage{ID: newID(), Role: "user", Mode: ModeReview, Text: text, CreatedAt: time.Now()}
	return nil, s.claude.Start(RunRequest{Branch: branch, Mode: ModeReview, UserMessage: user, Prompt: reviewPrompt(c, in.Focus), SystemPrompt: system, ThreadRef: c.ThreadRef()})
}

func (s *Server) attachmentPath(name string) string {
	return filepath.Join(s.store.AttachmentDir(), name)
}

func (s *Server) upload(r *http.Request) (any, error) {
	ext, ok := imageExts[r.Header.Get("Content-Type")]
	if !ok {
		return nil, httpError{415, "only PNG, JPEG, GIF, and WebP images"}
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, maxImageBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxImageBytes {
		return nil, httpError{413, "image is larger than 10 MB"}
	}
	name := newID() + "." + ext
	if err := os.WriteFile(s.attachmentPath(name), data, 0o600); err != nil {
		return nil, err
	}
	return map[string]string{"image": name}, nil
}

func (s *Server) attachment(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !attachmentName.MatchString(name) {
		http.NotFound(w, r)
		return
	}
	http.ServeFile(w, r, s.attachmentPath(name))
}

func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	ch, unsubscribe := s.hub.Subscribe()
	defer unsubscribe()
	fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()
	ping := time.NewTicker(ssePing)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case msg := <-ch:
			_, _ = w.Write(msg)
			flusher.Flush()
		case <-ping.C:
			fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

// watch polls the work tree every 2s while a browser is open.
func (s *Server) watch() {
	last, lastHead, lastPaths, err := s.repo.WorktreeSignature()
	if err != nil {
		log.Printf("watch: %v", err)
	}
	ticker := time.NewTicker(watchInterval)
	defer ticker.Stop()
	branch := s.repo.Branch()
	for {
		select {
		case <-ticker.C:
		case <-s.poke:
		}
		if s.hub.Count() == 0 {
			continue
		}
		sig, head, paths, err := s.repo.WorktreeSignature()
		if err != nil {
			log.Printf("watch: %v", err)
			continue
		}
		if sig == last {
			continue
		}
		last = sig
		if now := s.repo.Branch(); now != branch {
			branch = now
			go s.syncGitHub()
		}
		reindex := append(slices.Clone(paths), lastPaths...)
		if head != lastHead && head != "" && lastHead != "" {
			reindex = append(reindex, s.filesBetween(lastHead, head)...)
		}
		s.index.Reindex(s.repo, slices.Compact(slices.Sorted(slices.Values(reindex))))
		lastPaths, lastHead = paths, head
		s.relocateThreads(branch)
		s.hub.Publish("worktree", map[string]any{"branch": branch, "paths": paths})
	}
}

// filesBetween lists the files that differ between two commits, such as before and after a checkout.
func (s *Server) filesBetween(from, to string) []string {
	out, err := s.repo.git("diff", "--name-only", "-z", from, to)
	if err != nil {
		log.Printf("watch: %v", err)
		return nil
	}
	return splitZ(out)
}

// Poke asks the watcher to look now, for example right after Claude edits files.
func (s *Server) Poke() {
	select {
	case s.poke <- struct{}{}:
	default:
	}
}

// relocateThreads moves work-tree threads with their code, or flags them outdated.
func (s *Server) relocateThreads(branch string) {
	err := s.store.Update(branch, func(rv *Review) error {
		changed := false
		cache := map[string][]string{}
		for _, t := range rv.Threads {
			if t.Side != SideNew || t.Ref != "" {
				continue
			}
			changed = moveThread(t, s.worktreeLines(cache, t.Path)) || changed
		}
		if !changed {
			return errUnchanged
		}
		return nil
	})
	if err != nil {
		log.Printf("relocate threads on %s: %v", branch, err)
	}
}

// worktreeLines returns the work-tree lines of path, read once per cache.
func (s *Server) worktreeLines(cache map[string][]string, path string) []string {
	lines, ok := cache[path]
	if !ok {
		if content, err := s.repo.ReadVersion(SideWorktree, path); err == nil {
			lines = splitLines(string(content))
		}
		cache[path] = lines
	}
	return lines
}

// Hub fans server-sent events out to every open browser tab.
type Hub struct {
	mu      sync.Mutex
	clients map[chan []byte]struct{}
}

func NewHub() *Hub { return &Hub{clients: map[chan []byte]struct{}{}} }

func (h *Hub) Subscribe() (chan []byte, func()) {
	ch := make(chan []byte, 256)
	h.mu.Lock()
	h.clients[ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		delete(h.clients, ch)
		h.mu.Unlock()
	}
}

func (h *Hub) Count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.clients)
}

func (h *Hub) Publish(event string, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		log.Printf("publish %s: %v", event, err)
		return
	}
	h.PublishRaw(event, data)
}

func (h *Hub) PublishRaw(event string, data []byte) {
	msg := []byte(fmt.Sprintf("event: %s\ndata: %s\n\n", event, data))
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.clients {
		select {
		case ch <- msg:
		default:
		}
	}
}
