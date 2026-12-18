---
name: feature-worktree
description: Create a git worktree for a new feature, bug or ticket branch, and (if colgrep is installed) seed its semantic search index from the main checkout. Use whenever starting new feature, bug, ticket or PR work in a git repo, instead of checking out the branch in the repo's main working copy.
---

## Purpose

The main checkout stays on its default branch. Each piece of work happens in its own git worktree under
`<repo>/.worktrees/<branch>/`, so work in progress never mixes and the main copy stays clean.

## Inputs

- `repo`: path of the git repository
- `branch`: name for the new branch (for example `TICKET-123-fix-thing`)
- `base` (optional): ref to create `branch` from if it does not exist yet. Defaults to the repo's default branch (`origin/<default>`).

## Steps

1. `cd <repo> && git fetch origin`
2. If `base` was not given, find the default branch: `git remote show origin | sed -n '/HEAD branch/s/.*: //p'`
3. Make sure `.worktrees/` is in `<repo>/.gitignore` (add it if missing).
4. Create the worktree:
   - Branch exists neither locally nor on `origin`:
     `git worktree add -b <branch> .worktrees/<branch> origin/<base-or-default>`
   - Branch exists on `origin` but not locally:
     `git worktree add -b <branch> .worktrees/<branch> origin/<branch>`
   - Branch exists locally and is not checked out anywhere:
     `git worktree add .worktrees/<branch> <branch>`
   - Branch is checked out in the main working copy: switch the main copy to its default branch first
     (`git checkout <default> && git pull --ff-only`), then add the worktree.
5. Optional, needs `colgrep` and the `worktree-autoindex` extension: build the new worktree's search index from the main
   checkout's index (copy plus incremental update, seconds instead of minutes):
   `~/.pi/agent/extensions/worktree-autoindex/seed-worktree-index.sh <repo>/.worktrees/<branch>`
   (The extension also runs this automatically after any `git worktree add` made through the bash tool.)
6. Do the work inside `<repo>/.worktrees/<branch>/`, not inside `<repo>/`.

## Gotchas

- If the repository has submodules, initialise them in the new worktree: `git submodule update --init --recursive`.
- A branch name can resolve to a stale local branch instead of the remote's commit. Check out the exact SHA when in doubt.

## Cleanup

When the branch is merged or abandoned:
```
cd <repo>
git worktree remove .worktrees/<branch>
colgrep clear .worktrees/<branch>   # only if you used colgrep
```
