#!/usr/bin/env bash
# 通用会话归档工具：把"又大又闲置"的死会话移到归档目录（可逆，不删除）。
#
# 规则（均可通过环境变量调）：
#   MIN_MB   = 64    体积阈值（MB），小于此不碰
#   MIN_DAYS = 14    闲置天数阈值，最近 MIN_DAYS 天内修改过的不碰
#   ACTIVE   = 空格分隔的活跃会话ID（正在运行的 sidecar），永不归档；脚本也会自动探测
#   DATA     = IISHOWS profile 的 data 目录
#   APPLY    = 设为 1 才真正移动；默认 dry-run 只打印
#
# 用法：
#   bash tools/archive-stale-sessions.sh            # 预览
#   APPLY=1 bash tools/archive-stale-sessions.sh    # 执行移动
set -euo pipefail

MIN_MB="${MIN_MB:-64}"
MIN_DAYS="${MIN_DAYS:-14}"
DATA="${DATA:-$HOME/AppData/Roaming/Helix/profiles/IISHOWS/data}"
APPLY="${APPLY:-0}"
ARCHIVE="$DATA/cc-haha/archived-sessions/$(date +%Y%m%d-%H%M%S)"

# 自动探测当前活跃会话（正在跑的 sidecar resume 的会话）
ACTIVE_DETECTED="$(wmic process where "name='claude-sidecar-x86_64-pc-windows-msvc.exe'" get CommandLine /format:list 2>/dev/null \
  | grep -oE 'resume [0-9a-f-]{36}' | awk '{print $2}' | sort -u | tr '\n' ' ' || true)"
ACTIVE_ALL=" ${ACTIVE:-} ${ACTIVE_DETECTED} "

now=$(date +%s)
min_bytes=$((MIN_MB * 1024 * 1024))
min_age_s=$((MIN_DAYS * 24 * 3600))

echo "规则: 大小 >= ${MIN_MB}MB 且 闲置 >= ${MIN_DAYS} 天 且 非活跃"
echo "数据目录: $DATA"
[ "$APPLY" = "1" ] && echo "模式: 执行移动 -> $ARCHIVE" || echo "模式: 预览(dry-run)，APPLY=1 才移动"
echo "活跃会话(跳过):$ACTIVE_ALL"
echo "------------------------------------------------------------"

total_moved=0
total_bytes=0
cd "$DATA/projects" 2>/dev/null || { echo "找不到 $DATA/projects"; exit 1; }

# 用 bash glob 枚举 depth-2 的 *.jsonl，不 spawn 外部 find/subprocess（避免子进程句柄问题）
shopt -s nullglob
for f in */*.jsonl; do
  case "$f" in */subagents/*) continue;; esac
  size=$(stat -c%s "$f" 2>/dev/null || echo 0)
  [ "$size" -lt "$min_bytes" ] && continue
  mtime=$(stat -c%Y "$f" 2>/dev/null || echo "$now")
  age=$((now - mtime))
  [ "$age" -lt "$min_age_s" ] && continue
  sid=$(basename "$f" .jsonl)
  case "$ACTIVE_ALL" in *" $sid "*) echo "跳过(活跃): $sid"; continue;; esac
  mb=$((size / 1024 / 1024)); days=$((age / 86400))
  echo "归档: $(echo "$f" | sed 's#^\./##')  ${mb}MB  闲置${days}天"
  total_moved=$((total_moved + 1)); total_bytes=$((total_bytes + size))
  if [ "$APPLY" = "1" ]; then
    # 保留 projects/<dir>/ 结构，便于原样移回
    rel="${f#./}"
    mkdir -p "$ARCHIVE/$(dirname "$rel")"
    mv "$f" "$ARCHIVE/$rel"
    # 一并移走该会话的 file-history（若有），避免残留占盘
    fh="$DATA/file-history/$sid"
    [ -d "$fh" ] && { mkdir -p "$ARCHIVE/file-history"; mv "$fh" "$ARCHIVE/file-history/" || true; }
  fi
done

echo "------------------------------------------------------------"
if [ "$APPLY" = "1" ]; then
  echo "已归档 $total_moved 个会话, 共 $((total_bytes/1024/1024)) MB"
  echo "归档位置(可移回): $ARCHIVE"
else
  echo "将归档 $total_moved 个会话, 共 $((total_bytes/1024/1024)) MB (dry-run)"
fi
