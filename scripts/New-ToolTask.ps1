[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$')]
  [string]$TaskId,

  [string]$Tools = 'trae'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$runDir = Join-Path $root "runs\$TaskId"
$taskPath = Join-Path $root "tasks\$TaskId.md"
$toolList = @($Tools -split ',' | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
$allowed = @('trae', 'workbuddy', 'dsh', 'marvis', 'openclaw', 'codex')
if (-not $toolList.Count -or @($toolList | Where-Object { $_ -notin $allowed }).Count) {
  throw "Tools must be a comma-separated list containing only: $($allowed -join ', ')"
}

if (Test-Path -LiteralPath $runDir) { throw "Task run already exists: $runDir" }
if (Test-Path -LiteralPath $taskPath) { throw "Task brief already exists: $taskPath" }

foreach ($sub in @('', 'outputs', 'logs', 'artifacts')) {
  $target = if ($sub) { Join-Path $runDir $sub } else { $runDir }
  New-Item -ItemType Directory -Path $target -Force | Out-Null
}

@"
# Task $TaskId

## Goal

Describe the user's intended outcome.

## Allowed tools

$($toolList -join ', ')

## Boundaries

- Work only inside runs/$TaskId for generated files and source changes.
- Do not expose credentials or personal data.
- Do not publish, send, submit, purchase, or delete without explicit authorization.

## Acceptance criteria

1. Define observable, reproducible checks.
"@ | Set-Content -LiteralPath $taskPath -Encoding UTF8

$manifest = @{
  schemaVersion = 2
  taskId = $TaskId
  createdAt = (Get-Date).ToString('o')
  updatedAt = (Get-Date).ToString('o')
  status = 'created'
  primaryTool = $null
  tools = $toolList
  taskBrief = "tasks/$TaskId.md"
  runDir = "runs/$TaskId"
  externalSideEffects = $false
  verification = @()
  outputPaths = @()
  stages = @()
}
$manifestPath = Join-Path $runDir 'manifest.json'
$json = $manifest | ConvertTo-Json -Depth 8
[IO.File]::WriteAllText($manifestPath, $json + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))

Write-Output "Created task: $taskPath"
Write-Output "Run directory: $runDir"
