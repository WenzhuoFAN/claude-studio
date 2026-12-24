# Reading Gemini's limits in the background must not open windows: Antigravity CLI may start no other program then
# (see quietAgyUpdater). It updates itself, so this checks the current one. Downloading it and seeing which programs
# start takes a network and an administrator: Actions → windows → Run workflow.
$ErrorActionPreference = "Stop"
$work = Join-Path ([IO.Path]::GetTempPath()) "studio-agy"
$exe = Join-Path $work "agy.exe"
New-Item -ItemType Directory -Force $work | Out-Null
$release = Invoke-RestMethod "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json"
Invoke-WebRequest $release.url -OutFile $exe
if ((Get-FileHash $exe -Algorithm SHA512).Hash -ne $release.sha512) { throw "The download does not match its SHA-512" }
Register-CimIndicationEvent -ClassName Win32_ProcessStartTrace -SourceIdentifier started | Out-Null

function Read-Usage([string]$case, [string]$quiet) {
  $env:AGY_CLI_DISABLE_AUTO_UPDATE = $quiet
  $env:USERPROFILE = Join-Path $work $case # its updater rests for 15 minutes after each run
  New-Item -ItemType Directory -Force $env:USERPROFILE | Out-Null
  Get-Event -SourceIdentifier started -ErrorAction SilentlyContinue | Remove-Event
  # The way the studio runs it
  $agy = node -e "const p = require('node:child_process').execFile(process.argv[1], ['usage', '--json'], { windowsHide: true, timeout: 30000 }, (e, out, err) => console.log(JSON.stringify({ pid: p.pid, err })))" $exe | ConvertFrom-Json
  Start-Sleep 5
  $ids = @($agy.pid)
  $names = @(foreach ($e in Get-Event -SourceIdentifier started) {
    $p = $e.SourceEventArgs.NewEvent
    if ($ids -contains $p.ParentProcessID) { $ids += $p.ProcessID; $p.ProcessName }
  })
  Write-Host "$case | started: $($names -join ', ') | $($agy.err.Trim())"
  # conhost.exe is agy's own hidden console
  return @{ others = @($names | Where-Object { $_ -ne "conhost.exe" }); err = $agy.err }
}

Write-Host "Antigravity CLI $($release.version)"
$quiet = Read-Usage "in the studio" "true"
$plain = Read-Usage "without the setting" ""
if ($quiet.others) { throw "agy started $($quiet.others -join ', ')" }
if (-not $plain.others) { throw "Nothing was seen without the setting either, so this check shows nothing" }
if ($quiet.err -notmatch "^Error: .*\bsign in\b") { throw "Not the answer that the studio takes for signed out" }
