#!/bin/bash
# PostToolUse hook (Bash, if: "Bash(git worktree add *)"): auto-indexes any
# newly created git worktree with colgrep. Reads the Bash tool's command
# string on stdin (already extracted via `jq -r '.tool_input.command'`).
#
# The hook always runs with cwd = project root, regardless of where the
# actual command ran, and the command may be multi-line, &&/;-chained, or
# wrapped in a subshell — so we track any `cd` the command performed before
# its `worktree add` line to resolve relative paths correctly.
set -f

cmd="$(cat)"
# Normalize && / ; / newlines into one-statement-per-line.
lines="$(printf '%s\n' "$cmd" | sed 's/&&/\n/g; s/;/\n/g')"

cwd="$(pwd)"
worktree_line=""
while IFS= read -r line; do
  trimmed="$(printf '%s' "$line" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//; s/^(*//; s/)*$//')"
  case "$trimmed" in
    cd\ *)
      target="${trimmed#cd }"
      target="$(printf '%s' "$target" | tr -d '"'"'"'')"
      case "$target" in
        /*) cwd="$target" ;;
        *) cwd="$cwd/$target" ;;
      esac
      cwd="$(cd "$cwd" 2>/dev/null && pwd)"
      [ -z "$cwd" ] && break
      ;;
    *worktree\ add*)
      worktree_line="$trimmed"
      break
      ;;
  esac
done <<EOF
$lines
EOF

[ -z "$worktree_line" ] && exit 0

path=$(printf '%s' "$worktree_line" | awk '{
  for (i=1;i<=NF;i++) if ($i=="add") { s=i+1; break }
  for (i=s;i<=NF;i++) { if ($i !~ /^-/) { print $i; exit } }
}')
[ -z "$path" ] && exit 0

case "$path" in
  /*) resolved="$path" ;;
  *) resolved="$cwd/$path" ;;
esac
resolved="$(cd "$resolved" 2>/dev/null && pwd)"

if [ -n "$resolved" ] && [ -d "$resolved" ]; then
  nohup "$(dirname "$0")/seed-worktree-index.sh" "$resolved" >/tmp/colgrep-autoindex.log 2>&1 &
fi
