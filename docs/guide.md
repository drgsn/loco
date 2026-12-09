# loco guide

The full reference. For a quick start, see the [README](../README.md).

## Run the binary directly

```sh
./lreview -repo /path/to/repo   # opens http://127.0.0.1:4777
```

| Flag | Default | Meaning |
|---|---|---|
| `-repo` | `.` | Repository to review |
| `-addr` | `127.0.0.1:4777` | Listen address (loopback only) |
| `-base` | origin's default branch | Base for the "Branch" scope |
| `-claude` | `claude` | Claude Code CLI binary |
| `-gh` | `gh` | GitHub CLI binary, used read-only. Empty turns the GitHub mirror off. |
| `-model` | `opus` | Model alias for the CLI. Empty uses the CLI default. |
| `-open` | `true` | Open the browser on start |

## A review, start to finish

1. Make your changes on a branch. Do not push yet.
2. Start loco (`/local-review`).
3. Pick a scope in the top bar:
   - **Branch**: all commits on the branch plus the working tree, compared with the base. When the branch has an open PR, the base is that PR's base branch.
   - **Uncommitted**: the working tree compared with `HEAD`.
   - **Staged**: the index only.
   - **One commit**: one commit of the branch, compared with its parent. The menu lists the branch's commits, oldest first.
   - **Pull request stack**: another open PR of the branch's stack, compared with its base. The menu lists the stack, top first.
4. Click **Claude review**. Claude reads the diff and posts its findings as inline comments.
5. Read the diff. Click a line number to comment, or drag across line numbers to comment on a range. Mark each file as viewed (`Alt+V` marks it and opens the next one).
6. Walk the open comments with `F2` / `Shift+F2`, or open the **Comments** tab.
7. **Submit review**:
   - **Request changes**: Claude edits the code for each open comment and replies in that comment. Check the new diff, then resolve the comments you accept.
   - **Comment**: sends your summary to Claude. Claude may edit files, as in chat.
   - **Approve**: opens **Commit & push**.
8. In **Commit & push**, edit the message Claude drafted, then send. lreview commits and pushes the branch.

## Chat with Claude

The chat panel talks to Claude in the context of the review: the diff, the open comments, and what you attach.

- Chat can always edit files in the repo. It can run the read commands of **Claude review**, plus `git add`, `commit`, `restore`, `rm`, `mv`, and `gh pr comment`, `review`, `create`, `edit`. It can push only with plain `git push` or `git push -u origin HEAD`. It cannot edit files under `.git`, `.claude/hooks`, `.husky`, `.githooks` or the repo's `core.hooksPath`, nor `.claude/settings.json`, `.claude/settings.local.json`, `.pre-commit-config.yaml` or any lefthook config. lreview tells it to commit, push, or post to GitHub only when you ask.
- Gap: Chat can still edit a script that an existing hook calls, and its own `git commit` and `git push` run your hooks. A prompt injected through a diff or a PR comment can use that to run a command. Read what Chat changed before you let it commit.
- **Claude review** is read-only. It can read files, run `git diff`, `git log`, `git show` and `git status`, and read PRs, issues and runs with `gh pr view`, `diff`, `checks`, `list`, `gh issue view`, `list`, `gh run view`, `list` and `gh repo view`.
- To give Claude context:
  - Select code and press `Mod+I`.
  - Type `@` to mention a file.
  - Paste or attach a screenshot.
  - Click the link button on a comment and paste the link.
- Claude's answers link to `path#Lnn`. Click a link to open that code.

Prompts that work well:

| Goal | Prompt |
|---|---|
| Understand a change | `Explain what changed in @repo.go and why it is safe.` |
| Find risk | `What breaks if the remote is down? Point me to the lines.` |
| Fix one thing | `Rename userId to ownerId in the changed files and keep the tests green.` |
| Comment for you | `Add review comments for every missing error check in this diff.` |
| Add a rule | `Add a rule to ~/.claude/CLAUDE.md under Code Architecture: never put a helper between tests.` |

## Review commit by commit

1. Open the scope menu and pick a commit under **One commit**.
2. The file list and the diffs show only that commit.
3. Use the `<` and `>` buttons next to the scope, or the palette commands "Review Next Commit" and "Review Previous Commit", to go through the commits in order.

- A comment you or Claude leave in a commit stays on that commit, with a `commit abc1234` tag. It does not move when later commits change the file.
- In other scopes, the file shows such comments in a "not shown inline" list above the diff.
- Click the comment in the **Comments** tab to go back to its commit.
- **Claude review** in a commit reads only that commit, with `git show`.
- **Request changes** and **Edit** chat change the work tree, not the commit. Commit the fix on top, or squash it yourself.
- **Commit & push** commits all uncommitted work, whatever commit you look at.

## GitHub comments and stacked PRs

When the branch has an open PR, lreview reads it with `gh`. It never writes to GitHub.

