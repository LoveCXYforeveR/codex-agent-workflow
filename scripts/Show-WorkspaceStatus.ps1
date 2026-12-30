$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Write-Output "Workspace: $root"
Write-Output ''
Write-Output 'Files:'
Get-ChildItem -LiteralPath $root -Force | Select-Object Name, Mode | Format-Table -AutoSize
Write-Output 'Readiness and tool surfaces:'
& (Get-Command node -ErrorAction Stop).Source "$root\tools\tool-hub.js" doctor
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
