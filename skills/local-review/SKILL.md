---
name: local-review
description: Start lreview, the local code review web app, for the current git repo and open it in the browser. Use when the user says "/local-review", "start local review", "open lreview", or asks to review the current changes locally before pushing. "/local-review stop" stops it.
---

Run `local-review` with the Bash tool. It is on PATH (`~/.local/bin/local-review`).

- Pass the repo the user works in as the last argument. Default: the session's working directory.
- Pass `stop` as the first argument when the user asks to stop it.

The command reuses the lreview that already runs for that worktree; if none runs, it builds lreview and starts it on a free loopback port. Either way it opens the browser and prints the URL.

- Give the user the URL in one line.
- On failure, show the error lines the command prints.
- Do not start or stop lreview any other way. Do not kill it by name.
