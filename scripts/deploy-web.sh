#!/bin/sh
# 广学 GIS 零停机部署：在服务器上执行
#   sh scripts/deploy-web.sh
#
# 旧流程直接 `pnpm build` 会先 rm -rf dist，正在访问的用户会拿到 500（2026-11-12 踩过）。
# 现在构建到 .build-tmp，再把目录整体换过去；两次 rename 之间只有微秒级空窗，
# 而且失败时旧目录原样保留。

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=${ROOT:-$SCRIPT_DIR/../web}
cd "$ROOT"

echo "[deploy] install deps"
pnpm install --prefer-offline

echo "[deploy] build -> .build-tmp"
rm -rf .build-tmp
GIS_OUT_DIR=.build-tmp pnpm build

if [ ! -f .build-tmp/index.html ]; then
  echo "[deploy] 构建产物缺失 index.html，放弃切换" >&2
  exit 1
fi

echo "[deploy] swap"
rm -rf dist.old
if [ -d dist ]; then mv dist dist.old; fi
mv .build-tmp dist
rm -rf dist.old

echo "[deploy] done: $(du -sh dist | cut -f1)  $(ls dist/assets/*.js | wc -l) js chunks"
