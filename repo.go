package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	ScopeBranch      = "branch"
	ScopeUncommitted = "uncommitted"
	ScopeStaged      = "staged"
	ScopeCommit      = "commit"
	ScopePR          = "pr"

	SideWorktree = "worktree"
	SideIndex    = "index"

	maxDisplayBytes = 2 << 20
	// maxBranchCommits caps the commit list at the newest commits.
	maxBranchCommits = 300
)

var (
	errBadPath = httpError{400, "path is outside the repository"}
	commitID   = regexp.MustCompile(`^[0-9a-f]{7,64}$`)
	hunkHeader = regexp.MustCompile(`^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@`)
)

type Repo struct {
	Root        string
	GitDir      string
	DefaultBase string
}

// CompareRequest is a comparison the UI asks for. The server fills Base and Commit for ScopePR.
type CompareRequest struct {
	Scope  string `json:"scope"`
	Base   string `json:"base"`
	Commit string `json:"commit"`
	PR     int    `json:"pr"`
}

// Comparison says which two versions a review compares.
type Comparison struct {
	Scope   string `json:"scope"`
	Base    string `json:"base"`
	OldRef  string `json:"oldRef"`
	NewSide string `json:"newSide"`
	Subject string `json:"subject,omitempty"`
	PR      int    `json:"pr,omitempty"`
}

// pinned reports whether the new side is a commit, not the work tree or the index.
func (c Comparison) pinned() bool { return c.Scope == ScopeCommit || c.Scope == ScopePR }

// ThreadRef is the version new-side threads point at. "" is the work tree.
func (c Comparison) ThreadRef() string {
	if c.pinned() {
		return c.NewSide
	}
	return ""
}

// CommitInfo is one commit in the branch's commit list.
type CommitInfo struct {
	ID      string `json:"id"`
	Short   string `json:"short"`
	Author  string `json:"author"`
	Time    string `json:"time"`
	Subject string `json:"subject"`
}

type ChangedFile struct {
	Path      string `json:"path"`
	OldPath   string `json:"oldPath,omitempty"`
	Status    string `json:"status"`
	Added     int    `json:"added"`
	Deleted   int    `json:"deleted"`
	Binary    bool   `json:"binary,omitempty"`
	Untracked bool   `json:"untracked,omitempty"`
	Hash      string `json:"hash"`
}

type DiffLine struct {
	K string `json:"k"`
	O int    `json:"o,omitempty"`
	N int    `json:"n,omitempty"`
}

type FileDiff struct {
	ChangedFile
	TooLarge bool       `json:"tooLarge,omitempty"`
	Outline  []Def      `json:"outline"`
	OldLines []string   `json:"oldLines"`
	NewLines []string   `json:"newLines"`
	Lines    []DiffLine `json:"lines"`
}

type Usage struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

func OpenRepo(dir string) (*Repo, error) {
	root, err := runGit(dir, "rev-parse", "--show-toplevel")
	if err != nil {
		return nil, fmt.Errorf("%s is not a git repository: %w", dir, err)
	}
	root = strings.TrimSpace(root)
	if resolved, err := filepath.EvalSymlinks(root); err == nil {
		root = resolved
	}
	gitDir, err := runGit(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return nil, err
	}
	r := &Repo{Root: root, GitDir: strings.TrimSpace(gitDir)}
	r.DefaultBase = r.detectDefaultBase()
	return r, nil
}

func runGit(dir string, args ...string) (string, error) {
	out, err := runGitBytes(dir, args...)
	return string(out), err
}

// gitCommand builds a git command that runs in dir and never prompts.
func gitCommand(ctx context.Context, dir string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0")
	return cmd
}

