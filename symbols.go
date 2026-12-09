package main

import (
	"bufio"
	"bytes"
	"os"
	"path"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
)

// Def is one declaration found by the regex indexer.
type Def struct {
	Name   string `json:"name"`
	Path   string `json:"path"`
	Line   int    `json:"line"`
	Kind   string `json:"kind"`
	Indent int    `json:"indent"`
	Text   string `json:"text"`
}

type defRule struct {
	kind string
	re   *regexp.Regexp
}

const (
	maxIndexedBytes = 1 << 20
	javaModifiers   = `(?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp|sealed|non-sealed)\s+)*`
	javaAnnotations = `(?:@[\w.]+(?:\([^)]*\))?\s+)*`
)

func rule(kind, pattern string) defRule { return defRule{kind, regexp.MustCompile(pattern)} }

// rulesByExt finds declarations with regexes, not a parser.
var rulesByExt = map[string][]defRule{
	".java": {
		rule("class", `^\s*`+javaAnnotations+javaModifiers+`(?:class|interface|enum|record|@interface)\s+(?P<name>[A-Za-z_$][\w$]*)`),

		rule("constructor", `^\s*`+javaAnnotations+`(?:public|protected|private)\s+(?P<name>[A-Z][\w$]*)\s*\(`),
		rule("method", `^\s*`+javaAnnotations+javaModifiers+`(?:<[^>]+>\s+)?[\w$.<>\[\]?, ]+?\s+(?P<name>[A-Za-z_$][\w$]*)\s*\(`),
		rule("field", `^\s*(?:(?:public|protected|private|static|final|volatile|transient)\s+)+[\w$.<>\[\]?, ]+?\s+(?P<name>[A-Za-z_$][\w$]*)\s*(?:=|;)`),
	},
	".kt": {
		rule("class", `^\s*(?:\w+\s+)*(?:class|interface|object)\s+(?P<name>\w+)`),
		rule("method", `^\s*(?:\w+\s+)*fun\s+(?:<[^>]+>\s+)?(?:[\w.]+\.)?(?P<name>\w+)\s*\(`),
		rule("field", `^\s*(?:\w+\s+)*(?:val|var)\s+(?P<name>\w+)`),
	},
	".py": {
		rule("class", `^\s*class\s+(?P<name>\w+)`),
		rule("method", `^\s*(?:async\s+)?def\s+(?P<name>\w+)`),
		rule("field", `^(?P<name>[A-Za-z_]\w*)\s*(?::[^=]+)?=[^=]`),
	},
	".go": {
		rule("method", `^func\s+(?:\([^)]*\)\s*)?(?P<name>\w+)`),
		rule("class", `^type\s+(?P<name>\w+)`),
		rule("field", `^(?:var|const)\s+(?P<name>\w+)`),
	},
	".ts":  jsRules,
	".tsx": jsRules, ".js": jsRules, ".jsx": jsRules, ".mjs": jsRules,
	".proto": {
		rule("class", `^\s*(?:message|enum|service)\s+(?P<name>\w+)`),
		rule("method", `^\s*rpc\s+(?P<name>\w+)`),
		rule("field", `^\s*(?:optional\s+|repeated\s+|required\s+)?(?:map<[^>]+>|[\w.]+)\s+(?P<name>\w+)\s*=\s*\d+`),
		rule("constant", `^\s*(?P<name>[A-Z][A-Z0-9_]*)\s*=\s*-?\d+`),
	},
}

var jsRules = []defRule{
	rule("method", `^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+(?P<name>[\w$]+)`),
	rule("class", `^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+(?P<name>[\w$]+)`),
	rule("field", `^\s*(?:export\s+)?(?:const|let|var)\s+(?P<name>[\w$]+)\s*[:=]`),
	rule("method", `^\s+(?:(?:public|private|protected|static|async|readonly|get|set)\s+)*(?P<name>[\w$]+)\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{\s*$`),
}

// A "method" match whose return type is one of these is a statement, not a declaration.
var statementWords = map[string]bool{
	"return": true, "new": true, "throw": true, "else": true, "case": true, "yield": true, "await": true,
	"if": true, "for": true, "while": true, "switch": true, "catch": true, "do": true, "try": true,
	"function": true, "typeof": true, "assert": true, "package": true, "import": true,
}

