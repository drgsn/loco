package main

import (
	"strings"
	"testing"
)

func TestRenderMarkdown_givenRawHTMLAndScriptLinks_thenNothingExecutableIsEmitted(t *testing.T) {
	got := renderMarkdown("<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[click](javascript:alert(1))")

	for _, bad := range []string{"<script", "onerror", "javascript:"} {
		if strings.Contains(got, bad) {
			t.Fatalf("rendered HTML contains %q:\n%s", bad, got)
		}
	}
}

func TestHighlightFile_givenMarkupInCode_thenItIsEscaped(t *testing.T) {
	lines := highlightFile("x.html", "<img src=x onerror=alert(1)>\n")

	if len(lines) != 1 || strings.Contains(lines[0], "<img") {
		t.Fatalf("got %q", lines)
	}
}
