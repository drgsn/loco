package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRulesDirResolve(t *testing.T) {
	dir := RulesDir("/home/me/.claude")
	cases := []struct {
		name, path, want string
	}{
		{"given CLAUDE.md, then it maps into the dir", "~/.claude/CLAUDE.md", "/home/me/.claude/CLAUDE.md"},
		{"given a rule file in a sub dir, then it maps into the dir", "~/.claude/personas/me/rules.md", "/home/me/.claude/personas/me/rules.md"},
		{"given a skill, then it is refused", "~/.claude/skills/x/SKILL.md", ""},
		{"given a slash command, then it is refused", "~/.claude/commands/deploy.md", ""},
		{"given a command dir in another case, then it is refused", "~/.claude/Agents/x.md", ""},
		{"given a Kelvin sign that macOS folds to k, then it is refused", "~/.claude/hoo\u212As/x.md", ""},
		{"given a long s that macOS folds to s, then it is refused", "~/.claude/\u017Fkills/x/SKILL.md", ""},
		{"given settings.json, then it is refused", "~/.claude/settings.json", ""},
		{"given a hook script, then it is refused", "~/.claude/hooks/run.sh", ""},
		{"given a path that climbs out, then it is refused", "~/.claude/../.zshrc.md", ""},
		{"given an absolute path, then it is refused", "/etc/motd.md", ""},
		{"given the dir itself, then it is refused", "~/.claude/", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := dir.resolve(c.path)
			if c.want == "" && err == nil {
				t.Fatalf("resolve(%q) = %q, want an error", c.path, got)
			}
			if c.want != "" && (err != nil || got != c.want) {
				t.Fatalf("resolve(%q) = %q, %v; want %q", c.path, got, err, c.want)
			}
		})
	}
}

func TestReplaceOnce(t *testing.T) {
	cases := []struct {
		name, text, find, replace, want string
		wantErr                         bool
	}{
		{"given a unique find, then only it is replaced", "- a\n- b\n", "- b", "- new\n- b", "- a\n- new\n- b\n", false},
		{"given a find that appears twice, then nothing changes", "- a\n- a\n", "- a", "x", "", true},
		{"given a find that is missing, then nothing changes", "- a\n", "- z", "x", "", true},
		{"given an empty find and no final newline, then the text goes on a new line", "- a", "", "- b\n", "- a\n- b\n", false},
		{"given an empty find and an empty file, then the text is the file", "", "", "- b\n", "- b\n", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := replaceOnce(c.text, c.find, c.replace)
			if (err != nil) != c.wantErr || got != c.want {
				t.Fatalf("replaceOnce = %q, %v; want %q, error %v", got, err, c.want, c.wantErr)
			}
		})
	}
}

func TestRulesDirApply_givenAMissingFileAndEmptyFind_thenItCreatesTheFile(t *testing.T) {
	root := t.TempDir()

	err := RulesDir(root).Apply(&Part{File: "~/.claude/rules/new.md", Replace: "# New\n"})

	got, readErr := os.ReadFile(filepath.Join(root, "rules/new.md"))
	if err != nil || readErr != nil || string(got) != "# New\n" {
		t.Fatalf("Apply = %v, file %q (%v)", err, got, readErr)
	}
}