func extractDefs(filePath string, content []byte) []Def {
	rules := rulesByExt[strings.ToLower(path.Ext(filePath))]
	if rules == nil || len(content) > maxIndexedBytes || isBinary(content) {
		return nil
	}
	var defs []Def
	scanner := bufio.NewScanner(bytes.NewReader(content))
	scanner.Buffer(make([]byte, 64*1024), maxIndexedBytes)
	inBlockComment := false
	for lineNo := 1; scanner.Scan(); lineNo++ {
		line := scanner.Text()
		trimmed := strings.TrimSpace(line)
		if inBlockComment {
			inBlockComment = !strings.Contains(trimmed, "*/")
			continue
		}
		if strings.HasPrefix(trimmed, "/*") {
			inBlockComment = !strings.Contains(trimmed, "*/")
			continue
		}
		if trimmed == "" || strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, "*") || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if d, ok := matchDef(rules, line); ok {
			d.Path, d.Line = filePath, lineNo
			d.Indent = len(line) - len(strings.TrimLeft(line, " \t"))
			d.Text = truncate(trimmed, 200)
			defs = append(defs, d)
		}
	}
	return defs
}

func matchDef(rules []defRule, line string) (Def, bool) {
	for _, r := range rules {
		m := r.re.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		name := m[r.re.SubexpIndex("name")]
		if statementWords[name] || (r.kind == "method" && statementWords[firstWord(line)]) {
			continue
		}
		return Def{Name: name, Kind: r.kind}, true
	}
	return Def{}, false
}

func firstWord(line string) string {
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return ""
	}
	return strings.TrimRight(fields[0], "(")
}

// SymbolIndex maps declaration names to their locations across the repo.
type SymbolIndex struct {
	mu     sync.RWMutex
	byName map[string][]Def
	byPath map[string][]Def
	ready  bool
}

func NewSymbolIndex() *SymbolIndex {
	return &SymbolIndex{byName: map[string][]Def{}, byPath: map[string][]Def{}}
}

// Build indexes every file once. On error the index stays empty.
func (ix *SymbolIndex) Build(repo *Repo) error {
	defer func() {
		ix.mu.Lock()
		ix.ready = true
		ix.mu.Unlock()
	}()
	files, err := repo.AllFiles()
	if err != nil {
		return err
	}
	ix.Reindex(repo, files)
	return nil
}

type fileDefs struct {
	path string
	defs []Def
}

// Reindex refreshes the given files after they change on disk.
func (ix *SymbolIndex) Reindex(repo *Repo, files []string) {
	jobs := make(chan string)
	results := make(chan fileDefs)
	var wg sync.WaitGroup
	for range runtime.NumCPU() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for p := range jobs {
				results <- fileDefs{p, readDefs(repo, p)}
			}
		}()
	}
	go func() {
		for _, p := range files {
			jobs <- p
		}
		close(jobs)
		wg.Wait()
		close(results)
	}()
	for r := range results {
		ix.replace(r.path, r.defs)
	}
}

func readDefs(repo *Repo, p string) []Def {
	if rulesByExt[strings.ToLower(path.Ext(p))] == nil {
		return nil
	}
	abs, err := repo.Abs(p)
	if err != nil {
		return nil
	}
	content, err := os.ReadFile(abs)
	if err != nil {
		return nil
	}
	return extractDefs(p, content)
}

func (ix *SymbolIndex) replace(p string, defs []Def) {
	ix.mu.Lock()
	defer ix.mu.Unlock()
	for _, old := range ix.byPath[p] {
		kept := ix.byName[old.Name][:0]
		for _, d := range ix.byName[old.Name] {
			if d.Path != p {
				kept = append(kept, d)
			}
		}
		if len(kept) == 0 {
			delete(ix.byName, old.Name)
		} else {
			ix.byName[old.Name] = kept
		}
	}
	if len(defs) == 0 {
		delete(ix.byPath, p)
		return
	}
	ix.byPath[p] = defs
	for _, d := range defs {
		ix.byName[d.Name] = append(ix.byName[d.Name], d)
	}
}

