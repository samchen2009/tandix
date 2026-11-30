param([string]$Entry, [string]$TestRoot)
$ErrorActionPreference = 'Stop'
. $Entry -FunctionsOnly -NonInteractive

function Assert-Equal($Actual, $Expected) {
  if ($Actual -cne $Expected) { throw "Expected '$Expected', got '$Actual'." }
}

# Replace external programs, while executing the real installation functions.
$script:ExistingCli = $null
$script:Calls = @()
$script:FailInstall = $false
$script:CreateLauncher = $true
function Get-Command {
  param($Name, $CommandType, $ErrorAction)
  if ($script:ExistingCli) { return [pscustomobject]@{ Source = $script:ExistingCli } }
  return $null
}
function Invoke-Checked {
  param([string]$Command, [string[]]$Arguments)
  $script:Calls += ,@($Command, $Arguments)
  if ($script:FailInstall) { throw 'Simulated npm failure' }
  if ($script:CreateLauncher) {
    New-Item -ItemType File -Path (Join-Path $Arguments[4] 'test-agent.cmd') -Force | Out-Null
  }
}
$tools = Join-Path $TestRoot "user's tools with spaces"
New-Item -ItemType Directory -Path $tools | Out-Null
$node = Join-Path $TestRoot 'Node runtime/node.exe'
$launcher = Join-Path $tools 'test-agent.cmd'
Assert-Equal (Install-AgentCli 'test-agent' '@test/agent' $node $tools) $launcher
Assert-Equal $script:Calls.Count 1
Assert-Equal $script:Calls[0][0] $node
Assert-Equal ($script:Calls[0][1] | ConvertTo-Json -Compress) (@((Join-Path (Split-Path $node) 'node_modules\npm\bin\npm-cli.js'), 'install', '--global', '--prefix', $tools, '--no-audit', '--no-fund', '@test/agent') | ConvertTo-Json -Compress)
Assert-Equal (Install-AgentCli 'test-agent' '@test/agent' $node $tools) $launcher
Assert-Equal $script:Calls.Count 1
$script:ExistingCli = Join-Path $TestRoot 'existing agent/test-agent.exe'
Assert-Equal (Install-AgentCli 'test-agent' '@test/agent' $node $tools) $script:ExistingCli
Assert-Equal $script:Calls.Count 1
$script:ExistingCli = $null
Remove-Item -LiteralPath $launcher
$script:FailInstall = $true
$failure = $null
try { Install-AgentCli 'test-agent' '@test/agent' $node $tools } catch { $failure = $_.Exception.Message }
Assert-Equal $failure 'Simulated npm failure'
$script:FailInstall = $false
$script:CreateLauncher = $false
$failure = $null
try { Install-AgentCli 'test-agent' '@test/agent' $node $tools } catch { $failure = $_.Exception.Message }
Assert-Equal $failure 'test-agent CLI installation did not create its launcher.'

# A custom Git Bash path must survive spaces and invalid overrides must fail.
$shell = Join-Path $tools 'bash.exe'
New-Item -ItemType File -Path $shell | Out-Null
$env:KIMI_SHELL_PATH = $shell
Assert-Equal (Find-GitBash) $shell
Ensure-KimiShell
Assert-Equal $env:KIMI_SHELL_PATH $shell
$env:KIMI_SHELL_PATH = Join-Path $tools 'missing-bash.exe'
$failure = $null
try { Find-GitBash } catch { $failure = $_.Exception.Message }
if ($failure -notlike 'KIMI_SHELL_PATH*') { throw 'Invalid shell override was not rejected.' }
Remove-Item Env:KIMI_SHELL_PATH

# No WinGet and no Git must not be reported as a ready Kimi installation.
function Find-GitBash { return $null }
$failure = $null
try { Ensure-KimiShell } catch { $failure = $_.Exception.Message }
if ($failure -notlike 'Kimi Code requires Git Bash*') { throw 'Missing Git Bash was not reported.' }

# WinGet installs the dependency before the custom shell path is persisted.
$script:GitInstalled = $false
$script:GitShell = $shell
function Find-GitBash { if ($script:GitInstalled) { return $script:GitShell }; return $null }
function Get-Command {
  param($Name, $CommandType, $ErrorAction)
  if ($Name -eq 'winget.exe') { return [pscustomobject]@{ Source = 'mock-winget.exe' } }
}
function Invoke-Checked {
  param([string]$Command, [string[]]$Arguments)
  Assert-Equal $Command 'mock-winget.exe'
  Assert-Equal $Arguments[2] 'Git.Git'
  $script:GitInstalled = $true
}
Ensure-KimiShell
Assert-Equal $env:KIMI_SHELL_PATH $shell

# Invalid menu input retries; empty input retains the automatic mode.
$script:Answers = [Collections.Generic.Queue[string]]::new()
function Read-Host { param($Prompt); return $script:Answers.Dequeue() }
$script:Answers.Enqueue('bad'); $script:Answers.Enqueue('2')
Assert-Equal (Select-SetupAgent) 'qwen'
$script:Answers.Enqueue('')
Assert-Equal (Select-SetupAgent) 'auto'
Write-Host 'Installer function checks passed.'