func runGitBytes(dir string, args ...string) ([]byte, error) {
	cmd := gitCommand(context.Background(), dir, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git %s: %w: %s", args[0], err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

func (r *Repo) git(args ...string) (string, error) { return runGit(r.Root, args...) }

func (r *Repo) detectDefaultBase() string {
	if out, err := r.git("symbolic-ref", "--short", "refs/remotes/origin/HEAD"); err == nil {
		return strings.TrimSpace(out)
	}
	for _, b := range []string{"main", "master"} {
		if _, err := r.git("rev-parse", "--verify", "--quiet", b); err == nil {
			return b
		}
	}
	return "HEAD"
}

func (r *Repo) Branch() string {
	out, err := r.git("rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return "HEAD"
	}
	return strings.TrimSpace(out)
}

// Abs maps a repo-relative path to an absolute path and rejects paths that leave the repo.
func (r *Repo) Abs(rel string) (string, error) {
	if rel == "" || filepath.IsAbs(rel) {
		return "", errBadPath
	}
	clean := filepath.Clean(filepath.FromSlash(rel))
	if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", errBadPath
	}
	abs := filepath.Join(r.Root, clean)
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		abs = resolved
	}
	if abs != r.Root && !strings.HasPrefix(abs, r.Root+string(filepath.Separator)) {
		return "", errBadPath
	}
	return abs, nil
}

// ReadVersion reads a file from the work tree, the index, or a commit.
func (r *Repo) ReadVersion(ref, path string) ([]byte, error) {
	abs, err := r.Abs(path)
	if err != nil {
		return nil, err
	}
	rel := filepath.ToSlash(filepath.Clean(path))
	switch {
	case ref == "" || ref == SideWorktree:
		return os.ReadFile(abs)
	case ref == SideIndex:
		return runGitBytes(r.Root, "show", ":"+rel)
	case commitID.MatchString(ref):
		return runGitBytes(r.Root, "show", ref+":"+rel)
	default:
		return nil, httpError{400, "invalid ref"}
	}
}

func (r *Repo) Compare(req CompareRequest) (Comparison, error) {
	switch req.Scope {
	case ScopeCommit:
		return r.compareCommit(req.Commit)
	case ScopePR:
		return r.comparePR(req.Base, req.Commit)
	}
	head, err := r.git("rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return Comparison{}, httpError{409, "the repository has no commits yet"}
	}
	c := Comparison{Scope: req.Scope, OldRef: strings.TrimSpace(head), NewSide: SideWorktree}
	base := req.Base
	switch req.Scope {
	case ScopeUncommitted:
	case ScopeStaged:
		c.NewSide = SideIndex
	case ScopeBranch, "":
		c.Scope = ScopeBranch
		if base == "" {
			base = r.DefaultBase
		}
		if strings.HasPrefix(base, "-") {
			return c, httpError{400, "invalid base"}
		}
		mergeBase, err := r.mergeBase("HEAD", base)
		if err != nil {
			return c, httpError{400, fmt.Sprintf("cannot find a merge base with %s", base)}
		}
		c.Base = base
		c.OldRef = mergeBase
	default:
		return c, httpError{400, "unknown scope " + req.Scope}
	}
	return c, nil
}

// compareCommit compares a commit with its first parent.
func (r *Repo) compareCommit(id string) (Comparison, error) {
	if !commitID.MatchString(id) {
		return Comparison{}, httpError{400, "commit must be a commit id"}
	}
	commit, err := r.git("rev-parse", "--verify", "--quiet", id+"^{commit}")
	if err != nil {
		return Comparison{}, httpError{404, "commit " + id + " is not in this repository"}
	}
	commit = strings.TrimSpace(commit)
	parent, err := r.parentOrEmptyTree(commit)
	if err != nil {
		return Comparison{}, err
	}
	subject, err := r.git("log", "-1", "--format=%s", commit)
	if err != nil {
		return Comparison{}, err
	}
	return Comparison{Scope: ScopeCommit, OldRef: strings.TrimSpace(parent), NewSide: commit, Subject: strings.TrimSpace(subject)}, nil
}

// comparePR compares a pull request's head commit with its merge base, as GitHub shows the PR.
func (r *Repo) comparePR(base, head string) (Comparison, error) {
	if !commitID.MatchString(base) || !commitID.MatchString(head) {
		return Comparison{}, httpError{400, "the pull request has no base or head commit"}
	}
	mergeBase, err := r.mergeBase(base, head)
	if err != nil {
		return Comparison{}, httpError{409, "the pull request's commits are not in the local repository. Refresh from GitHub to fetch them."}
	}
	return Comparison{Scope: ScopePR, OldRef: mergeBase, NewSide: head}, nil
}

// mergeBase is the best common ancestor of commits a and b.
func (r *Repo) mergeBase(a, b string) (string, error) {
	out, err := r.git("merge-base", a, b)
	return strings.TrimSpace(out), err
}