func (ix *SymbolIndex) Stats() (ready bool, symbols int) {
	ix.mu.RLock()
	defer ix.mu.RUnlock()
	return ix.ready, len(ix.byName)
}

// Definitions ranks declarations of name by how close they are to the file that asked.
func (ix *SymbolIndex) Definitions(name, from string) []Def {
	ix.mu.RLock()
	defs := append([]Def{}, ix.byName[name]...)
	ix.mu.RUnlock()
	fromDir := path.Dir(from)
	rank := func(d Def) int {
		switch {
		case d.Path == from:
			return 1 << 20
		case path.Dir(d.Path) == fromDir:
			return 1 << 19
		}
		return commonPrefix(d.Path, from)
	}
	sort.SliceStable(defs, func(i, j int) bool {
		ri, rj := rank(defs[i]), rank(defs[j])
		if ri != rj {
			return ri > rj
		}
		return defs[i].Path < defs[j].Path
	})
	return defs
}

// Search returns declarations whose names fuzzy-match q, best first.
func (ix *SymbolIndex) Search(q string, limit int) []Def {
	ix.mu.RLock()
	defer ix.mu.RUnlock()
	type scored struct {
		name  string
		score int
	}
	var hits []scored
	for name := range ix.byName {
		if s, ok := fuzzyScore(q, name); ok {
			hits = append(hits, scored{name, s})
		}
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		if len(hits[i].name) != len(hits[j].name) {
			return len(hits[i].name) < len(hits[j].name)
		}
		return hits[i].name < hits[j].name
	})
	var out []Def
	for _, h := range hits {
		for _, d := range ix.byName[h.name] {
			if d.Kind == "field" && len(out) > limit/2 {
				continue
			}
			out = append(out, d)
			if len(out) >= limit {
				return out
			}
		}
	}
	return out
}

// fuzzyScore matches q as a subsequence of name. Word starts and CamelCase humps score higher.
func fuzzyScore(q, name string) (int, bool) {
	if q == "" {
		return 0, false
	}
	lq, ln := strings.ToLower(q), strings.ToLower(name)
	if lq == ln {
		return 1000, true
	}
	score, qi, prev := 0, 0, -2
	for i := 0; i < len(ln) && qi < len(lq); i++ {
		if ln[i] != lq[qi] {
			continue
		}
		s := 1
		if i == prev+1 {
			s += 3
		}
		if i == 0 {
			s += 8
		} else if c, p := name[i], name[i-1]; (c >= 'A' && c <= 'Z' && p >= 'a' && p <= 'z') || p == '_' {
			s += 5
		}
		score += s
		prev = i
		qi++
	}
	if qi < len(lq) {
		return 0, false
	}
	if strings.HasPrefix(ln, lq) {
		score += 20
	}
	return score, true
}

func commonPrefix(a, b string) int {
	n := 0
	for n < len(a) && n < len(b) && a[n] == b[n] {
		n++
	}
	return n
}

// docComment returns the comment block and annotations right above a declaration line.
func docComment(lines []string, line int) string {
	const maxCommentLines, maxDocstringLines = 20, 15
	var doc []string
	for i := line - 2; i >= 0 && len(doc) < maxCommentLines; i-- {
		t := strings.TrimSpace(lines[i])
		if t == "" || !(strings.HasPrefix(t, "/") || strings.HasPrefix(t, "*") || strings.HasPrefix(t, "#") || strings.HasPrefix(t, "@")) {
			break
		}
		doc = append([]string{t}, doc...)
	}

	first := line
	if first < len(lines) && strings.HasPrefix(strings.TrimSpace(lines[first]), `"""`) {
		for i := first; i < len(lines) && i < first+maxDocstringLines; i++ {
			t := strings.TrimSpace(lines[i])
			doc = append(doc, t)
			opensAndCloses := i == first && strings.Count(t, `"""`) == 2
			closes := i > first && strings.Contains(t, `"""`)
			if opensAndCloses || closes {
				break
			}
		}
	}
	return strings.Join(doc, "\n")
}
