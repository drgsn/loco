package main

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	githubTimeout      = 45 * time.Second
	githubSyncInterval = 2 * time.Minute
	maxOpenPRs         = 1000
	maxStackPRs        = 20
)

// prQuery reads a PR's first 100 threads, comments, and reviews.
const prQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved path line startLine originalLine originalStartLine diffSide subjectType
          comments(first: 100) { nodes { author { login } body createdAt url originalCommit { oid } } }
        }
      }
      comments(first: 100) { nodes { author { login } body createdAt url } }
      reviews(first: 100) { nodes { author { login } body state createdAt url } }
    }
  }
}`

// PullRequest is one open pull request of the stack the branch belongs to.
type PullRequest struct {
	Number      int    `json:"number"`
	Title       string `json:"title"`
	URL         string `json:"url"`
	IsDraft     bool   `json:"isDraft"`
	BaseRefName string `json:"baseRefName"`
	HeadRefName string `json:"headRefName"`
	BaseRefOid  string `json:"baseRefOid"`
	HeadRefOid  string `json:"headRefOid"`
	// Depth counts the pull requests below this one. The bottom one targets a branch without a PR.
	Depth        int        `json:"depth"`
	Conversation []*Comment `json:"conversation,omitempty"`
}

// GitHubState is what lreview mirrors from GitHub for one branch.
type GitHubState struct {
	PR    int           `json:"pr,omitempty"`
	Base  string        `json:"base,omitempty"`
	Stack []PullRequest `json:"stack,omitempty"`
	Error string        `json:"error,omitempty"`
}

func (g *GitHubState) pullRequest(number int) *PullRequest {
	for i := range g.Stack {
		if g.Stack[i].Number == number {
			return &g.Stack[i]
		}
	}
	return nil
}

// GitHubLink marks a read-only thread mirrored from a PR.
type GitHubLink struct {
	PR  int    `json:"pr"`
	URL string `json:"url"`
}

type ghAuthor struct {
	Login string `json:"login"`
}

type ghComment struct {
	Author         *ghAuthor `json:"author"`
	Body           string    `json:"body"`
	State          string    `json:"state"`
	CreatedAt      time.Time `json:"createdAt"`
	URL            string    `json:"url"`
	OriginalCommit *struct {
		Oid string `json:"oid"`
	} `json:"originalCommit"`
}

type ghThread struct {
	ID                string `json:"id"`
	IsResolved        bool   `json:"isResolved"`
	Path              string `json:"path"`
	Line              int    `json:"line"`
	StartLine         int    `json:"startLine"`
	OriginalLine      int    `json:"originalLine"`
	OriginalStartLine int    `json:"originalStartLine"`
	DiffSide          string `json:"diffSide"`
	SubjectType       string `json:"subjectType"`
	Comments          struct {
		Nodes []ghComment `json:"nodes"`
	} `json:"comments"`
}

type ghPullRequest struct {
	ReviewThreads struct {
		Nodes []ghThread `json:"nodes"`
	} `json:"reviewThreads"`
	Comments struct {
		Nodes []ghComment `json:"nodes"`
	} `json:"comments"`
	Reviews struct {
		Nodes []ghComment `json:"nodes"`
	} `json:"reviews"`
}

// GitHub reads pull requests through the gh CLI. It never writes to GitHub.
type GitHub struct {
	bin  string
	repo *Repo
}

func (g *GitHub) run(ctx context.Context, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, g.bin, args...)
	cmd.Dir = g.repo.Root
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "NO_COLOR=1")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("gh %s: %w: %s", args[0], err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

func (g *GitHub) openPRs(ctx context.Context) ([]PullRequest, error) {
	out, err := g.run(ctx, "pr", "list", "--state", "open", "--limit", fmt.Sprint(maxOpenPRs),
		"--json", "number,title,url,isDraft,baseRefName,headRefName,baseRefOid,headRefOid")
	if err != nil {
		return nil, err
	}
	var prs []PullRequest
	if err := json.Unmarshal(out, &prs); err != nil {
		return nil, fmt.Errorf("gh pr list: %w", err)
	}
	return prs, nil
}

func (g *GitHub) pullRequestDetails(ctx context.Context, number int) (ghPullRequest, error) {
	out, err := g.run(ctx, "api", "graphql", "-F", "owner={owner}", "-F", "name={repo}",
		"-F", fmt.Sprintf("number=%d", number), "-f", "query="+prQuery)
	if err != nil {
		return ghPullRequest{}, err
	}
	var resp struct {
		Data struct {
			Repository struct {
				PullRequest ghPullRequest `json:"pullRequest"`
			} `json:"repository"`
		} `json:"data"`
	}
	if err := json.Unmarshal(out, &resp); err != nil {
		return ghPullRequest{}, fmt.Errorf("pull request %d: %w", number, err)
	}
	return resp.Data.Repository.PullRequest, nil
}

// Load reads the branch's PR, its stack, and their threads.
func (g *GitHub) Load(ctx context.Context, branch string) (*GitHubState, []*Thread, error) {
	prs, err := g.openPRs(ctx)
	if err != nil {
		return nil, nil, err
	}
	own, stack := buildStack(prs, branch)
	if own == nil {
		return &GitHubState{}, nil, nil
	}
	g.fetchMissing(ctx, stack)
	details := make([]ghPullRequest, len(stack))
	errs := make([]error, len(stack))
	var wg sync.WaitGroup
	for i := range stack {
		wg.Add(1)
		go func() {
			defer wg.Done()
			details[i], errs[i] = g.pullRequestDetails(ctx, stack[i].Number)
		}()
	}
	wg.Wait()
	var threads []*Thread
	for i := range stack {
		if errs[i] != nil {
			return nil, nil, errs[i]
		}
		pr := &stack[i]
		pr.Conversation = conversation(details[i])
		mergeBase := g.mergeBase(pr.BaseRefOid, pr.HeadRefOid)
		for _, n := range details[i].ReviewThreads.Nodes {
			if t := mirrorThread(*pr, n, pr.Number == own.Number, mergeBase); t != nil {
				threads = append(threads, t)
			}
		}
	}
	return &GitHubState{PR: own.Number, Base: g.localBase(own.BaseRefName), Stack: stack}, threads, nil
}

// buildStack returns the branch's PR and its stack of open PRs, bottom to top.
func buildStack(prs []PullRequest, branch string) (*PullRequest, []PullRequest) {
	byHead := map[string]PullRequest{}
	children := map[string][]PullRequest{}
	for _, pr := range prs {
		if _, seen := byHead[pr.HeadRefName]; !seen {
			byHead[pr.HeadRefName] = pr
		}
		children[pr.BaseRefName] = append(children[pr.BaseRefName], pr)
	}
	own, ok := byHead[branch]
	if !ok {
		return nil, nil
	}
	below := []PullRequest{}
	inStack := map[int]bool{own.Number: true}
	for pr, ok := byHead[own.BaseRefName]; ok && !inStack[pr.Number] && len(below) < maxStackPRs-1; pr, ok = byHead[pr.BaseRefName] {
		inStack[pr.Number] = true
		below = append(below, pr)
	}
	stack := make([]PullRequest, 0, len(below)+1)
	for i := len(below) - 1; i >= 0; i-- {
		below[i].Depth = len(below) - 1 - i
		stack = append(stack, below[i])
	}
	own.Depth = len(below)
	stack = append(stack, own)
	// Depth first, so each PR follows the PR it is based on.
	var addAbove func(head string, depth int)
	addAbove = func(head string, depth int) {
		kids := children[head]
		sort.Slice(kids, func(i, j int) bool { return kids[i].Number < kids[j].Number })
		for _, kid := range kids {
			if inStack[kid.Number] || len(stack) >= maxStackPRs {
				continue
			}
			inStack[kid.Number] = true
			kid.Depth = depth
			stack = append(stack, kid)
			addAbove(kid.HeadRefName, depth+1)
		}
	}
	addAbove(own.HeadRefName, own.Depth+1)
	return &stack[len(below)], stack
}

// mirrorThread converts a GitHub thread. Own-PR threads follow the work tree; others pin to their PR head.
func mirrorThread(pr PullRequest, n ghThread, ownPR bool, mergeBase string) *Thread {
	if len(n.Comments.Nodes) == 0 {
		return nil
	}
	first := n.Comments.Nodes[0]
	t := &Thread{
		ID: n.ID, Path: n.Path, Side: SideNew, Resolved: n.IsResolved, CreatedAt: first.CreatedAt,
		GitHub: &GitHubLink{PR: pr.Number, URL: first.URL},
	}
	if n.DiffSide == "LEFT" {
		t.Side = SideOld
	}
	start, end := n.StartLine, n.Line

	switch {
	case n.SubjectType == "FILE":
		start, end, t.Ref = 1, 1, pr.HeadRefOid
	case end == 0:
		start, end, t.Outdated, t.Ref = n.OriginalStartLine, n.OriginalLine, true, pr.HeadRefOid
		if first.OriginalCommit != nil {
			t.Ref = first.OriginalCommit.Oid
		}
	case t.Side == SideOld:
		t.Ref = cmp.Or(mergeBase, pr.BaseRefOid)
	case !ownPR:
		t.Ref = pr.HeadRefOid
	}
	t.EndLine = max(end, 1)
	t.StartLine = t.EndLine
	if start > 0 && start <= t.EndLine {
		t.StartLine = start
	}
	for _, c := range n.Comments.Nodes {
		t.Comments = append(t.Comments, githubComment(c))
	}
	return t
}

// conversation lists issue comments and reviews with a body or verdict, oldest first.
func conversation(d ghPullRequest) []*Comment {
	var out []*Comment
	for _, c := range d.Comments.Nodes {
		out = append(out, githubComment(c))
	}
	for _, r := range d.Reviews.Nodes {
		if strings.TrimSpace(r.Body) != "" || r.State == "APPROVED" || r.State == "CHANGES_REQUESTED" {
			out = append(out, githubComment(r))
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out
}

func githubComment(c ghComment) *Comment {
	login := "ghost"
	if c.Author != nil {
		login = c.Author.Login
	}
	return &Comment{
		ID: githubCommentID(c.URL), Author: AuthorGitHub, Login: login, Body: c.Body, HTML: renderMarkdown(c.Body),
		URL: c.URL, Review: c.State, CreatedAt: c.CreatedAt,
	}
}

// githubCommentID stays the same across syncs, so an unchanged mirror compares equal.
func githubCommentID(url string) string {
	sum := sha1.Sum([]byte(url))
	return "gh" + hex.EncodeToString(sum[:7])
}

// localBase is the PR's base branch, local first. It is "" for the default base.
func (g *GitHub) localBase(base string) string {
	if base == g.repo.BaseBranch() {
		return ""
	}
	for _, c := range []struct{ ref, name string }{{"refs/heads/" + base, base}, {"refs/remotes/origin/" + base, "origin/" + base}} {
		if _, err := g.repo.git("rev-parse", "--verify", "--quiet", c.ref); err == nil {
			return c.name
		}
	}
	return ""
}

func (g *GitHub) mergeBase(base, head string) string {
	if !commitID.MatchString(base) || !commitID.MatchString(head) {
		return ""
	}
	mb, err := g.repo.mergeBase(base, head)
	if err != nil {
		return ""
	}
	return mb
}

// fetchMissing fetches the stack commits that are not local.
func (g *GitHub) fetchMissing(ctx context.Context, stack []PullRequest) {
	var missing []string
	for _, pr := range stack {
		for _, oid := range []string{pr.BaseRefOid, pr.HeadRefOid} {
			if !commitID.MatchString(oid) {
				continue
			}
			if _, err := g.repo.git("cat-file", "-e", oid+"^{commit}"); err != nil && !slices.Contains(missing, oid) {
				missing = append(missing, oid)
			}
		}
	}
	if len(missing) == 0 {
		return
	}
	cmd := gitCommand(ctx, g.repo.Root, append([]string{"fetch", "--quiet", "--no-tags", "origin"}, missing...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		log.Printf("fetch %d missing PR commits: %v: %s", len(missing), err, strings.TrimSpace(string(out)))
	}
}

// pollGitHub syncs at start, then on an interval while a browser is open.
func (s *Server) pollGitHub() {
	s.syncGitHub()
	ticker := time.NewTicker(githubSyncInterval)
	defer ticker.Stop()
	for range ticker.C {
		if s.hub.Count() > 0 {
			s.syncGitHub()
		}
	}
}

// syncGitHub starts a sync unless one runs already.
func (s *Server) syncGitHub() {
	if s.github == nil || !s.githubSync.TryLock() {
		return
	}
	defer s.githubSync.Unlock()
	_ = s.runGitHubSync()
}

// refreshGitHub syncs now and waits for the result, for the refresh button.
func (s *Server) refreshGitHub(*http.Request) (any, error) {
	if s.github == nil {
		return nil, httpError{409, "gh is not installed, so lreview cannot read GitHub"}
	}
	if s.repo.Branch() == "HEAD" {
		return nil, httpError{409, "HEAD is detached. Check out a branch to read its pull request."}
	}
	s.githubSync.Lock()
	defer s.githubSync.Unlock()
	if err := s.runGitHubSync(); err != nil {
		return nil, httpError{502, err.Error()}
	}
	return nil, nil
}

// runGitHubSync mirrors the PR stack and its threads. A failed sync keeps the last mirror.
func (s *Server) runGitHubSync() error {
	branch := s.repo.Branch()
	if branch == "HEAD" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), githubTimeout)
	defer cancel()
	start := time.Now()
	state, threads, err := s.github.Load(ctx, branch)
	if err != nil {
		log.Printf("github sync for %s: %v", branch, err)
		s.saveGitHubError(branch, err)
		return err
	}
	if own := state.pullRequest(state.PR); own != nil {
		s.placeOwnThreads(threads, own.HeadRefOid)
	}
	err = s.store.Update(branch, func(rv *Review) error {
		next := []*Thread{}
		for _, t := range rv.Threads {
			if t.GitHub == nil {
				next = append(next, t)
			}
		}
		next = append(next, threads...)
		if sameJSON(rv.GitHub, state) && sameJSON(rv.Threads, next) {
			return errUnchanged
		}
		rv.Threads, rv.GitHub = next, state
		return nil
	})
	if err != nil {
		log.Printf("github sync for %s: save: %v", branch, err)
		return err
	}
	log.Printf("github sync for %s: PR %d, %d PRs in the stack, %d threads in %s", branch, state.PR, len(state.Stack), len(threads), time.Since(start).Round(time.Millisecond))
	return nil
}

func (s *Server) saveGitHubError(branch string, cause error) {
	err := s.store.Update(branch, func(rv *Review) error {
		if rv.GitHub != nil && rv.GitHub.Error == cause.Error() {
			return errUnchanged
		}
		next := GitHubState{}
		if rv.GitHub != nil {
			next = *rv.GitHub
		}
		next.Error = cause.Error()
		rv.GitHub = &next
		return nil
	})
	if err != nil {
		log.Printf("github sync for %s: save error: %v", branch, err)
	}
}

// placeOwnThreads anchors own-PR threads on the PR head, then moves them into the work tree.
func (s *Server) placeOwnThreads(threads []*Thread, head string) {
	worktree := map[string][]string{}
	for _, t := range threads {
		if t.Ref != "" || t.Side != SideNew {
			continue
		}
		anchor, err := s.readRange(head, t.Path, t.EndLine, t.EndLine)
		if err != nil {
			anchor, _ = s.readRange("", t.Path, t.EndLine, t.EndLine)
		}
		t.Anchor = anchor
		moveThread(t, s.worktreeLines(worktree, t.Path))
	}
}

func sameJSON(a, b any) bool {
	x, errX := json.Marshal(a)
	y, errY := json.Marshal(b)
	return errX == nil && errY == nil && bytes.Equal(x, y)
}

// githubState is the branch's last GitHub mirror. It is empty when there is none.
func (s *Server) githubState() GitHubState {
	var gh GitHubState
	s.store.Patch(s.repo.Branch(), func(rv *Review) {
		if rv.GitHub != nil {
			gh = *rv.GitHub
		}
	})
	return gh
}

// branchBase is the typed base, else the PR base, else "".
func (s *Server) branchBase(base string) string {
	if base != "" {
		return base
	}
	return s.githubState().Base
}

// compareFor fills the PR base for the branch scope and the PR commits for the PR scope.
func (s *Server) compareFor(req CompareRequest) (Comparison, error) {
	if req.Scope != ScopePR {
		if req.Scope == ScopeBranch || req.Scope == "" {
			req.Base = s.branchBase(req.Base)
		}
		return s.repo.Compare(req)
	}
	gh := s.githubState()
	pr := gh.pullRequest(req.PR)
	if pr == nil {
		return Comparison{}, httpError{404, fmt.Sprintf("pull request #%d is not in this branch's stack", req.PR)}
	}
	req.Base, req.Commit = pr.BaseRefOid, pr.HeadRefOid
	c, err := s.repo.Compare(req)
	c.PR, c.Subject = pr.Number, pr.Title
	return c, err
}
