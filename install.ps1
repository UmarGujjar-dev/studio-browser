$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "Installing Studio Browser server dependencies..." -ForegroundColor Cyan
Push-Location "$Root\server"
npm install --no-audit --no-fund
npm run build
Pop-Location

Write-Host "Building Studio Browser UI bundle..." -ForegroundColor Cyan
Push-Location "$Root\ui"
npm install --no-audit --no-fund
npm run build
Pop-Location

$PluginDir = Join-Path $HOME ".gemini\config\plugins\studio-browser"
if (Test-Path $PluginDir) {
  Remove-Item $PluginDir -Force -Recurse
}
New-Item -ItemType Directory -Path (Split-Path -Parent $PluginDir) -Force | Out-Null
New-Item -ItemType Junction -Path $PluginDir -Target $Root | Out-Null

Write-Host "Studio Browser installed to $PluginDir!" -ForegroundColor Green
Write-Host "Open it from Antigravity Studio's '+' side pane menu or left sidebar." -ForegroundColor Green
