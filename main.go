package main

import (
	"embed"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

//go:embed web
var webFS embed.FS

func main() {
	repoDir := flag.String("repo", ".", "repository to review")
	addr := flag.String("addr", "127.0.0.1:4777", "listen address; must be a loopback address")
	claudeBin := flag.String("claude", "claude", "Claude Code CLI binary")
	ghBin := flag.String("gh", "gh", "GitHub CLI binary, to read the branch's pull request; empty turns GitHub off")
	model := flag.String("model", "opus", "Claude model alias passed to the CLI; empty uses the CLI default")
	base := flag.String("base", "", "base branch for the branch scope (default: origin's default branch)")
	openBrowser := flag.Bool("open", true, "open the browser on start")
	flag.Parse()
	if err := requireLoopback(*addr); err != nil {
		log.Fatal(err)
	}

	repo, err := OpenRepo(*repoDir)
	if err != nil {
		log.Fatal(err)
	}
	if *base != "" {
		repo.DefaultBase = *base
	}
	store, err := OpenStore(filepath.Join(repo.GitDir, "lreview"))
	if err != nil {
		log.Fatal(err)
	}
	listener, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatal(err)
	}
	_, port, _ := net.SplitHostPort(listener.Addr().String())

	hub := NewHub()
	store.onChange = func(branch string, snapshot []byte) { hub.PublishRaw("review", snapshot) }
	index := NewSymbolIndex()
	srv := &Server{
		repo: repo, store: store, hub: hub, index: index, poke: make(chan struct{}, 1),
		hosts: map[string]bool{listener.Addr().String(): true, "localhost:" + port: true},
	}
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatal(err)
	}
	rules := RulesDir(filepath.Join(home, ".claude"))
	srv.claude = &ClaudeRunner{bin: *claudeBin, model: *model, deniedEdits: deniedHookEdits(repo), repo: repo, rules: rules, store: store, hub: hub, onFinish: srv.Poke}
	srv.commit = &Committer{repo: repo, hub: hub, onFinish: srv.Poke}
	if *ghBin != "" {
		if _, err := exec.LookPath(*ghBin); err == nil {
			srv.github = &GitHub{bin: *ghBin, repo: repo}
		} else {
			log.Printf("GitHub is off: %v", err)
		}
	}

	go func() {
		start := time.Now()
		if err := index.Build(repo); err != nil {
			log.Printf("symbol index: %v", err)
		}
		ready, symbols := index.Stats()
		log.Printf("indexed %d symbol names in %s", symbols, time.Since(start).Round(time.Millisecond))
		hub.Publish("index", map[string]any{"ready": ready, "symbols": symbols})
	}()
	go srv.watch()
	go srv.pollGitHub()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	go stopClaudeOnExit(signals, srv.claude)
	srv.relocateThreads(repo.Branch())

	static, _ := fs.Sub(webFS, "web")
	url := "http://" + listener.Addr().String()
	fmt.Printf("lreview listening on %s (repo %s)\n", url, repo.Root)
	if *openBrowser {
		go func() { _ = exec.Command("open", url).Run() }()
	}
	log.Fatal(http.Serve(listener, srv.routes(static)))
}

// requireLoopback refuses addresses off this machine.
func requireLoopback(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("bad -addr %q: %w", addr, err)
	}
	if ip := net.ParseIP(host); host == "localhost" || (ip != nil && ip.IsLoopback()) {
		return nil
	}
	return fmt.Errorf("refusing to listen on %q: lreview must stay on loopback", host)
}

// stopClaudeOnExit stops Claude on Ctrl+C or SIGTERM. Claude has its own process group.
func stopClaudeOnExit(signals <-chan os.Signal, runner *ClaudeRunner) {
	<-signals
	runner.Stop()
	for deadline := time.Now().Add(stopGracePeriod + time.Second); runner.State().Running && time.Now().Before(deadline); {
		time.Sleep(50 * time.Millisecond)
	}
	os.Exit(1)
}
