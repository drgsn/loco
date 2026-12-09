package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

type RunMode string

const (
	ModeChat   RunMode = "ask"
	ModeReview RunMode = "review"
	ModeFix    RunMode = "fix"

	readTools = "Read,Grep,Glob,LS,Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(git status:*)," +
		"Bash(gh pr view:*),Bash(gh pr diff:*),Bash(gh pr checks:*),Bash(gh pr list:*),Bash(gh issue view:*)," +
		"Bash(gh issue list:*),Bash(gh run view:*),Bash(gh run list:*),Bash(gh repo view:*)"
	editTools = "Edit,Write,MultiEdit,NotebookEdit"
	// Only named subcommands, so git -c, git config, and gh api stay out. Push has exact forms: git accepts shortened options.
	writeTools = "Bash(git add:*),Bash(git commit:*),Bash(git push),Bash(git push -u origin HEAD),Bash(git restore:*)," +
		"Bash(git rm:*),Bash(git mv:*),Bash(gh pr comment:*),Bash(gh pr review:*),Bash(gh pr create:*),Bash(gh pr edit:*)"
	// The read prefixes also match --output, which writes files.
	deniedGitWrites    = "Bash(git diff *--output*),Bash(git log *--output*),Bash(git show *--output*)"
	publishInterval    = 60 * time.Millisecond
	stderrKeepBytes    = 4096
	stopGracePeriod    = 5 * time.Second
	missingSessionText = "No conversation found"
)

// canEdit reports whether the run may change files. Only the review run is read-only.
func (m RunMode) canEdit() bool { return m == ModeChat || m == ModeFix }

// actionBlock is how Claude hands structured replies and review comments back to lreview.
var actionBlock = regexp.MustCompile("(?sm)```lreview-(replies|comments|edits)[^\\n]*\\n(.*?)^[ \\t]*```")