// parentOrEmptyTree is the first parent, or the empty tree for a root commit.
func (r *Repo) parentOrEmptyTree(commit string) (string, error) {
	if parent, err := r.git("rev-parse", "--verify", "--quiet", commit+"^"); err == nil {
		return parent, nil
	}
	return r.git("hash-object", "-t", "tree", os.DevNull)
}

// BranchCommits lists the commits on the branch since its merge base with base, oldest first.
func (r *Repo) BranchCommits(base string) ([]CommitInfo, error) {
	branch, err := r.Compare(CompareRequest{Scope: ScopeBranch, Base: base})
	if err != nil {
		return nil, err
	}
	out, err := r.git("log", "--reverse", fmt.Sprintf("--max-count=%d", maxBranchCommits),
		"--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s", branch.OldRef+"..HEAD")
	if err != nil {
		return nil, err
	}
	commits := []CommitInfo{}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		f := strings.SplitN(line, "\x1f", 5)
		if len(f) == 5 {
			commits = append(commits, CommitInfo{ID: f[0], Short: f[1], Author: f[2], Time: f[3], Subject: f[4]})
		}
	}
	return commits, nil
}

func (r *Repo) diffArgs(c Comparison, extra ...string) []string {
	args := append([]string{"diff", "--no-color", "--no-ext-diff", "-M"}, extra...)
	if c.NewSide == SideIndex {
		args = append(args, "--cached")
	}
	args = append(args, c.OldRef)
	if c.pinned() {
		args = append(args, c.NewSide)
	}
	return append(args, "--")
}

func (r *Repo) ChangedFiles(c Comparison) ([]ChangedFile, error) {
	files, err := r.listChanges(c)
	if err != nil {
		return nil, err
	}
	for i := range files {
		if files[i].Hash == "" {
			files[i].Hash = r.contentHash(c.NewSide, files[i])
		}
	}
	return files, nil
}

