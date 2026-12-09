package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const (
	RuleApplied = "applied"
	rulesPrefix = "~/.claude/"
)

// RulesDir is ~/.claude. Claude proposes rule edits and lreview applies them.
type RulesDir string

type ruleEdit struct {
	Path    string `json:"path"`
	Find    string `json:"find"`
	Replace string `json:"replace"`
}

// commandDirs hold Markdown that grants tools or runs shell commands when Claude Code loads it.
var commandDirs = []string{"agents", "commands", "hooks", "plugins", "skills"}

// ruleFilePath allows ASCII only: macOS folds letters such as the Kelvin sign into k.
var ruleFilePath = regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)

// resolve maps "~/.claude/x.md" to an absolute path. Only rule Markdown may change.
func (d RulesDir) resolve(p string) (string, error) {
	rel, ok := strings.CutPrefix(p, rulesPrefix)
	rel = filepath.Clean(rel)
	if !ok || !filepath.IsLocal(rel) || filepath.Ext(rel) != ".md" || !ruleFilePath.MatchString(filepath.ToSlash(rel)) {
		return "", fmt.Errorf("%s: only Markdown files with ASCII names inside %s can change", p, rulesPrefix)
	}

	topDir, _, _ := strings.Cut(strings.ToLower(filepath.ToSlash(rel)), "/")
	if slices.Contains(commandDirs, topDir) {
		return "", fmt.Errorf("%s: files in %s%s/ can run commands, so lreview does not change them", p, rulesPrefix, topDir)
	}
	return filepath.Join(string(d), rel), nil
}

// Apply writes a proposed rule edit to its file.
func (d RulesDir) Apply(p *Part) error {
	abs, err := d.resolve(p.File)
	if err != nil {
		return err
	}
	content, err := os.ReadFile(abs)
	missingFileToCreate := errors.Is(err, fs.ErrNotExist) && p.Find == ""
	if err != nil && !missingFileToCreate {
		return err
	}
	text, err := replaceOnce(string(content), p.Find, p.Replace)
	if err != nil {
		return fmt.Errorf("%s: %w", p.File, err)
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return err
	}
	return os.WriteFile(abs, []byte(text), 0o644)
}

// replaceOnce replaces the single copy of find. An empty find appends.
func replaceOnce(text, find, replace string) (string, error) {
	if find == "" {
		if text != "" && !strings.HasSuffix(text, "\n") {
			text += "\n"
		}
		return text + replace, nil
	}
	if n := strings.Count(text, find); n != 1 {
		return "", fmt.Errorf("the text to replace must appear exactly once, but it appears %d times", n)
	}
	return strings.Replace(text, find, replace, 1), nil
}
