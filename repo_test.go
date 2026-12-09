package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestParseNameStatus_givenRenameAndCopyAndTypeChange_thenStatusesAndPathsAreNormalized(t *testing.T) {
	out := "R087\x00old/A.java\x00new/A.java\x00C100\x00src.go\x00copy.go\x00T\x00link\x00M\x00plain.txt\x00"

	got := parseNameStatus(out)

	want := []ChangedFile{
		{Status: "R", OldPath: "old/A.java", Path: "new/A.java"},
		{Status: "A", Path: "copy.go"},
		{Status: "M", Path: "link"},
		{Status: "M", Path: "plain.txt"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestParseNameStatus_givenTruncatedRename_thenEarlierFilesAreKept(t *testing.T) {
	got := parseNameStatus("M\x00a.go\x00R100\x00only-old.go\x00")

	if len(got) != 1 || got[0].Path != "a.go" {
		t.Fatalf("got %+v, want only a.go", got)
	}
}

func TestParseNumstat_givenRenameAndBinary_thenCountsAreKeyedByNewPath(t *testing.T) {
	out := "3\t1\t\x00old/A.java\x00new/A.java\x00-\t-\tlogo.png\x007\t0\tREADME.md\x00"

	got := parseNumstat(out)

	want := map[string]lineCounts{
		"new/A.java": {added: 3, deleted: 1},
		"logo.png":   {binary: true},
		"README.md":  {added: 7},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestParseUnifiedDiff_givenTwoHunksAndNoNewlineMarker_thenLineNumbersFollowEachHunk(t *testing.T) {
	patch := "diff --git a/f b/f\n--- a/f\n+++ b/f\n" +
		"@@ -1,2 +1,2 @@\n a\n-b\n+B\n\\ No newline at end of file\n" +
		"@@ -10 +10,2 @@\n x\n+y\n"

	got := parseUnifiedDiff(patch)

	want := []DiffLine{
		{K: " ", O: 1, N: 1}, {K: "-", O: 2}, {K: "+", N: 2},
		{K: " ", O: 10, N: 10}, {K: "+", N: 11},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestParseUnifiedDiff_givenHeaderLinesThatLookLikeChanges_thenOnlyHunkBodiesCount(t *testing.T) {
	patch := "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/g b/g\n--- a/g\n+++ b/g\n"

	got := parseUnifiedDiff(patch)

	want := []DiffLine{{K: "-", O: 1}, {K: "+", N: 1}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestTruncate_givenMultiByteCharacterAtTheCut_thenTheCharacterStaysWhole(t *testing.T) {
	got := truncate("ab€cd", 3)

	if got != "ab…" {
		t.Fatalf("got %q, want %q", got, "ab…")
	}
}

func TestCompareCommit_givenTwoCommits_thenEachShowsOnlyItsOwnFiles(t *testing.T) {
	root := t.TempDir()
	run := func(args ...string) string {
		out, err := runGit(root, append([]string{"-c", "user.name=t", "-c", "user.email=t@e.com", "-c", "commit.gpgsign=false"}, args...)...)
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(out)
	}
	write := func(name, text string) {
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	run("init", "-q", "-b", "main")
	write("a.txt", "a\n")
	run("add", "-A")
	run("commit", "-q", "-m", "first")
	first := run("rev-parse", "HEAD")
	write("b.txt", "b\n")
	run("add", "-A")
	run("commit", "-q", "-m", "second")
	second := run("rev-parse", "HEAD")
	repo, err := OpenRepo(root)
	if err != nil {
		t.Fatal(err)
	}

	paths := func(id string) []string {
		c, err := repo.Compare(CompareRequest{Scope: ScopeCommit, Commit: id})
		if err != nil {
			t.Fatal(err)
		}
		files, err := repo.ChangedFiles(c)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, f := range files {
			out = append(out, f.Status+" "+f.Path)
		}
		return out
	}

	if got := paths(first); !reflect.DeepEqual(got, []string{"A a.txt"}) {
		t.Fatalf("root commit files = %v, want [A a.txt]", got)
	}
	if got := paths(second[:7]); !reflect.DeepEqual(got, []string{"A b.txt"}) {
		t.Fatalf("second commit files = %v, want [A b.txt]", got)
	}
}

func TestCompareCommit_givenAnOptionInsteadOfAnID_thenItIsRefused(t *testing.T) {
	repo := &Repo{Root: t.TempDir()}

	_, err := repo.compareCommit("--output=x")

	if err == nil {
		t.Fatal("compareCommit accepted an option as a commit id")
	}
}