// hookEditTargets are files and dirs that hold commit or push hooks, or Claude Code settings and hooks.
var hookEditTargets = []string{".git/**", ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/**", ".husky/**", ".githooks/**", ".pre-commit-config.yaml", "lefthook*", ".lefthook*"}

// deniedHookEdits denies edit tools on hook and settings files, plus the repo's core.hooksPath dir.
func deniedHookEdits(repo *Repo) string {
	targets := slices.Clone(hookEditTargets)
	if out, err := repo.git("config", "--get", "core.hooksPath"); err == nil {
		if dir := strings.TrimSpace(out); dir != "" {
			if !filepath.IsAbs(dir) {
				dir = filepath.Join(repo.Root, dir)
			}
			if rel, err := filepath.Rel(repo.Root, filepath.Clean(dir)); err == nil && filepath.IsLocal(rel) {
				targets = append(targets, filepath.ToSlash(rel)+"/**")
			}
		}
	}
	var rules []string
	for _, tool := range strings.Split(editTools, ",") {
		for _, target := range targets {
			rules = append(rules, tool+"("+target+")")
		}
	}
	return strings.Join(rules, ",")
}

type RunRequest struct {
	Branch       string
	Mode         RunMode
	UserMessage  *ChatMessage
	Prompt       string
	SystemPrompt string
	// ThreadRef is the version Claude's new review comments point at. See Comparison.ThreadRef.
	ThreadRef string
}

type RunState struct {
	Running   bool      `json:"running"`
	Mode      RunMode   `json:"mode,omitempty"`
	Branch    string    `json:"branch,omitempty"`
	StartedAt time.Time `json:"startedAt,omitempty"`
}

// ClaudeRunner drives the local Claude Code CLI in headless mode, one run at a time.
type ClaudeRunner struct {
	bin, model string
	// deniedEdits keeps edit tools off hook and settings files. main builds it with deniedHookEdits.
	deniedEdits string
	repo        *Repo
	rules       RulesDir
	store       *Store
	hub         *Hub
	onFinish    func()

	mu     sync.Mutex
	state  RunState
	cancel context.CancelFunc
}

type streamEvent struct {
	Type      string `json:"type"`
	Subtype   string `json:"subtype"`
	SessionID string `json:"session_id"`
	Message   *struct {
		Content []struct {
			Type  string         `json:"type"`
			Text  string         `json:"text"`
			Name  string         `json:"name"`
			Input map[string]any `json:"input"`
		} `json:"content"`
	} `json:"message"`
	Event *struct {
		Type  string `json:"type"`
		Delta *struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"delta"`
	} `json:"event"`
	Result    string  `json:"result"`
	IsError   bool    `json:"is_error"`
	TotalCost float64 `json:"total_cost_usd"`
}

func (c *ClaudeRunner) State() RunState {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state
}

func (c *ClaudeRunner) Start(req RunRequest) error {
	c.mu.Lock()
	if c.state.Running {
		c.mu.Unlock()
		return httpError{409, "Claude is already working. Stop it or wait for it to finish."}
	}
	ctx, cancel := context.WithCancel(context.Background())
	c.state = RunState{Running: true, Mode: req.Mode, Branch: req.Branch, StartedAt: time.Now()}
	c.cancel = cancel
	c.mu.Unlock()

	reply := &ChatMessage{ID: newID(), Role: "assistant", Mode: req.Mode, Status: StatusStreaming, CreatedAt: time.Now()}
	var sessionID string
	if err := c.store.Update(req.Branch, func(rv *Review) error {
		rv.Chat = append(rv.Chat, req.UserMessage, reply)
		sessionID = rv.SessionID
		return nil
	}); err != nil {
		cancel()
		c.mu.Lock()
		c.state, c.cancel = RunState{}, nil
		c.mu.Unlock()
		c.hub.Publish("run", c.State())
		return err
	}
	c.hub.Publish("run", c.State())
	go c.run(ctx, req, reply.ID, sessionID)
	return nil
}

func (c *ClaudeRunner) Stop() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cancel != nil {
		c.cancel()
	}
}

func (c *ClaudeRunner) args(req RunRequest, sessionID string) []string {
	args := []string{"-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
		"--append-system-prompt", req.SystemPrompt, "--add-dir", c.store.AttachmentDir()}
	if c.model != "" {
		args = append(args, "--model", c.model)
	}
	if sessionID != "" {
		args = append(args, "--resume", sessionID)
	}
	if req.Mode.canEdit() {
		return append(args, "--permission-mode", "acceptEdits",
			"--allowedTools", readTools+","+editTools+","+writeTools,
			"--disallowedTools", deniedGitWrites+","+c.deniedEdits)
	}
	return append(args, "--permission-mode", "dontAsk",
		"--allowedTools", readTools, "--disallowedTools", editTools+","+deniedGitWrites)
}

func (c *ClaudeRunner) run(ctx context.Context, req RunRequest, msgID, sessionID string) {
	defer func() {
		c.mu.Lock()
		c.state, c.cancel = RunState{}, nil
		c.mu.Unlock()
		c.hub.Publish("run", c.State())
		if c.onFinish != nil {
			c.onFinish()
		}
	}()
	cmd := exec.CommandContext(ctx, c.bin, c.args(req, sessionID)...)
	cmd.Dir = c.repo.Root
	cmd.Stdin = strings.NewReader(req.Prompt)

	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM) }
	cmd.WaitDelay = stopGracePeriod
	stderr := &tailBuffer{max: stderrKeepBytes}
	cmd.Stderr = stderr
	stdout, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		c.finish(req, msgID, nil, fmt.Errorf("cannot start %s: %w", c.bin, err), "", false)
		return
	}
	stream := &streamState{runner: c, branch: req.Branch, msgID: msgID}
	reader := bufio.NewReaderSize(stdout, 256*1024)
	for {
		line, readErr := reader.ReadBytes('\n')
		if len(line) > 0 {
			stream.handle(line)
		}
		if readErr != nil {
			break
		}
	}
	waitErr := cmd.Wait()
	stream.flush()
	c.finish(req, msgID, stream.result, waitErr, stderr.String(), ctx.Err() != nil)
}

func (c *ClaudeRunner) finish(req RunRequest, msgID string, result *streamEvent, waitErr error, stderr string, stopped bool) {
	if err := c.store.Update(req.Branch, func(rv *Review) error {
		msg := rv.message(msgID)
		if msg == nil {
			return nil
		}
		msg.Status = StatusDone
		switch {
		case stopped:
			msg.Status = StatusStopped
		case result != nil && result.IsError:
			msg.Status, msg.Error = StatusError, result.Result
		case waitErr != nil:
			msg.Status, msg.Error = StatusError, strings.TrimSpace(fmt.Sprintf("Claude exited: %v\n%s", waitErr, stderr))
		}
		if result != nil {
			msg.CostUSD = result.TotalCost
			if result.SessionID != "" {
				rv.SessionID = result.SessionID
			}
		}
		if strings.Contains(msg.Error+stderr, missingSessionText) {
			rv.SessionID = ""
			msg.Error += "\nThe old Claude session is gone. Send the message again to start a new one."
		}
		c.applyActions(rv, msg, req.ThreadRef)
		msg.renderText()
		return nil
	}); err != nil {
		log.Printf("save Claude reply %s on %s: %v", msgID, req.Branch, err)
	}
}

type actionReply struct {
	Thread string `json:"thread"`
	Reply  string `json:"reply"`
}

type actionComment struct {
	Path    string `json:"path"`
	Line    int    `json:"line"`
	EndLine int    `json:"endLine"`
	Body    string `json:"body"`
}

// applyActions strips lreview-* blocks out of Claude's text and applies them to the review.
func (c *ClaudeRunner) applyActions(rv *Review, msg *ChatMessage, threadRef string) {
	var problems []string
	var proposals []*Part
	for _, p := range msg.Parts {
		if p.Kind != PartText {
			continue
		}
		for _, m := range actionBlock.FindAllStringSubmatch(p.Text, -1) {
			var err error
			switch m[1] {
			case "replies":
				err = c.applyReplies(rv, m[2])
			case "comments":
				err = c.applyComments(rv, m[2], threadRef)
			case "edits":
				var parts []*Part
				parts, err = c.ruleProposals(m[2])
				proposals = append(proposals, parts...)
			}
			if err != nil {
				problems = append(problems, fmt.Sprintf("Could not apply lreview-%s: %v", m[1], err))
			}
		}
		p.Text = strings.TrimSpace(actionBlock.ReplaceAllString(p.Text, ""))
	}
	msg.Parts = append(msg.Parts, proposals...)
	if len(problems) > 0 {
		msg.Error = strings.TrimSpace(msg.Error + "\n" + strings.Join(problems, "\n"))
	}
}

func (c *ClaudeRunner) applyReplies(rv *Review, raw string) error {
	var replies []actionReply
	if err := json.Unmarshal([]byte(raw), &replies); err != nil {
		return err
	}
	var skipped []string
	for _, r := range replies {
		t := rv.thread(r.Thread)
		switch {
		case t == nil:
			skipped = append(skipped, fmt.Sprintf("thread %s not found", r.Thread))
		case strings.TrimSpace(r.Reply) == "":
			skipped = append(skipped, fmt.Sprintf("thread %s: empty reply", r.Thread))
		default:
			t.Comments = append(t.Comments, newComment(AuthorClaude, r.Reply))
		}
	}
	if len(skipped) > 0 {
		return errors.New(strings.Join(skipped, "; "))
	}
	return nil
}

func (c *ClaudeRunner) applyComments(rv *Review, raw, threadRef string) error {
	var comments []actionComment
	if err := json.Unmarshal([]byte(raw), &comments); err != nil {
		return err
	}
	var skipped []string
	for _, a := range comments {
		if strings.TrimSpace(a.Body) == "" {
			skipped = append(skipped, fmt.Sprintf("%s: empty comment", a.Path))
			continue
		}
		content, err := c.repo.ReadVersion(threadRef, a.Path)
		if err != nil {
			skipped = append(skipped, fmt.Sprintf("%s:%d: %v", a.Path, a.Line, err))
			continue
		}
		lines := splitLines(string(content))
		end := max(a.EndLine, a.Line)
		if a.Line < 1 || end > len(lines) {
			skipped = append(skipped, fmt.Sprintf("%s:%d-%d is outside the file", a.Path, a.Line, end))
			continue
		}
		rv.Threads = append(rv.Threads, &Thread{
			ID: newID(), Path: filepath.ToSlash(filepath.Clean(a.Path)), Side: SideNew,
			Ref: threadRef, StartLine: a.Line, EndLine: end, Anchor: lines[end-1],
			Comments: []*Comment{newComment(AuthorClaude, a.Body)}, CreatedAt: time.Now(),
		})
	}
	if len(skipped) > 0 {
		return errors.New(strings.Join(skipped, "; "))
	}
	return nil
}

// ruleProposals turns lreview-edits into rule parts that wait for the user to click Apply.
func (c *ClaudeRunner) ruleProposals(raw string) ([]*Part, error) {
	var edits []ruleEdit
	if err := json.Unmarshal([]byte(raw), &edits); err != nil {
		return nil, err
	}
	var parts []*Part
	var refused []string
	for _, e := range edits {
		if _, err := c.rules.resolve(e.Path); err != nil {
			refused = append(refused, err.Error())
			continue
		}
		parts = append(parts, &Part{Kind: PartRule, File: e.Path, Find: e.Find, Replace: e.Replace})
	}
	if len(refused) > 0 {
		return parts, errors.New(strings.Join(refused, "; "))
	}
	return parts, nil
}

// streamState turns stream-json lines into chat message parts.
type streamState struct {
	runner        *ClaudeRunner
	branch, msgID string
	deltas        int
	result        *streamEvent
	mu            sync.Mutex
	timer         *time.Timer
}

func (s *streamState) handle(line []byte) {
	var ev streamEvent
	if json.Unmarshal(line, &ev) != nil {
		return
	}
	switch ev.Type {
	case "system":
		if ev.Subtype == "init" && ev.SessionID != "" {
			s.runner.store.Patch(s.branch, func(rv *Review) { rv.SessionID = ev.SessionID })
		}
	case "stream_event":
		if ev.Event != nil && ev.Event.Type == "content_block_delta" && ev.Event.Delta != nil && ev.Event.Delta.Type == "text_delta" {
			s.deltas++
			s.appendText(ev.Event.Delta.Text)
		}
	case "assistant":
		if ev.Message == nil {
			return
		}
		for _, block := range ev.Message.Content {
			switch block.Type {
			case "text":
				if s.deltas == 0 {
					s.appendText(block.Text)
				}
			case "tool_use":
				s.addTool(block.Name, block.Input)
			}
		}
		s.deltas = 0
	case "result":
		s.result = &ev
	}
}

func (s *streamState) appendText(text string) {
	s.runner.store.Patch(s.branch, func(rv *Review) {
		msg := rv.message(s.msgID)
		if msg == nil {
			return
		}
		if n := len(msg.Parts); n == 0 || msg.Parts[n-1].Kind != PartText {
			msg.Parts = append(msg.Parts, &Part{Kind: PartText})
		}
		msg.Parts[len(msg.Parts)-1].Text += text
	})
	s.schedulePublish()
}

func (s *streamState) addTool(name string, input map[string]any) {
	part := &Part{Kind: PartTool, Tool: name}
	for _, key := range []string{"file_path", "notebook_path", "path", "pattern", "command", "description"} {
		if v, ok := input[key].(string); ok && v != "" {
			part.Detail = v
			break
		}
	}
	if p, ok := input["file_path"].(string); ok {
		if rel, err := filepath.Rel(s.runner.repo.Root, p); err == nil && filepath.IsLocal(rel) {
			part.Path = filepath.ToSlash(rel)
			part.Detail = part.Path
		}
	}
	s.runner.store.Patch(s.branch, func(rv *Review) {
		if msg := rv.message(s.msgID); msg != nil {
			msg.Parts = append(msg.Parts, part)
		}
	})
	s.flush()
}

func (s *streamState) schedulePublish() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.timer == nil {
		s.timer = time.AfterFunc(publishInterval, s.flush)
	}
}

// flush sends the current message to the browser with its markdown rendered.
func (s *streamState) flush() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	var data []byte
	s.runner.store.Patch(s.branch, func(rv *Review) {
		msg := rv.message(s.msgID)
		if msg == nil {
			return
		}
		msg.renderText()
		data, _ = json.Marshal(msg)
	})
	if data != nil {
		s.runner.hub.PublishRaw("message", data)
	}
}

type tailBuffer struct {
	mu  sync.Mutex
	buf []byte
	max int
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.max {
		t.buf = t.buf[len(t.buf)-t.max:]
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.buf)
}
