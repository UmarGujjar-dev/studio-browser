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
  cmd /c rmdir "$PluginDir" 2>$null
  if (Test-Path $PluginDir) { Remove-Item $PluginDir -Force -Recurse }
}
New-Item -ItemType Directory -Path "$PluginDir\server","$PluginDir\ui" -Force | Out-Null
Copy-Item "$Root\plugin.json","$Root\mcp_config.json" "$PluginDir\"
Copy-Item "$Root\skills","$Root\rules" "$PluginDir\" -Recurse -Force
Copy-Item "$Root\server\package.json" "$PluginDir\server\"
Copy-Item "$Root\server\dist","$Root\server\node_modules" "$PluginDir\server\" -Recurse -Force
Copy-Item "$Root\ui\dist" "$PluginDir\ui\" -Recurse -Force

Write-Host "Studio Browser installed to $PluginDir!" -ForegroundColor Green
Write-Host "Open it from Antigravity Studio's '+' side pane menu or left sidebar." -ForegroundColor Green
