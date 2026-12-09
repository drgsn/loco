package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const (
	// Commit and push hooks can run whole test suites.
	commitTimeout     = 30 * time.Minute
	commitOutputBytes = 4096
	draftTimeout      = 90 * time.Second
	draftModel        = "haiku"
	draftDiffBytes    = 40 << 10
	draftPrompt       = "Write a git commit message for the change below. One conversational line, under 72 characters, plain words, says what changed. No prefix such as 'fix:' or 'feat(x):'. Reply with the message only.\n\n"
)

// CommitPlan says what Commit & push will do and what blocks it.
type CommitPlan struct {
	Branch string        `json:"branch"`
	Files  []ChangedFile `json:"files"`
	// Upstream is empty when the push creates origin/<branch>.
	Upstream string    `json:"upstream"`
	Blocker  string    `json:"blocker,omitempty"`
	Job      CommitJob `json:"job"`
}

// CommitJob is the running or the last commit-and-push.
type CommitJob struct {
	Running bool   `json:"running"`
	Step    string `json:"step,omitempty"`
	Error   string `json:"error,omitempty"`
	Output  string `json:"output,omitempty"`
	Commit  string `json:"commit,omitempty"`
	Remote  string `json:"remote,omitempty"`
}

// Committer stages, commits, and pushes the reviewed changes, one job at a time.
type Committer struct {
	repo     *Repo
	hub      *Hub
	onFinish func()

	mu  sync.Mutex
	job CommitJob
}

func (cm *Committer) Job() CommitJob {
	cm.mu.Lock()
	defer cm.mu.Unlock()
	return cm.job
}

// Start commits files with message and pushes. With staged, it commits the index as it is.
func (cm *Committer) Start(files []ChangedFile, staged bool, message string) error {
	cm.mu.Lock()
	defer cm.mu.Unlock()
	if cm.job.Running {
		return httpError{409, "a commit is already running"}
	}
	cm.job = CommitJob{Running: true}
	go cm.run(commitPaths(files), staged, message)
	return nil
}

func (cm *Committer) run(paths []string, staged bool, message string) {
	ctx, cancel := context.WithTimeout(context.Background(), commitTimeout)
	defer cancel()
	output := &tailBuffer{max: commitOutputBytes}
	err := cm.commitAndPush(ctx, output, paths, staged, message)
	job := CommitJob{}
	if err != nil {
		job.Error, job.Output = err.Error(), output.String()
	} else {
		job.Commit, job.Remote = cm.repo.shortHead(), cm.repo.Upstream()
	}
	cm.publish(job)
	if cm.onFinish != nil {
		cm.onFinish()
	}
}

func (cm *Committer) commitAndPush(ctx context.Context, output io.Writer, paths []string, staged bool, message string) error {
	if len(paths) > 0 {
		if !staged {
			cm.publish(CommitJob{Running: true, Step: "Staging"})
			if err := cm.repo.gitStep(ctx, output, append([]string{"add", "-A", "--"}, paths...)...); err != nil {
				return err
			}
		}

		cm.publish(CommitJob{Running: true, Step: "Committing"})
		if err := cm.repo.gitStep(ctx, output, "commit", "-m", message); err != nil {
			return err
		}
	}
	cm.publish(CommitJob{Running: true, Step: "Pushing"})
	err := cm.push(ctx, output)
	if err != nil && len(paths) > 0 {
		return fmt.Errorf("commit %s is saved locally, but %w", cm.repo.shortHead(), err)
	}
	return err
}

func (cm *Committer) push(ctx context.Context, output io.Writer) error {
	if cm.repo.Upstream() != "" {
		return cm.repo.gitStep(ctx, output, "push")
	}
	return cm.repo.gitStep(ctx, output, "push", "-u", "origin", "HEAD")
}

func (cm *Committer) publish(job CommitJob) {
	cm.mu.Lock()
	cm.job = job
	cm.mu.Unlock()
	cm.hub.Publish("commit", job)
}

// commitPaths lists the paths to stage. A rename adds its old path.
func commitPaths(files []ChangedFile) []string {
	var paths []string
	for _, f := range files {
		paths = append(paths, f.Path)
		if f.OldPath != "" {
			paths = append(paths, f.OldPath)
		}
	}
	return paths
}

// gitStep runs a git command that changes the repository and writes its output to output.
func (r *Repo) gitStep(ctx context.Context, output io.Writer, args ...string) error {
	cmd := gitCommand(ctx, r.Root, args...)
	cmd.Stdout, cmd.Stderr = output, output
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("git %s failed: %w", args[0], err)
	}
	return nil
}

// BaseBranch is the branch name of DefaultBase.
func (r *Repo) BaseBranch() string {
	return strings.TrimPrefix(r.DefaultBase, "origin/")
}

// Upstream is the branch that git push sends to, or "" when the branch has none.
func (r *Repo) Upstream() string {
	out, err := r.git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

// shortHead is the abbreviated HEAD commit id, or "" when git fails.
func (r *Repo) shortHead() string {
	out, _ := r.git("rev-parse", "--short", "HEAD")
	return strings.TrimSpace(out)
}

// FilesToCommit lists what a commit takes: the index, or every work tree change.
func (r *Repo) FilesToCommit(staged bool) ([]ChangedFile, error) {
	c, err := r.Compare(CompareRequest{Scope: commitScope(staged)})
	if err != nil {
		return nil, err
	}
	return r.ChangedFiles(c)
}

// CommitDiff is the commit's patch, cut to draftDiffBytes.
func (r *Repo) CommitDiff(staged bool) (string, error) {
	c, err := r.Compare(CompareRequest{Scope: commitScope(staged)})
	if err != nil {
		return "", err
	}
	diff, err := r.git(r.diffArgs(c, "--stat", "--patch")...)
	if err != nil {
		return "", err
	}
	if !staged {
		untracked, err := r.git("ls-files", "--others", "--exclude-standard", "-z")
		if err != nil {
			return "", err
		}
		for _, p := range splitZ(untracked) {
			diff += "\nNew file: " + p
		}
	}
	return truncate(diff, draftDiffBytes), nil
}

func commitScope(staged bool) string {
	if staged {
		return ScopeStaged
	}
	return ScopeUncommitted
}

// Draft asks Claude for a short text answer, such as a commit message. Claude gets no tools.
func (c *ClaudeRunner) Draft(ctx context.Context, prompt string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, draftTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, c.bin, "-p", "--model", draftModel, "--output-format", "text", "--tools", "")
	cmd.Dir = c.repo.Root
	cmd.Stdin = strings.NewReader(prompt)
	out, err := cmd.Output()
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return "", fmt.Errorf("Claude could not draft a message: %w: %s", err, strings.TrimSpace(string(exitErr.Stderr)))
	}
	if err != nil {
		return "", fmt.Errorf("Claude could not draft a message: %w", err)
	}
	for _, line := range strings.Split(string(out), "\n") {
		if line = strings.Trim(line, " \t`\"'"); line != "" {
			return line, nil
		}
	}
	return "", nil
}
