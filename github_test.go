package main

import (
	"fmt"
	"slices"
	"testing"
)

func pr(number int, base, head string) PullRequest {
	return PullRequest{Number: number, BaseRefName: base, HeadRefName: head, HeadRefOid: head + "-oid"}
}

func stackNumbers(stack []PullRequest) (numbers, depths []int) {
	for _, p := range stack {
		numbers = append(numbers, p.Number)
		depths = append(depths, p.Depth)
	}
	return numbers, depths
}

func thread(line, startLine int, comments ...ghComment) ghThread {
	n := ghThread{ID: "T1", Path: "a.go", Line: line, StartLine: startLine, DiffSide: "RIGHT", SubjectType: "LINE"}
	n.Comments.Nodes = comments
	return n
}

func TestBuildStack_givenTheMiddleOfALinearStack_thenItReturnsAllPRsBottomToTop(t *testing.T) {
	prs := []PullRequest{pr(3, "b", "c"), pr(1, "main", "a"), pr(2, "a", "b"), pr(9, "main", "other")}

	own, stack := buildStack(prs, "b")

	numbers, depths := stackNumbers(stack)
	if own == nil || own.Number != 2 || !slices.Equal(numbers, []int{1, 2, 3}) || !slices.Equal(depths, []int{0, 1, 2}) {
		t.Fatalf("own %v, stack %v, depths %v", own, numbers, depths)
	}
}

func TestBuildStack_givenTwoPRsOnTheSameBase_thenEachBranchFollowsItsParent(t *testing.T) {
	prs := []PullRequest{pr(1, "main", "a"), pr(5, "a", "y"), pr(4, "a", "x"), pr(6, "x", "x2")}

	_, stack := buildStack(prs, "a")

	numbers, depths := stackNumbers(stack)
	if !slices.Equal(numbers, []int{1, 4, 6, 5}) || !slices.Equal(depths, []int{0, 1, 2, 1}) {
		t.Fatalf("stack %v, depths %v", numbers, depths)
	}
}

func TestBuildStack_givenNoPRForTheBranch_thenItReturnsNothing(t *testing.T) {
	own, stack := buildStack([]PullRequest{pr(1, "main", "a")}, "b")

	if own != nil || stack != nil {
		t.Fatalf("own %v, stack %v", own, stack)
	}
}

func TestBuildStack_givenTwoPRsBasedOnEachOther_thenItStops(t *testing.T) {
	prs := []PullRequest{pr(1, "b", "a"), pr(2, "a", "b")}

	own, stack := buildStack(prs, "a")

	numbers, _ := stackNumbers(stack)
	if own == nil || own.Number != 1 || !slices.Equal(numbers, []int{2, 1}) {
		t.Fatalf("own %v, stack %v", own, numbers)
	}
}

func TestMirrorThread(t *testing.T) {
	stackPR := PullRequest{Number: 7, HeadRefOid: "head"}
	comment := ghComment{Author: &ghAuthor{Login: "rev"}, Body: "fix", URL: "https://github.com/o/r/pull/7#c1"}
	outdatedComment := comment
	outdatedComment.OriginalCommit = &struct {
		Oid string `json:"oid"`
	}{"old"}
	left := thread(4, 0, comment)
	left.DiffSide = "LEFT"
	file := thread(0, 0, comment)
	file.SubjectType = "FILE"
	outdated := thread(0, 0, outdatedComment)
	outdated.OriginalLine, outdated.OriginalStartLine = 12, 10

	cases := []struct {
		name               string
		n                  ghThread
		ownPR              bool
		wantRef            string
		wantStart, wantEnd int
		wantOutdated       bool
	}{
		{"given a thread on the own PR, then it follows the work tree", thread(5, 3, comment), true, "", 3, 5, false},
		{"given a thread on another PR, then it is pinned to that PR's head", thread(5, 0, comment), false, "head", 5, 5, false},
		{"given a thread on the old side, then it is pinned to the merge base", left, true, "base", 4, 4, false},
		{"given a file comment, then it sits on line 1 of the head", file, true, "head", 1, 1, false},
		{"given an outdated thread, then it is pinned to its original commit", outdated, true, "old", 10, 12, true},
		{"given a start line after the end line, then the range collapses to the end line", thread(5, 9, comment), true, "", 5, 5, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := mirrorThread(stackPR, c.n, c.ownPR, "base")

			if got.Ref != c.wantRef || got.StartLine != c.wantStart || got.EndLine != c.wantEnd || got.Outdated != c.wantOutdated {
				t.Fatalf("ref %q lines %d-%d outdated %v", got.Ref, got.StartLine, got.EndLine, got.Outdated)
			}
			if got.GitHub == nil || got.GitHub.PR != 7 || got.Comments[0].Login != "rev" {
				t.Fatalf("link %v, comment %+v", got.GitHub, got.Comments[0])
			}
		})
	}
}

func TestMirrorThread_givenNoComments_thenItIsSkipped(t *testing.T) {
	if got := mirrorThread(PullRequest{}, thread(1, 0), true, ""); got != nil {
		t.Fatalf("got %+v", got)
	}
}

func TestGitHubComment_givenTheSameURL_thenTheIDIsStable(t *testing.T) {
	c := ghComment{URL: "https://github.com/o/r/pull/7#c1"}

	first, second := githubComment(c), githubComment(c)

	if first.ID != second.ID || first.Login != "ghost" {
		t.Fatalf("ids %q %q, login %q", first.ID, second.ID, first.Login)
	}
}

func TestBuildStack_givenALongerChainThanTheCap_thenItKeepsTheOwnPRAndThePRsJustBelow(t *testing.T) {
	var prs []PullRequest
	for i := 1; i <= maxStackPRs+5; i++ {
		prs = append(prs, pr(i, fmt.Sprint("b", i-1), fmt.Sprint("b", i)))
	}

	own, stack := buildStack(prs, fmt.Sprint("b", maxStackPRs+5))

	if len(stack) != maxStackPRs || own.Number != maxStackPRs+5 || stack[0].Number != 6 || own != &stack[len(stack)-1] {
		t.Fatalf("own %d, %d PRs from #%d", own.Number, len(stack), stack[0].Number)
	}
}

func TestMirrorThread_givenAnOldSideThreadWithoutMergeBase_thenItIsPinnedToThePRBase(t *testing.T) {
	n := thread(4, 0, ghComment{URL: "u"})
	n.DiffSide = "LEFT"

	got := mirrorThread(PullRequest{Number: 7, BaseRefOid: "base-oid"}, n, true, "")

	if got.Side != SideOld || got.Ref != "base-oid" {
		t.Fatalf("side %q ref %q", got.Side, got.Ref)
	}
}