// listChanges lists the changed files sorted by path. Only untracked files get a hash.
func (r *Repo) listChanges(c Comparison) ([]ChangedFile, error) {
	nameStatus, err := r.git(r.diffArgs(c, "-z", "--name-status")...)
	if err != nil {
		return nil, err
	}
	numstat, err := r.git(r.diffArgs(c, "-z", "--numstat")...)
	if err != nil {
		return nil, err
	}
	files := parseNameStatus(nameStatus)
	counts := parseNumstat(numstat)
	for i := range files {
		st := counts[files[i].Path]
		files[i].Added, files[i].Deleted, files[i].Binary = st.added, st.deleted, st.binary
	}
	if c.NewSide == SideWorktree {
		untracked, err := r.git("ls-files", "--others", "--exclude-standard", "-z")
		if err != nil {
			return nil, err
		}
		for _, p := range splitZ(untracked) {
			f := ChangedFile{Path: p, Status: "A", Untracked: true}
			if content, err := r.ReadVersion(SideWorktree, p); err == nil {
				f.Binary = isBinary(content)
				f.Added = countLines(content)
				f.Hash = hashContent(content)
			}
			files = append(files, f)
		}
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	return files, nil
}

func (r *Repo) FindChange(c Comparison, path string) (ChangedFile, error) {
	files, err := r.listChanges(c)
	if err != nil {
		return ChangedFile{}, err
	}
	for _, f := range files {
		if f.Path == path {
			if f.Hash == "" {
				f.Hash = r.contentHash(c.NewSide, f)
			}
			return f, nil
		}
	}
	return ChangedFile{}, httpError{404, path + " has no changes in this comparison"}
}

// contentHash identifies the new-side content, so "viewed" resets when the file changes again.
func (r *Repo) contentHash(side string, f ChangedFile) string {
	if f.Status == "D" {
		return "deleted"
	}
	content, err := r.ReadVersion(side, f.Path)
	if err != nil {
		return ""
	}
	return hashContent(content)
}

func hashContent(content []byte) string {
	sum := sha1.Sum(content)
	return hex.EncodeToString(sum[:8])
}

func (r *Repo) FileDiff(c Comparison, f ChangedFile) (*FileDiff, error) {
	d := &FileDiff{ChangedFile: f, Outline: []Def{}, OldLines: []string{}, NewLines: []string{}, Lines: []DiffLine{}}
	if f.Binary {
		return d, nil
	}
	oldPath := f.Path
	if f.OldPath != "" {
		oldPath = f.OldPath
	}
	var oldSrc, newSrc []byte
	var err error
	if f.Status != "A" {
		if oldSrc, err = r.ReadVersion(c.OldRef, oldPath); err != nil {
			return nil, err
		}
	}
	if f.Status != "D" {
		if newSrc, err = r.ReadVersion(c.NewSide, f.Path); err != nil {
			return nil, err
		}
	}
	if isBinary(oldSrc) || isBinary(newSrc) {
		d.Binary = true
		return d, nil
	}
	if len(oldSrc) > maxDisplayBytes || len(newSrc) > maxDisplayBytes {
		d.TooLarge = true
		return d, nil
	}
	if f.Untracked {
		for n := 1; n <= countLines(newSrc); n++ {
			d.Lines = append(d.Lines, DiffLine{K: "+", N: n})
		}
	} else {
		patch, err := r.filePatch(c, f)
		if err != nil {
			return nil, err
		}
		d.Lines = parseUnifiedDiff(patch)
	}
	d.OldLines = highlightFile(oldPath, string(oldSrc))
	d.NewLines = highlightFile(f.Path, string(newSrc))
	if defs := extractDefs(f.Path, newSrc); defs != nil {
		d.Outline = defs
	}
	return d, nil
}

// Patch returns the raw unified diff of one file, used as chat context.
func (r *Repo) Patch(c Comparison, path string) (string, error) {
	if _, err := r.Abs(path); err != nil {
		return "", err
	}
	if f, err := r.FindChange(c, path); err == nil {
		return r.filePatch(c, f)
	}
	return r.git(append(r.diffArgs(c, "-U3"), path)...)
}

// filePatch is the unified diff of one changed file. A rename passes both paths so git pairs them.
func (r *Repo) filePatch(c Comparison, f ChangedFile) (string, error) {
	paths := []string{f.Path}
	if f.OldPath != "" {
		paths = []string{f.OldPath, f.Path}
	}
	return r.git(append(r.diffArgs(c, "-U3"), paths...)...)
}

func (r *Repo) AllFiles() ([]string, error) {
	out, err := r.git("ls-files", "-co", "--exclude-standard", "--deduplicate", "-z")
	if err != nil {
		return nil, err
	}
	if files := splitZ(out); files != nil {
		return files, nil
	}
	return []string{}, nil
}

// Usages runs a whole-word text search, the cheap stand-in for a semantic "find usages".
func (r *Repo) Usages(name string, limit int) ([]Usage, bool, error) {
	cmd := gitCommand(context.Background(), r.Root, "grep", "-n", "-I", "-w", "-F", "-z", "--untracked", "--no-color", "-e", name, "--")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, false, err
	}
	if err := cmd.Start(); err != nil {
		return nil, false, err
	}
	usages := []Usage{}
	truncated := false
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), 4<<20)
	for scanner.Scan() {
		fields := strings.SplitN(scanner.Text(), "\x00", 3)
		if len(fields) < 3 {
			continue
		}
		if len(usages) == limit {
			truncated = true
			_ = cmd.Process.Kill()
			break
		}
		line, _ := strconv.Atoi(fields[1])
		usages = append(usages, Usage{Path: fields[0], Line: line, Text: truncate(strings.TrimSpace(fields[2]), 300)})
	}
	if scanErr := scanner.Err(); scanErr != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, false, scanErr
	}
	err = cmd.Wait()
	var exitErr *exec.ExitError
	if err != nil && !truncated && !(errors.As(err, &exitErr) && exitErr.ExitCode() == 1) {
		return nil, false, err
	}
	return usages, truncated, nil
}

