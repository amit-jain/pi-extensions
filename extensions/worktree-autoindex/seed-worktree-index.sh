#!/bin/bash
# Seed a git worktree's colgrep index from its main checkout's index, then update incrementally.
# Usage: seed-worktree-index.sh <worktree-path>
# colgrep index dir = <basename>-<xxh3_64("<abs path>|<model>")[:8]> under ~/Library/Application Support/colgrep/indices.
set -euo pipefail
WT="$(cd "$1" && pwd -P)"
COMMON="$(git -C "$WT" rev-parse --path-format=absolute --git-common-dir)"
CW="$(git --git-dir="$COMMON" config core.worktree || true)"   # set for submodules (.git/modules/<name>)
if [ -n "$CW" ]; then MAIN="$(cd "$COMMON" && cd "$CW" && pwd -P)"; else MAIN="$(cd "$COMMON/.." && pwd -P)"; fi
IDX="$HOME/Library/Application Support/colgrep/indices"
MODEL="$(colgrep status "$MAIN" 2>/dev/null | sed -n 's/^Model: *//p' | head -1)"
MODEL="${MODEL:-lightonai/LateOn-Code}"
name() { python3 -c 'import sys,os,xxhash;p,m=sys.argv[1],sys.argv[2];print(os.path.basename(p)+"-"+xxhash.xxh3_64(f"{p}|{m}".encode()).hexdigest()[:8])' "$1" "$MODEL"; }
SRC="$IDX/$(name "$MAIN")"
DST="$IDX/$(name "$WT")"
if [ "$WT" != "$MAIN" ] && [ -f "$SRC/project.json" ] && [ ! -e "$DST" ]; then
  cp -cR "$SRC" "$DST" 2>/dev/null || cp -R "$SRC" "$DST"   # APFS clone when possible
  rm -f "$DST/.lock"
  python3 - "$DST/project.json" "$WT" <<'PY'
import json,os,sys
p,wt=sys.argv[1],sys.argv[2]; d=json.load(open(p))
d.update(project_path=wt, project_name=os.path.basename(wt)); json.dump(d,open(p,"w"),indent=2)
PY
  echo "seeded $DST from $SRC"
fi
exec colgrep init -y "$WT"
