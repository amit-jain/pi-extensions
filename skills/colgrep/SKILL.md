---
name: colgrep
description: Semantic code search with the colgrep CLI. Use to find code by meaning ("where is auth handled"), to explore an unfamiliar area of a repo, or before reaching for grep/find. Use rg or grep only for exact strings and regexes.
---

# colgrep: semantic code search

`colgrep` finds code by meaning, not just by matching text. Run it through bash and treat it as the first choice for exploring code.

## Commands

```bash
colgrep "<natural-language query>" <path> -k 10        # normal search
colgrep "<query>" <path> -k 25                         # exploring an unfamiliar area (more results)
colgrep -e "<text or regex>" "<semantic query>" <path> # hybrid: text filter + semantic ranking
colgrep -l "<query>" <path>                            # list matching files only
colgrep --json "<query>" <path>                        # machine-readable output
colgrep --include="*.{ts,py}" --exclude-dir=vendor "<query>"   # filter by file type / directory
```

`-e` takes a regex by default; add `-F` for a literal string, `-E` for extended regex, `-w` for whole words.
Run `colgrep --help` for every option.

## Rules

1. Wait for the result. The first query may load the model or update the index, so do not run it in the background.
2. Index the project you actually work in, not a huge parent folder. In a repo with submodules or git worktrees,
   run `colgrep init <path>` for the specific submodule or worktree. A new worktree can be seeded quickly from its
   main checkout's index (see the `worktree-autoindex` extension).
3. For exact strings, symbols or regexes where ranking does not matter, use `rg`. Use file globbing to find files by name.
4. When you delegate code exploration to another agent, tell it to use colgrep the same way.
5. Do not treat semantic hits as proof. Open the file to confirm before relying on a result.
