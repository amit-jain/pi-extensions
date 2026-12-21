# pi-extensions

Small, local-first extensions for the [Pi](https://pi.dev) coding agent. Each is a single TypeScript file you drop into
`~/.pi/agent/extensions/`, then run `/reload`. Nothing here calls a service other than the model provider(s) you already use.

| Extension | What it does |
|---|---|
| `local-learning.ts` | Remembers preferences and corrections. Memories live only in `~/.pi/agent/local-learning/` (owner-only files). Lessons inferred from a conversation need your approval. Commands: `/remember`, `/learn`, `/memories`, `/forget`, `/autolearn`. |
| `model-router.ts` | A virtual model `router/auto` that sends simple turns to a cheap model and coding/planning turns to a stronger one. Heuristics only, logs decisions (no prompt text) to `~/.pi/agent/model-router.log`. Configure in `~/.pi/agent/model-router.json` (see `examples/`). |
| `model-critic.ts` | `/critic [focus]` has a second model review your uncommitted changes (`git diff HEAD`) and posts the findings into the conversation. Obvious secret lines are redacted first. |
| `precompact.ts` | Starts summarising the conversation in the background at 70% of the compaction threshold, reusing the conversation's prompt cache, so real compaction finds the summary ready. Newer messages are kept verbatim. `/precompact on\|off\|status`. |
| `skill-index.ts` | For models with a small context window, replaces the full skills list in the system prompt with a short index and a `load_skill` tool. `/skillindex on\|off`. |
| `job-wait.ts` | `job_start` / `job_wait` run long commands in the background and return before the provider's prompt-cache lifetime ends. |
| `cow-checkpoint.ts` | Lightweight undo for file changes. Before each `write`/`edit`, snapshots the file once per turn (instant copy-on-write clone on macOS/APFS, plain copy elsewhere) and records `git stash create` before shell commands. Commands: `/cow`, `/cow-diff [id]`, `/cow-undo [id]`, `/cow-clear`. Snapshots are full copies of edited files under `~/.pi/agent/cow-checkpoints/` (owner-only permissions, kept 60 days). Files that usually hold secrets (`.env*`, `*.pem`, `*.key`, SSH keys, `credentials`, `.npmrc`, `auth.json` and similar) are never copied, so they cannot be undone; other sensitive files with ordinary names would still be copied. Shell-command changes are not restored automatically, only diffable against the recorded git ref. |
| `worktree-autoindex/` | After `git worktree add`, seeds that worktree's `colgrep` index from the main checkout's index. Needs `colgrep`, `python3` and the `xxhash` Python package. It relies on colgrep's current index-folder naming, which is undocumented. |
| `herdr-tab-rename.ts` | Names the current [Herdr](https://herdr.dev) tab after the Pi session name — once, when the session starts already named (resume/startup) or when renamed via `/name`. Event-driven; nothing polls or rewrites the label otherwise. Sessions without a name leave the tab alone. No-op outside Herdr; set `HERDR_TAB_RENAME=0` to disable. Pairs with `herdr integration install pi`. |

Skills (in `skills/`):
- `feature-worktree`: start each feature or bug in its own git worktree.
- `colgrep`: how and when to use `colgrep` for semantic code search (short, original text; not LightOn's own skill).

## Install

```sh
cp extensions/*.ts ~/.pi/agent/extensions/
cp -R extensions/worktree-autoindex ~/.pi/agent/extensions/
cp -R skills/feature-worktree skills/colgrep ~/.pi/agent/skills/
```

Then `/reload` in Pi. To use the router, optionally copy `examples/model-router.json` to `~/.pi/agent/model-router.json`,
edit it, and pick `router/auto` in `/model`.

## Notes

- Models named in the files (`github-copilot` / `claude-*` / `gemini-*`) are examples. Edit the constants at the top of
  `model-critic.ts` and `precompact.ts`, and the config for the router, to match the models you have.
- Extensions run with your full permissions. Read them before installing.
- Tested only on Pi 1.8.0 in short runs. Provided as is.

## License

MIT