// WorktreeSignature changes when HEAD, the status, or a changed file changes. It also returns the HEAD commit.
func (r *Repo) WorktreeSignature() (string, string, []string, error) {
	status, err := r.git("status", "--porcelain=v1", "-z", "--untracked-files=all")
	if err != nil {
		return "", "", nil, err
	}
	headCommitAndBranch, _ := r.git("rev-parse", "HEAD", "--abbrev-ref", "HEAD")
	headCommit, _, _ := strings.Cut(headCommitAndBranch, "\n")
	h := sha1.New()
	h.Write([]byte(headCommitAndBranch))
	h.Write([]byte(status))
	tokens := splitZ(status)
	var paths []string
	for i := 0; i < len(tokens); i++ {
		entry := tokens[i]
		if len(entry) < 4 {
			continue
		}
		path := entry[3:]
		if entry[0] == 'R' || entry[0] == 'C' || entry[1] == 'R' || entry[1] == 'C' {
			if i+1 < len(tokens) {
				paths = append(paths, tokens[i+1])
			}
			i++
		}
		paths = append(paths, path)
		if info, err := os.Stat(filepath.Join(r.Root, path)); err == nil {
			fmt.Fprintf(h, "%s|%d|%d\n", path, info.Size(), info.ModTime().UnixNano())
		}
	}
	return hex.EncodeToString(h.Sum(nil)), headCommit, paths, nil
}

func parseNameStatus(out string) []ChangedFile {
	tokens := splitZ(out)
	files := []ChangedFile{}
	for i := 0; i < len(tokens); i++ {
		status := tokens[i]
		f := ChangedFile{Status: status[:1]}
		switch f.Status {
		case "R", "C":
			if i+2 >= len(tokens) {
				return files
			}
			f.OldPath, f.Path = tokens[i+1], tokens[i+2]
			i += 2
			if f.Status == "C" {
				f.Status, f.OldPath = "A", ""
			}
		default:
			if i+1 >= len(tokens) {
				return files
			}
			f.Path = tokens[i+1]
			i++
			if f.Status == "T" {
				f.Status = "M"
			}
		}
		files = append(files, f)
	}
	return files
}

type lineCounts struct {
	added, deleted int
	binary         bool
}

func parseNumstat(out string) map[string]lineCounts {
	counts := map[string]lineCounts{}
	tokens := strings.Split(out, "\x00")
	for i := 0; i < len(tokens); i++ {
		fields := strings.SplitN(tokens[i], "\t", 3)
		if len(fields) < 3 {
			continue
		}
		path := fields[2]
		if path == "" && i+2 < len(tokens) {
			path = tokens[i+2]
			i += 2
		}
		added, _ := strconv.Atoi(fields[0])
		deleted, _ := strconv.Atoi(fields[1])
		counts[path] = lineCounts{added: added, deleted: deleted, binary: fields[0] == "-"}
	}
	return counts
}

func parseUnifiedDiff(patch string) []DiffLine {
	lines := []DiffLine{}
	oldNo, newNo := 0, 0
	inHunk := false
	for _, l := range strings.Split(patch, "\n") {
		if m := hunkHeader.FindStringSubmatch(l); m != nil {
			oldNo, _ = strconv.Atoi(m[1])
			newNo, _ = strconv.Atoi(m[2])
			inHunk = true
			continue
		}
		if !inHunk || l == "" {
			continue
		}
		switch l[0] {
		case ' ':
			lines = append(lines, DiffLine{K: " ", O: oldNo, N: newNo})
			oldNo++
			newNo++
		case '-':
			lines = append(lines, DiffLine{K: "-", O: oldNo})
			oldNo++
		case '+':
			lines = append(lines, DiffLine{K: "+", N: newNo})
			newNo++
		case '\\':
		default:
			inHunk = false
		}
	}
	return lines
}

func splitZ(out string) []string {
	out = strings.TrimSuffix(out, "\x00")
	if out == "" {
		return nil
	}
	return strings.Split(out, "\x00")
}

// binarySniffBytes is how far git looks for a NUL byte to call a file binary.
const binarySniffBytes = 8000

func isBinary(content []byte) bool {
	return bytes.IndexByte(content[:min(len(content), binarySniffBytes)], 0) >= 0
}

func countLines(content []byte) int {
	if len(content) == 0 {
		return 0
	}
	n := bytes.Count(content, []byte("\n"))
	if content[len(content)-1] != '\n' {
		n++
	}
	return n
}

func splitLines(src string) []string {
	if src == "" {
		return []string{}
	}
	return strings.Split(strings.TrimSuffix(src, "\n"), "\n")
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n] + "…"
}
