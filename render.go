package main

import (
	"bytes"
	"html"
	"path/filepath"
	"strings"

	"github.com/alecthomas/chroma/v2"
	"github.com/alecthomas/chroma/v2/lexers"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/renderer"
	"github.com/yuin/goldmark/util"
)

// highlightFile returns one HTML string per source line.
func highlightFile(path, src string) []string {
	lexer := lexers.Match(filepath.Base(path))
	if lexer == nil {
		lexer = lexers.Analyse(src)
	}
	return highlight(lexer, src)
}

func highlight(lexer chroma.Lexer, src string) []string {
	want := len(splitLines(src))
	if lexer == nil {
		lexer = lexers.Fallback
	}
	tokens, err := chroma.Coalesce(lexer).Tokenise(nil, src)
	if err != nil {
		return plainLines(src)
	}
	lines := make([]string, 0, want)
	var b strings.Builder
	for tok := tokens(); tok != chroma.EOF; tok = tokens() {
		class := tokenClass(tok.Type)
		for i, part := range strings.Split(tok.Value, "\n") {
			if i > 0 {
				lines = append(lines, b.String())
				b.Reset()
			}
			writeToken(&b, class, part)
		}
	}
	lines = append(lines, b.String())

	for len(lines) < want {
		lines = append(lines, "")
	}
	return lines[:want]
}

func plainLines(src string) []string {
	lines := splitLines(src)
	for i, l := range lines {
		lines[i] = html.EscapeString(l)
	}
	return lines
}

func writeToken(b *strings.Builder, class, text string) {
	if text == "" {
		return
	}
	text = strings.TrimSuffix(text, "\r")
	if class == "" {
		b.WriteString(html.EscapeString(text))
		return
	}
	b.WriteString(`<span class="`)
	b.WriteString(class)
	b.WriteString(`">`)
	b.WriteString(html.EscapeString(text))
	b.WriteString(`</span>`)
}

// tokenClass maps chroma tokens to short CSS classes. Class "i" marks a navigable identifier.
func tokenClass(t chroma.TokenType) string {
	switch {
	case t == chroma.KeywordType:
		return "t"
	case t.InCategory(chroma.Keyword):
		return "k"
	case t == chroma.NameFunction || t == chroma.NameFunctionMagic:
		return "f i"
	case t == chroma.NameClass:
		return "c i"
	case t == chroma.NameDecorator:
		return "d"
	case t == chroma.NameBuiltin || t == chroma.NameBuiltinPseudo:
		return "b"
	case t == chroma.NameConstant:
		return "cn i"
	case t == chroma.NameNamespace || t == chroma.NameTag:
		return "ns"
	case t == chroma.NameAttribute || t == chroma.NameProperty:
		return "a i"
	case t.InCategory(chroma.Name):
		return "i"
	case t.InSubCategory(chroma.LiteralString):
		return "s"
	case t.InSubCategory(chroma.LiteralNumber):
		return "m"
	case t.InCategory(chroma.Comment):
		return "cm"
	case t.InCategory(chroma.Operator):
		return "o"
	}
	return ""
}

var markdown = goldmark.New(
	goldmark.WithExtensions(extension.GFM),
	goldmark.WithRendererOptions(renderer.WithNodeRenderers(util.Prioritized(codeBlockRenderer{}, 100))),
)

// renderMarkdown renders untrusted markdown. Raw HTML and javascript: links stay escaped.
func renderMarkdown(src string) string {
	var b bytes.Buffer
	if err := markdown.Convert([]byte(src), &b); err != nil {
		return "<p>" + html.EscapeString(src) + "</p>"
	}
	return b.String()
}

type codeBlockRenderer struct{}

func (codeBlockRenderer) RegisterFuncs(reg renderer.NodeRendererFuncRegisterer) {
	reg.Register(ast.KindFencedCodeBlock, renderFencedCode)
}

func renderFencedCode(w util.BufWriter, src []byte, n ast.Node, entering bool) (ast.WalkStatus, error) {
	if !entering {
		return ast.WalkContinue, nil
	}
	block := n.(*ast.FencedCodeBlock)
	var code strings.Builder
	for i := 0; i < block.Lines().Len(); i++ {
		seg := block.Lines().At(i)
		code.Write(seg.Value(src))
	}
	var lexer chroma.Lexer
	if lang := string(block.Language(src)); lang != "" {
		lexer = lexers.Get(lang)
	}
	_, _ = w.WriteString(`<pre class="code-block"><code>`)
	_, _ = w.WriteString(strings.Join(highlight(lexer, code.String()), "\n"))
	_, _ = w.WriteString("</code></pre>\n")
	return ast.WalkSkipChildren, nil
}
