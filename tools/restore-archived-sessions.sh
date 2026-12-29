#!/usr/bin/env bash
# 恢复被 archive-stale-sessions.sh 归档的会话（原样移回 projects/ 和 file-history/）。
#
# 归档目录结构（archive 脚本创建）：
#   archived-sessions/<时间戳>/<projectDir>/<sessionId>.jsonl
#   archived-sessions/<时间戳>/file-history/<sessionId>/
#
# 用法：
#   bash tools/restore-archived-sessions.sh                 # 列出所有归档批次
#   bash tools/restore-archived-sessions.sh <时间戳>        # 预览恢复该批次(dry-run)
#   APPLY=1 bash tools/restore-archived-sessions.sh <时间戳> # 真正恢复
#   bash tools/restore-archived-sessions.sh <时间戳> <sessionId前缀>  # 只恢复某会话
set -euo pipefail
DATA="${DATA:-$HOME/AppData/Roaming/Helix/profiles/IISHOWS/data}"
ARCHIVE_ROOT="$DATA/cc-haha/archived-sessions"
APPLY="${APPLY:-0}"

if [ ! -d "$ARCHIVE_ROOT" ] || [ -z "$(ls -A "$ARCHIVE_ROOT" 2>/dev/null)" ]; then
  echo "没有已归档的会话（$ARCHIVE_ROOT 不存在或为空）"; exit 0
fi

if [ $# -eq 0 ]; then
  echo "可恢复的归档批次："
  for b in "$ARCHIVE_ROOT"/*/; do
    [ -d "$b" ] || continue
    # Count and size only the transcript files, never descend into file-history:
    # a single archived session can carry tens of thousands of backup files, so a
    # recursive stat/du would stall for these directories.
    n=0; mb=0
    # 用 bash glob 枚举 depth-2 的 *.jsonl，不 spawn 外部 find/subprocess
    shopt -s nullglob
    for f in "$b"/*/*.jsonl; do
      case "$f" in */file-history/*) continue;; esac
      n=$((n + 1))
      sz=$(stat -c%s "$f" 2>/dev/null || echo 0)
      mb=$((mb + sz / 1024 / 1024))
    done
    echo "  $(basename "$b")  ${n}个会话  ${mb}MB(transcript)"
  done
  echo ""
  echo "恢复某批次: APPLY=1 bash tools/restore-archived-sessions.sh <时间戳>"
  exit 0
fi

BATCH="$ARCHIVE_ROOT/$1"
FILTER="${2:-}"
[ -d "$BATCH" ] || { echo "找不到批次: $BATCH"; exit 1; }
echo "批次: $BATCH"
[ "$APPLY" = "1" ] && echo "模式: 真正恢复" || echo "模式: 预览(dry-run)，APPLY=1 才恢复"
echo "------------------------------------------------------------"

restored=0
# 用 bash glob 枚举 depth-2 的 *.jsonl，不 spawn 外部 find/subprocess
shopt -s nullglob
for f in "$BATCH"/*/*.jsonl; do
  rel="${f#$BATCH/}"
  case "$rel" in file-history/*) continue;; esac   # file-history 单独处理
  sid=$(basename "$f" .jsonl)
  [ -n "$FILTER" ] && case "$sid" in *"$FILTER"*) ;; *) continue;; esac
  dest="$DATA/projects/$rel"
  echo "恢复: $rel -> projects/$rel"
  restored=$((restored+1))
  if [ "$APPLY" = "1" ]; then
    mkdir -p "$(dirname "$dest")"
    mv "$f" "$dest"
  fi
done

# file-history：仅在真正恢复时，把整批里存在的对应目录移回
if [ "$APPLY" = "1" ] && [ -d "$BATCH/file-history" ]; then
  for d in "$BATCH/file-history"/*/; do
    [ -d "$d" ] || continue
    sid=$(basename "$d")
    [ -n "$FILTER" ] && case "$sid" in *"$FILTER"*) ;; *) continue;; esac
    mkdir -p "$DATA/file-history"
    mv "$d" "$DATA/file-history/" 2>/dev/null && echo "恢复 file-history: $sid" || true
  done
fi

echo "------------------------------------------------------------"
[ "$APPLY" = "1" ] && echo "已恢复 $restored 个会话" || echo "将恢复 $restored 个会话 (dry-run)"
