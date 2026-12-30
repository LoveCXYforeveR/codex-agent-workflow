$ErrorActionPreference = "Stop"
$base = if ($env:MARVIS_INSTALL_DIR) { $env:MARVIS_INSTALL_DIR } else { "D:\Program Files\Tencent\Marvis\Application" }
$latest = Get-ChildItem -LiteralPath $base -Directory -ErrorAction Stop |
  Where-Object { $_.Name -match '^\d+(?:\.\d+)+$' } |
  Sort-Object { [version]$_.Name } -Descending |
  Select-Object -First 1
if (-not $latest) { throw "未找到 Marvis 版本目录" }
$exe = Join-Path $latest.FullName "Marvis.exe"
if (-not (Test-Path -LiteralPath $exe)) { throw "未找到 Marvis.exe：$exe" }
$logDir = Join-Path $PSScriptRoot "..\runs\.tool-runtime"
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$outLog = Join-Path $logDir "marvis.log"
$node = (Get-Command node -ErrorAction Stop).Source
& $node (Join-Path $PSScriptRoot 'launch-gui-tool.js') `
  --name marvis --exe $exe --log $outLog `
  --arg '--remote-debugging-port=9225' --arg '--remote-allow-origins=*'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
