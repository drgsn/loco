package main

import (
	"reflect"
	"testing"
)

type nameKind struct{ Name, Kind string }

func defsOf(path, src string) []nameKind {
	var out []nameKind
	for _, d := range extractDefs(path, []byte(src)) {
		out = append(out, nameKind{d.Name, d.Kind})
	}
	return out
}

func TestExtractDefs(t *testing.T) {
	cases := []struct {
		name, path, src string
		want            []nameKind
	}{
		{
			name: "given Java, then constructor, generic method and field get their kinds, and statements are skipped",
			path: "A.java",
			src: `public class Calc {
  private final int scale = 2;
  public Calc(int scale) { this.scale = scale; }
  /* public int hidden() {
  } */
  @Override public <T> List<T> wrap(T value) {
    return List.of(value);
  }
  int helper() { return new Calc(1).scale; }
}`,
			want: []nameKind{{"Calc", "class"}, {"scale", "field"}, {"Calc", "constructor"}, {"wrap", "method"}, {"helper", "method"}},
		},
		{
			name: "given Go, then receiver methods, functions, types and top-level vars are found",
			path: "x.go",
			src: `package x

type Server struct{}

var DefaultPort = 80

func (s *Server) guard() {}

func main() {}
`,
			want: []nameKind{{"Server", "class"}, {"DefaultPort", "field"}, {"guard", "method"}, {"main", "method"}},
		},
		{
			name: "given Python, then async methods and module constants are found, and comments are skipped",
			path: "r.py",
			src: `LIMIT: int = 3
# def commented_out():
class Report:
    async def build(self):
        return self == other
`,
			want: []nameKind{{"LIMIT", "field"}, {"Report", "class"}, {"build", "method"}},
		},
		{
			name: "given an unknown extension, then nothing is indexed",
			path: "notes.txt",
			src:  "class Foo:\n",
			want: nil,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := defsOf(c.path, c.src); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("got %+v\nwant %+v", got, c.want)
			}
		})
	}
}
