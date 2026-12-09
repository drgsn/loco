# loco

**Review your own code before you push it, with Claude as a second reviewer.**

loco is a local web app that shows your uncommitted or unpushed changes as a pull request page. You read the diff, leave comments, and Claude Code reviews it with you: it finds problems, answers questions about the code, fixes what you comment on, and writes the commit message. Everything runs on your machine.

![Reviewing a diff with a comment and the Claude chat](docs/screenshots/light-review.png)

## What you can do

- **Review before you push.** See the whole branch, only the uncommitted work, only the staged files, or one commit at a time.
- **Let Claude review.** One click, and Claude leaves inline comments on the diff.
- **Comment and let Claude fix it.** Leave comments, choose **Request changes**, and Claude edits the code and replies in each comment.
- **Ask about the code.** Chat with Claude about the diff. Mention files with `@`, attach screenshots, and click links in the answer to jump to the code.
- **Move around like in an IDE.** Search everywhere, go to declaration, find usages, and other IntelliJ-style shortcuts.
- **Commit and push.** Claude drafts the commit message. You edit it and push from the same page.
- **See GitHub comments too.** If the branch has an open PR, its review threads and the other PRs in its stack show up read-only.

| Split diff and find usages | Search everywhere | Submit a review |
|---|---|---|
| ![Split diff with usages](docs/screenshots/dark-split-usages.png) | ![Search everywhere](docs/screenshots/light-search.png) | ![Submit review dialog](docs/screenshots/light-submit.png) |

## Requirements

- macOS. On Linux, run `lreview -open=false` and open the printed URL yourself.
- [Go](https://go.dev/dl/) 1.25 or newer, and git.
- [Claude Code](https://docs.claude.com/en/docs/claude-code), logged in. Run `claude` once in a terminal to check.
- Optional: the [GitHub CLI](https://cli.github.com/) `gh`, to show PR comments.

## Install

```sh
git clone https://github.com/drgsn/loco.git ~/loco
cd ~/loco
go build -o lreview .

# Put the launcher on your PATH. Keep the clone where it is.
mkdir -p ~/.local/bin
ln -s "$PWD/local-review" ~/.local/bin/local-review

# Optional: start loco from Claude Code with /local-review
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/local-review" ~/.claude/skills/local-review
```

To update, run `git pull`. The launcher rebuilds the app each time it starts it.

## Use

In the repo you want to review:

```sh
local-review         # start, or reopen, and open the browser
local-review stop    # stop it
```

Or type `/local-review` in a Claude Code session.

Then:

1. Pick what to review in the top bar: **Branch**, **Uncommitted**, **Staged**, or one commit.
2. Click **Claude review** to get Claude's comments, and read the diff yourself.
3. Click a line number to comment. Press `F2` to go to the next open comment.
4. Click **Submit review**:
   - **Request changes**: Claude fixes the code for each open comment.
   - **Comment**: sends your summary to Claude.
   - **Approve**: commit and push.

Press `?` in the app to see all keyboard shortcuts.

Each repo or worktree gets its own server on a free port.

## Privacy and safety

- The server listens on `127.0.0.1` only.
- Review data stays inside the repo's `.git` folder. Nothing is written to your working tree.
- Claude runs through your own `claude` CLI, with your login and settings.
- **Claude review** is read-only. Chat can edit files and run a fixed set of `git` and `gh` commands, but it cannot force push, merge, or change auth. Read what Chat changed before you commit. See [the guide](docs/guide.md#chat-with-claude) for the exact limits.

## Learn more

[docs/guide.md](docs/guide.md) covers every feature, the command-line flags, stacked PRs, troubleshooting, and how to run the tests.

## License

[MIT](LICENSE)
