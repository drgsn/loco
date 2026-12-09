package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestApplyActions_givenACommentBodyWithAFencedSnippet_thenTheCommentIsCreated(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "a.go"), []byte("package a\n\nfunc A() {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runner := &ClaudeRunner{repo: &Repo{Root: root}}
	rv := &Review{}
	text := "One defect.\n\n```lreview-comments\n" +
		`[{"path": "a.go", "line": 3, "body": "Use:\n` + "```go\\nx\\n```" + `"}]` +
		"\n```"
	msg := &ChatMessage{Parts: []*Part{{Kind: PartText, Text: text}}}

	runner.applyActions(rv, msg, "")

	if msg.Error != "" {
		t.Fatalf("got error %q, want none", msg.Error)
	}
	if len(rv.Threads) != 1 || rv.Threads[0].StartLine != 3 {
		t.Fatalf("got threads %+v, want one on line 3", rv.Threads)
	}
	if got := rv.Threads[0].Comments[0].Body; got != "Use:\n```go\nx\n```" {
		t.Fatalf("got body %q", got)
	}
	if msg.Parts[0].Text != "One defect." {
		t.Fatalf("got text %q, want the block stripped", msg.Parts[0].Text)
	}
}
