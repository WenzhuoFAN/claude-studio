<#
.SYNOPSIS
  发布新版本：改版本号 → 提交并推送 → GitHub Actions（release.yml）在 Windows 和 macOS 机器上打包、测试，
  两边都通过后一起放进 GitHub Release（安装包、latest.yml、latest-mac.yml、blockmap、dmg、zip）。
  已安装的应用会从这个 Release 自动更新。

.EXAMPLE
  .\scripts\release.ps1 1.1.0
  .\scripts\release.ps1 patch            # 1.1.0 -> 1.1.1
  .\scripts\release.ps1 minor -Notes "新功能：……"

  需要：git 工作区干净、在 main 分支、gh 已登录（gh auth login）。
  GitHub 登录由 gh 自己处理，本脚本不读取、不保存任何 token。
  本机不打包；在 Mac 上用 scripts/release.sh，效果一样。
#>
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Notes = ""
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Desktop = Join-Path $Root 'apps\desktop'
$Repo = 'WenzhuoFAN/claude-studio'

function Invoke-Checked([string]$What, [scriptblock]$Block) {
  # Windows PowerShell 5.1 turns any stderr line of a native command (e.g. git's CRLF warning)
  # into an error under 'Stop'; judge success by the exit code instead.
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Block 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $prev }
  if ($LASTEXITCODE -ne 0) { throw "$What 失败（退出码 $LASTEXITCODE）" }
}

Push-Location $Root
try {
  if (git status --porcelain) { throw 'git 工作区有未提交的改动，先提交或撤销再发布。' }
  if ((git rev-parse --abbrev-ref HEAD) -ne 'main') { throw '请在 main 分支上发布。' }
  Invoke-Checked 'gh 登录检查' { gh auth status *> $null }
  Invoke-Checked 'git pull' { git pull --ff-only origin main }

  # 1) 版本号（只改 apps/desktop/package.json，不建 git tag；tag 由 gh release 创建）
  Push-Location $Desktop
  try { Invoke-Checked 'npm version' { npm version $Version --no-git-tag-version | Out-Null } } finally { Pop-Location }
  $v = (Get-Content (Join-Path $Desktop 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).version
  Write-Host "版本 v$v" -ForegroundColor Cyan

  # 2) 提交并推送版本号
  Invoke-Checked 'git commit' { git commit -q -am "Release v$v" }
  Invoke-Checked 'git push' { git push origin main }

  # 3) Windows 和 Mac 都在 GitHub Actions 上打包、测试，两边都通过后一起放进 Release v$v
  Invoke-Checked 'gh workflow run release.yml' { gh workflow run release.yml --repo $Repo --ref main -f "version=$v" -f "notes=$Notes" }
  Write-Host "正在 GitHub Actions 上打包 Windows 和 Mac（约 15–25 分钟）：https://github.com/$Repo/actions/workflows/release.yml" -ForegroundColor Cyan
  Write-Host "完成后：https://github.com/$Repo/releases/tag/v$v" -ForegroundColor Green
} finally { Pop-Location }
