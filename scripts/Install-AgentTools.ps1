[CmdletBinding()]
param(
    [switch]$SkipGlobalRules,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$toolsPath = Join-Path $repoRoot 'tools'
$node = (Get-Command node -ErrorAction Stop).Source

$agentToolsLink = Join-Path $HOME '.agent-tools'
if (Test-Path -LiteralPath $agentToolsLink) {
    $existing = Get-Item -LiteralPath $agentToolsLink -Force
    if ($existing.LinkType -ne 'Junction' -or ($existing.Target -notcontains $toolsPath)) {
        if (-not $Force) { throw "$agentToolsLink already exists and is not the expected junction. Use -Force to replace it." }
        Remove-Item -LiteralPath $agentToolsLink -Force
        New-Item -ItemType Junction -Path $agentToolsLink -Target $toolsPath | Out-Null
    }
} else {
    New-Item -ItemType Junction -Path $agentToolsLink -Target $toolsPath | Out-Null
}

$npmDir = Join-Path $env:APPDATA 'npm'
New-Item -ItemType Directory -Path $npmDir -Force | Out-Null
$wrapper = Join-Path $npmDir 'agent-tools.cmd'
$wrapperText = "@echo off`r`n`"$node`" `"$agentToolsLink\tool-hub.js`" %*`r`n"
[IO.File]::WriteAllText($wrapper, $wrapperText, [Text.UTF8Encoding]::new($false))

if (-not $SkipGlobalRules) {
    $codexHome = Join-Path $HOME '.codex'
    New-Item -ItemType Directory -Path $codexHome -Force | Out-Null
    $workflowTemplate = [IO.File]::ReadAllText((Join-Path $repoRoot 'global\AGENT_WORKFLOW.template.md'))
    $workflow = $workflowTemplate.Replace('{{REPO_ROOT}}', $repoRoot).Replace('{{CODEX_HOME}}', $codexHome)
    [IO.File]::WriteAllText((Join-Path $codexHome 'AGENT_WORKFLOW.md'), $workflow, [Text.UTF8Encoding]::new($false))

    $snippet = [IO.File]::ReadAllText((Join-Path $repoRoot 'global\AGENTS.snippet.md')).Replace('{{CODEX_HOME}}', $codexHome)
    $agentsPath = Join-Path $codexHome 'AGENTS.md'
    $existingAgents = if (Test-Path -LiteralPath $agentsPath) { [IO.File]::ReadAllText($agentsPath) } else { '' }
    $pattern = '(?s)<!-- CODEX-AGENT-WORKFLOW:GLOBAL:START -->.*?<!-- CODEX-AGENT-WORKFLOW:GLOBAL:END -->'
    if ($existingAgents -match $pattern) {
        $updated = [regex]::Replace($existingAgents, $pattern, $snippet)
    } else {
        $updated = $existingAgents.TrimEnd() + "`r`n`r`n" + $snippet + "`r`n"
    }
    [IO.File]::WriteAllText($agentsPath, $updated, [Text.UTF8Encoding]::new($false))
}

Write-Output "Installed agent-tools: $wrapper"
Write-Output "Tools junction: $agentToolsLink -> $toolsPath"
if (-not $SkipGlobalRules) { Write-Output "Global workflow: $(Join-Path $HOME '.codex\AGENT_WORKFLOW.md')" }
