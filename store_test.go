package main

import "testing"

func TestRelocate(t *testing.T) {
	lines := []string{"a", "anchor", "b", "c", "anchor", "d"}
	cases := []struct {
		name    string
		endLine int
		anchor  string
		want    int
	}{
		{"given the anchor on its old line, then the line stays", 5, "anchor", 5},
		{"given the anchor moved up by one, then it follows", 3, "b", 3},
		{"given two copies, then the nearest copy wins", 4, "anchor", 5},
		{"given two copies at equal distance, then the upper copy wins", 3, "c", 4},
		{"given the anchor is gone, then it returns 0", 2, "missing", 0},
		{"given an old line past the end, then it still finds the anchor", 9, "d", 6},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := relocate(lines, c.endLine, c.anchor); got != c.want {
				t.Fatalf("relocate(%d, %q) = %d, want %d", c.endLine, c.anchor, got, c.want)
			}
		})
	}
}

func TestRelocate_givenAnchorOutsideWindow_thenItIsGone(t *testing.T) {
	lines := make([]string, relocateWindow+2)
	lines[len(lines)-1] = "far"

	if got := relocate(lines, 1, "far"); got != 0 {
		t.Fatalf("got %d, want 0", got)
	}
}
