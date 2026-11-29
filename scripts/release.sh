#!/usr/bin/env bash
# 发布新版本（macOS / Linux）：改版本号 → 提交并推送到 main → 启动 GitHub Actions 的 release 工作流，
# 在 Windows 和 macOS 机器上分别打包、测试，两边都通过后一起放进 GitHub Release v<版本>。
# 已安装的应用会从这个 Release 自动更新。
#
#   scripts/release.sh 1.3.1
#   scripts/release.sh patch                 # 1.3.0 -> 1.3.1
#   scripts/release.sh minor "新功能：……"     # 第二个参数是发布说明
#
# 需要：git 工作区干净、在 main 分支、Node.js（npm）、gh 已登录（gh auth login）。
# GitHub 登录由 gh 自己处理，本脚本不读取、不保存任何 token。
set -euo pipefail
version="${1:?用法：scripts/release.sh <版本号|patch|minor|major> [发布说明]}"
notes="${2:-}"
repo="WenzhuoFAN/claude-studio"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

[ -z "$(git status --porcelain)" ] || { echo "git 工作区有未提交的改动，先提交或撤销再发布。" >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || { echo "请在 main 分支上发布。" >&2; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "gh 没有登录：先运行 gh auth login" >&2; exit 1; }
git pull --ff-only origin main

# 1) 版本号（只改 apps/desktop/package.json 和 package-lock.json；tag 由 Release 创建）
(cd apps/desktop && npm version "$version" --no-git-tag-version >/dev/null)
v=$(node -p "require('./apps/desktop/package.json').version")
echo "版本 v$v"

# 2) 提交并推送
git commit -q -am "Release v$v"
git push origin main

# 3) 两边一起打包并发布
gh workflow run release.yml --repo "$repo" --ref main -f "version=$v" -f "notes=$notes"
sleep 5
echo "正在 GitHub Actions 上打包 Windows 和 Mac（约 15–25 分钟）："
gh run list --repo "$repo" --workflow release.yml --limit 1 --json url --jq '.[0].url'
echo "完成后：https://github.com/$repo/releases/tag/v$v"
