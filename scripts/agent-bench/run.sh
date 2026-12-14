#!/usr/bin/env bash
# エージェントのトークン使用量を測る 1 回分の実行（docs/reports/2026-12-agent-token-efficiency.md）。
#
# usage: scripts/agent-bench/run.sh <run-id> <branch> <task: T1..T4> [extra claude args...]
#   例: scripts/agent-bench/run.sh base-T3-1 exp/bench-base T3 --strict-mcp-config --effort low
#
# - 一時 worktree は ${QTOK_DIR:-$TEMP/qtok}/runs/<run-id> に作る（リポジトリの外）。
#   node_modules はこのリポジトリのものへ junction / symlink を張る。
# - 結果は ${QTOK_DIR}/results/<run-id>/ に result.json・transcript.jsonl・diff.patch・check.txt。
# - 集計: node scripts/agent-bench/summarize.mjs "$QTOK_DIR/results"
# - 後片付け: git worktree remove --force <dir> と、実験用ブランチの削除を忘れない。
set -u
ID=$1; BR=$2; T=$3; shift 3
HERE=$(cd "$(dirname "$0")" && pwd)
R=$(git -C "$HERE" rev-parse --show-toplevel)
Q="${QTOK_DIR:-${TEMP:-/tmp}/qtok}"; W="$Q/runs/$ID"; O="$Q/results/$ID"; mkdir -p "$O"
for i in 1 2 3 4 5 6; do git -C "$R" worktree add -q --detach "$W" "$BR" && break; sleep $((RANDOM % 5 + 1)); done
[ -d "$W/src" ] || exit 1
if command -v cygpath >/dev/null; then
  MSYS_NO_PATHCONV=1 cmd /c mklink /J "$(cygpath -w "$W/node_modules")" "$(cygpath -w "$R/node_modules")" >/dev/null
else
  ln -s "$R/node_modules" "$W/node_modules"
fi
cd "$W"
claude -p "$(cat "$HERE/prompts/$T.txt")" --output-format stream-json --verbose --model sonnet \
  --dangerously-skip-permissions --no-session-persistence "$@" \
  > "$O/transcript.jsonl" 2> "$O/stderr.txt" < /dev/null
grep '"type":"result"' "$O/transcript.jsonl" | tail -1 > "$O/result.json"
git add -A -- . >/dev/null 2>&1; git diff --cached HEAD > "$O/diff.patch"
npm run check > "$O/check.txt" 2>&1; echo $? > "$O/check_rc.txt"
echo "done $ID"