- lreview syncs on start, every 2 minutes while a browser is open, and when the branch changes. The refresh button next to the PR link syncs now.
- The top bar links the PR.
- The stack is every open PR linked by base branch: the PRs below the branch's PR and the PRs on top of it.
- When the branch is in a stack, the stack bar above the editor lists its PRs bottom to top, with the open comments of each. Click a PR, or press `Alt+[` / `Alt+]`, to review the PR below or above. Each PR shows only its own changes.
- The **Branch** scope compares with the PR's base branch, so a stacked PR shows only its own changes. A local base branch wins over `origin/<base>`.
- Review threads of the branch's PR show inline with a `GitHub #n` tag. They follow the code in the work tree, like your own comments.
- Review threads of the other PRs in the stack show in the **Comments** tab, grouped by PR, top of the stack first. Click a thread or a PR heading to open that PR's scope. `F2` walks the comments in the same order.
- A thread GitHub marks outdated stays on the commit it was written on.
- The PR conversation (top-level comments and review verdicts) sits at the top of the **Comments** tab.
- GitHub threads are read-only here. Use **Reply on GitHub** to answer. They do not block **Commit & push**, and **Request changes** does not send them to Claude.
- lreview fetches PR commits that are missing locally from `origin`.
- Limits: the first 100 threads, comments per thread, and reviews per PR.

## Comments

- Comments stay attached to their line when the file changes. A comment whose line is gone moves to "outdated". Comments on a commit do not move.
- The **Comments** tab lists open comments in file order. `F2` / `Shift+F2` jump to the next / previous one.
- The "N open comments" item in the status bar opens the tab.

## Commit & push

- Approve, or the **Commit & push** button in the top bar, opens the dialog.
- Claude (haiku) drafts a one-line message from the diff. Edit it before you send. `Mod+Enter` sends.
- It commits the files of the current scope (Staged commits the index as it is), then runs `git push`. A branch with no upstream gets `git push -u origin HEAD`.
- It refuses while comments are open, on the base branch, on a detached HEAD, or while Claude works.
- Git hooks run as usual. If the push fails, the commit stays local and the dialog shows the git output.

## Rules in ~/.claude

Turn what a review taught you into a rule for every future Claude session.

1. Ask in the chat, for example: `Add a rule to ~/.claude/CLAUDE.md: tests are given-when-then.`
2. Claude proposes the edit as a card with the old and new text.
3. Click **Apply** to write it.

- Claude Code does not let a headless Claude write to `~/.claude`. lreview writes the file, and only when you click Apply.
- Only rule Markdown under `~/.claude/` can change, such as `CLAUDE.md` or files in your own folders. lreview refuses `settings.json`, hook scripts, paths outside the dir, and Markdown in `agents/`, `commands/`, `hooks/`, `plugins/` and `skills/`, because those can run commands.
- The text to replace must appear once in the file. An empty find appends.

## Navigate (IntelliJ keys)

`Mod` is ⌘ on macOS and Ctrl elsewhere.

| Keys | Action |
|---|---|
| Shift Shift | Search everywhere |
| Mod+P / Mod+O / Mod+L | Go to file (`name:line` works) / symbol (CamelHumps) / line |
| Mod+E / Mod+F12 | Recent files / file structure |
| Mod+Click, Mod+B | Go to declaration |
| Alt+F7 | Find usages |
| Mod+[ / Mod+] | Back / forward |
| F7 / Shift+F7 | Next / previous change, across files |
| F2 / Shift+F2 | Next / previous open comment |
| Alt+] / Alt+[ | Upper / lower PR of the stack |
| Alt+V | Toggle viewed and open the next file |
| ? | All shortcuts |

The symbol index uses regular expressions, not a language server. It covers Java, Kotlin, Go, Python, TypeScript/JavaScript and proto.

## Troubleshooting

| Problem | Fix |
|---|---|
| `local-review: command not found` | Add `~/.local/bin` to `PATH`, or link the script into another directory on `PATH`. |
| `/local-review` is not in Claude Code | Check the link `~/.claude/skills/local-review`, then restart Claude Code. |
| "lreview did not build" | Read the compiler errors it prints, or the full `lreview-server.log` in the git dir. Fix the build, then run it again. |
| "lreview did not start" | Read the last lines it prints, or the full `lreview-server.log` in the git dir. |
| Claude does not answer | Run `claude -p hi` in a terminal. If it asks you to log in, log in, then try again. |
| Commit & push is disabled | Read the notice in the dialog: resolve the open comments, or create a branch first. |
| Push fails with an auth error | git cannot ask for a password here. Set up an SSH key or a credential helper, then push again. |

## Develop and test

```sh
go vet ./... && go test ./...

cd e2e
npm install                     # Playwright 1.63.0, uses Chromium 1243
npx playwright install chromium # only if that browser is not cached
LREVIEW_E2E_TMP=/some/tmp npx playwright test
SHOTS=/some/dir LREVIEW_E2E_TMP=/some/tmp npx playwright test screenshots   # design screenshots
```

Each e2e test does the following:
- It builds `e2e/.bin/lreview`.
- It creates a temporary git repo.
- It starts its own server on a free port.
- It uses `e2e/fake-claude.mjs` instead of the real CLI. The fake CLI logs every call, so tests can assert the prompt and the flags.
- It uses `e2e/fake-gh.mjs` instead of the real `gh`. The fake reads PRs from the test's `gh.json` and fails on any command that is not a read.
