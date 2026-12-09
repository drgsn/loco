// Each test gets its own git repo and its own lreview server, so tests never share review state.
import { test as base, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const BINARY = path.join(here, '.bin', 'lreview');
const FAKE_CLAUDE = path.join(here, 'fake-claude.mjs');
const FAKE_GH = path.join(here, 'fake-gh.mjs');
const TMP_ROOT = process.env.LREVIEW_E2E_TMP || os.tmpdir();

const CALCULATOR_MAIN = `package demo;

/** Simple arithmetic for the demo app. */
public class Calculator {
  private final int scale;

  public Calculator(int scale) {
    this.scale = scale;
  }

  /** Adds two numbers. */
  public int add(int a, int b) {
    return a + b;
  }
${Array.from({ length: 30 }, (_, i) => `
  public int constant${i}() {
    return ${i};
  }`).join('\n')}
}
`;

const CALCULATOR_FEATURE = CALCULATOR_MAIN
  .replace('    return a + b;\n', '    return scaled(a - b);\n')
  .replace('  public int constant29() {', `  /** Multiplies a value by the scale. */
  int scaled(int value) {
    return value * scale;
  }

  public int constant29() {`);

const APP = `package demo;

public class App {
  public static void main(String[] args) {
    Calculator calculator = new Calculator(2);
    System.out.println(calculator.add(1, 2));
  }
}
`;

const GO_MAIN = `package main

import "fmt"

func greet(name string) string {
\treturn "hello " + name
}

func main() {
\tfmt.Println(greet("world"))
}
`;

const PY_REPORT = `"""Prints a short report."""


class Report:
    def __init__(self, title):
        self.title = title

    def render(self):
        return f"# {self.title}"


def build_report(title):
    return Report(title).render()
`;

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

const GIT_IDENTITY = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' };

export function git(root, ...args) {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd: root,
    env: { ...process.env, ...GIT_IDENTITY },
    stdio: 'pipe',
  });
}

// makeRepo builds main plus a feature branch with Java, Go, and Python changes and one untracked file.
export function makeRepo(root) {
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'src/main/java/demo/Calculator.java', CALCULATOR_MAIN);
  write(root, 'src/main/java/demo/App.java', APP);
  write(root, 'cmd/main.go', GO_MAIN);
  write(root, 'README.md', '# demo\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial');
  git(root, 'checkout', '-q', '-b', 'feature/scaled-add');
  write(root, 'src/main/java/demo/Calculator.java', CALCULATOR_FEATURE);
  write(root, 'cmd/main.go', GO_MAIN.replace('"hello " + name', '"hello, " + name + "!"'));
  write(root, 'tools/report.py', PY_REPORT);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'scaled add');
  write(root, 'notes/todo.md', '# Todo\n\n- check `Calculator.add`\n');
}

// The server gets its own HOME, so tests never touch the real ~/.claude or the global git config.
function startServer(repo, claudeLog, home, ghFixture) {
  return new Promise((resolve, reject) => {
    const proc = spawn(BINARY, ['-repo', repo, '-addr', '127.0.0.1:0', '-open=false', '-claude', FAKE_CLAUDE, '-gh', FAKE_GH], {
      env: { ...process.env, ...GIT_IDENTITY, HOME: home, FAKE_CLAUDE_LOG: claudeLog, FAKE_GH_FIXTURE: ghFixture },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const onData = (chunk) => {
      output += chunk;
      const match = output.match(/listening on (http:\/\/\S+)/);
      if (match) resolve({ proc, url: match[1] });
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', (chunk) => { output += chunk; });
    proc.on('error', reject);
    proc.on('exit', (code) => reject(new Error(`lreview exited ${code}: ${output}`)));
  });
}

export const test = base.extend({
  app: async ({ page }, use) => {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'lreview-e2e-'));
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    makeRepo(repo);
    const claudeLog = path.join(dir, 'claude.jsonl');
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const ghFixture = path.join(dir, 'gh.json');
    const { proc, url } = await startServer(repo, claudeLog, home, ghFixture);
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
    const claudeCalls = () => (fs.existsSync(claudeLog)
      ? fs.readFileSync(claudeLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      : []);
    await use({ url, repo, dir, home, errors, claudeCalls, ghFixture, read: (file) => fs.readFileSync(path.join(repo, file), 'utf8') });
    // Stopping the server breaks the page's event stream, so check errors seen before the stop.
    const browserErrors = [...errors];
    proc.removeAllListeners('exit');
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise((resolve) => { proc.once('exit', resolve); proc.kill(); });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    expect(browserErrors, 'browser errors').toEqual([]);
  },
});

export { expect };
export const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
