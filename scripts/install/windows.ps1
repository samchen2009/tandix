# Complete Windows setup. Node, pnpm, source, agent CLIs, companion and live checks.
param(
  [switch]$Help,
  [string]$SourceRoot,
  [string]$InstallHome,
  [ValidateSet('codex', 'cursor', 'workbuddy', 'kimi', 'qwen', 'opencode', 'gemini', 'dsh')][string[]]$Agents = @('codex', 'cursor', 'workbuddy', 'dsh'),
  [ValidateSet('auto', 'codex', 'cursor', 'workbuddy', 'kimi', 'qwen', 'opencode', 'gemini', 'dsh')][string]$Agent = 'auto',
  [string]$ExtensionId,
  [switch]$NonInteractive,
  [switch]$FunctionsOnly
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:PromptForAgent = -not $PSBoundParameters.ContainsKey('Agent') -and -not $PSBoundParameters.ContainsKey('Agents')
$script:ExplicitAgentList = $PSBoundParameters.ContainsKey('Agents')
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

function Select-SetupAgent {
  $choices = @('auto', 'codex', 'qwen', 'kimi', 'gemini', 'opencode', 'workbuddy', 'dsh', 'cursor')
  Write-Host 'Choose the account or model service you want to use with Tandix:'
  Write-Host '  1 Codex       2 Qwen Code       3 Kimi Code       4 Gemini CLI'
  Write-Host '  5 OpenCode    6 WorkBuddy       7 Model API (dsh) 8 Cursor (already installed)'
  Write-Host '  0 Automatic (prepare Codex, WorkBuddy and dsh; detect other installed agents)'
  Write-Host 'The selected CLI and its dependencies will be installed if missing. Account sign-in is still required.'
  while ($true) {
    $answer = Read-Host 'Enter a number [0]'
    if ([string]::IsNullOrWhiteSpace($answer)) { return 'auto' }
    if ($answer.Trim() -match '^[0-8]$') { return $choices[[int]$answer.Trim()] }
    Write-Host 'Please enter a number from 0 to 8.'
  }
}

function Invoke-Checked {
  param([string]$Command, [string[]]$Arguments)
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Command @Arguments; $code = $LASTEXITCODE } finally { $ErrorActionPreference = $previous }
  if ($code -ne 0) { throw "Command failed (exit $code): $Command" }
}

function Test-Node {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  try {
    & $Path -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit((a===22&&b>=19)||a>=24?0:1)" 2>$null
    return $LASTEXITCODE -eq 0
  } catch { return $false }
}

function Ensure-BuildNode {
  param([string]$InstallHome, [string]$TemporaryDirectory)
  $existing = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
  if ($existing -and (Test-Node $existing.Source) -and
      (Test-Path -LiteralPath (Join-Path (Split-Path $existing.Source) 'node_modules\npm\bin\npm-cli.js'))) {
    return $existing.Source
  }
  $machine = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  $arch = switch ($machine) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw "Unsupported Windows architecture: $machine" } }
  $version = '24.21.0'
  $sha = if ($arch -eq 'x64') { '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541' } else { '8779b1bde1d39f8d420e3b57aa657b39891af434d3de44a919044cec06785921' }
  $name = "node-v$version-win-$arch"
  $destination = Join-Path $InstallHome "runtime\$name"
  $node = Join-Path $destination 'node.exe'
  if ((Test-Node $node) -and (Test-Path -LiteralPath (Join-Path $destination 'node_modules\npm\bin\npm-cli.js'))) { return $node }
  Write-Host "[1/7] Downloading official Node.js $version ($arch)..."
  $archive = Join-Path $TemporaryDirectory 'node.zip'
  Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$version/$name.zip" -OutFile $archive
  if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $sha) { throw 'Node.js archive SHA-256 mismatch.' }
  $expanded = Join-Path $TemporaryDirectory 'node'
  Expand-Archive -LiteralPath $archive -DestinationPath $expanded
  New-Item -ItemType Directory -Path (Split-Path $destination) -Force | Out-Null
  # Never overwrite a running or damaged executable in place.
  if (Test-Path -LiteralPath $destination) { $destination += '-' + [guid]::NewGuid().ToString('N') }
  Move-Item -LiteralPath (Join-Path $expanded $name) -Destination $destination
  $node = Join-Path $destination 'node.exe'
  if (-not (Test-Node $node)) { throw 'The downloaded Node.js runtime could not start.' }
  return $node
}

function Test-SourceRoot {
  param([string]$Root)
  if (-not $Root) { return $false }
  foreach ($file in @('package.json', 'pnpm-lock.yaml', 'scripts\install\source-windows.ps1', 'extensions\dsh-browser\package.json', 'packages\browser\bridge-browser\package.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Root $file) -PathType Leaf)) { return $false }
  }
  return $true
}

function Get-Chrome {
  foreach ($base in @($env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if ($base) {
      $path = Join-Path $base 'Google\Chrome\Application\chrome.exe'
      if (Test-Path -LiteralPath $path -PathType Leaf) { return $path }
    }
  }
  foreach ($hive in @('HKCU:', 'HKLM:')) {
    try {
      $path = (Get-ItemProperty -LiteralPath "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe").'(default)'
      if ($path -and (Test-Path -LiteralPath $path -PathType Leaf)) { return $path }
    } catch { }
  }
  return $null
}

function Ensure-Chrome {
  if (Get-Chrome) { return }
  $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
  if ($winget) {
    Write-Host '[2/7] Installing Google Chrome for the current user...'
    try {
      Invoke-Checked $winget.Source @('install', '--id', 'Google.Chrome', '--exact', '--scope', 'user', '--silent', '--accept-package-agreements', '--accept-source-agreements')
    } catch {
      # Some WinGet versions only offer Chrome's machine installer. Let the
      # vendor/OS handle elevation normally instead of assuming user scope.
      try { Invoke-Checked $winget.Source @('install', '--id', 'Google.Chrome', '--exact', '--silent', '--accept-package-agreements', '--accept-source-agreements') }
      catch { Write-Host 'WinGet could not install Chrome. Opening the official download page.' }
    }
  }
  if (-not (Get-Chrome)) {
    if ($NonInteractive) { throw 'Chrome was not found and could not be installed automatically.' }
    Start-Process 'https://www.google.com/chrome/'
    Read-Host 'Install Chrome from the opened official page, then press Enter' | Out-Null
    if (-not (Get-Chrome)) { throw 'Chrome is still missing.' }
  }
}

function Install-Toolkit {
  param([string]$Node, [string]$Tools)
  New-Item -ItemType Directory -Path $Tools -Force | Out-Null
  $npmCli = Join-Path (Split-Path $Node) 'node_modules\npm\bin\npm-cli.js'
  $pnpm = Join-Path $Tools 'node_modules\pnpm\package.json'
  $correct = $false
  if (Test-Path -LiteralPath $pnpm) {
    $correct = (Get-Content -LiteralPath $pnpm -Raw | ConvertFrom-Json).version -eq '11.7.0'
  }
  if (-not $correct) {
    Write-Host '[2/7] Installing private pnpm 11.7.0...'
    Invoke-Checked $Node @($npmCli, 'install', '--global', '--prefix', $Tools, '--no-audit', '--no-fund', 'pnpm@11.7.0')
  }
}

function Install-Source {
  param([string]$Root, [string]$Node, [string]$TemporaryDirectory)
  if (Test-SourceRoot $Root) { $installer = Join-Path $Root 'scripts\install\source-windows.ps1' }
  else {
    $installer = Join-Path $TemporaryDirectory 'source-windows.ps1'
    Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/samchen2009/tandix/main/scripts/install/source-windows.ps1' -OutFile $installer
    $dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
    $Root = Join-Path $dshHome 'dsh-browser'
  }
  Write-Host '[3/7] Installing dependencies, registering the dsh bridge and building the extension...'
  $previous = $env:TANDIX_WINDOWS_BUILD_ONLY
  try {
    $env:TANDIX_WINDOWS_BUILD_ONLY = '1'
    Invoke-Checked 'powershell.exe' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $installer)
  } finally { $env:TANDIX_WINDOWS_BUILD_ONLY = $previous }
  if (-not (Test-Path -LiteralPath (Join-Path $Root 'scripts\runtime\connection-check.mjs'))) { throw 'The source installer is outdated. Download the latest Tandix source and retry.' }
  # Do not emit tool output into the returned path.
  $script:ReadySourceRoot = $Root
}

function Install-AgentCli {
  param([string]$Name, [string]$Package, [string]$Node, [string]$Tools)
  $existing = Get-Command "$Name.exe", "$Name.cmd" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($existing) { return $existing.Source }
  $private = Join-Path $Tools "$Name.cmd"
  if (-not (Test-Path -LiteralPath $private)) {
    Write-Host "[4/7] Installing $Name CLI..."
    $npmCli = Join-Path (Split-Path $Node) 'node_modules\npm\bin\npm-cli.js'
    # Keep install output visible, but keep this function's return value a path.
    Invoke-Checked $Node @($npmCli, 'install', '--global', '--prefix', $Tools, '--no-audit', '--no-fund', $Package) | Out-Host
  }
  if (-not (Test-Path -LiteralPath $private)) { throw "$Name CLI installation did not create its launcher." }
  return $private
}

function Find-GitBash {
  if ($env:KIMI_SHELL_PATH) {
    if ([IO.Path]::IsPathRooted($env:KIMI_SHELL_PATH) -and (Test-Path -LiteralPath $env:KIMI_SHELL_PATH -PathType Leaf)) { return $env:KIMI_SHELL_PATH }
    throw 'KIMI_SHELL_PATH must point to an existing bash.exe. Correct it and rerun setup.'
  }
  $candidates = @()
  $git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue
  if ($git) {
    $directory = Split-Path $git.Source
    $candidates += Join-Path $directory '..\bin\bash.exe'
    $candidates += Join-Path $directory '..\..\bin\bash.exe'
  }
  foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs' }))) {
    if ($base) { $candidates += Join-Path $base 'Git\bin\bash.exe' }
  }
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { return (Resolve-Path -LiteralPath $candidate).ProviderPath }
  }
  return $null
}

function Ensure-KimiShell {
  $shell = Find-GitBash
  if (-not $shell) {
    $winget = Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($winget) {
      Write-Host '[4/7] Installing Git for Windows (required by Kimi Code)...'
      try { Invoke-Checked $winget.Source @('install', '--id', 'Git.Git', '--exact', '--silent', '--accept-package-agreements', '--accept-source-agreements') | Out-Host }
      catch { Write-Host 'Git for Windows could not be installed automatically.' }
      $shell = Find-GitBash
    }
    if (-not $shell -and -not $NonInteractive) {
      Start-Process 'https://gitforwindows.org/'
      Read-Host 'Install Git for Windows from the opened page, then press Enter' | Out-Null
      $shell = Find-GitBash
    }
    if (-not $shell) { throw 'Kimi Code requires Git Bash. Install Git for Windows, or set KIMI_SHELL_PATH to your bash.exe, then rerun setup.' }
  }
  $env:KIMI_SHELL_PATH = $shell
}

function Find-AdditionalAgent {
  param([string]$Backend, [string]$Root, [string]$Node)
  $discovery = Join-Path $Root 'scripts\runtime\acp-agents.mjs'
  $path = & $Node --input-type=module -e "import {pathToFileURL} from 'node:url';const m=await import(pathToFileURL(process.argv[1]));process.stdout.write(m.findAcpAgent(process.argv[2])||'');" $discovery $Backend
  if ($LASTEXITCODE -ne 0) { throw "$Backend CLI discovery failed. Check its executable override and install.log." }
  return $path
}

function Register-Companion {
  param([string]$Root, [string]$Node)
  $hostScript = Join-Path $Root 'scripts\runtime\native-host.mjs'
  Write-Host '[5/7] Loading the Chrome extension and registering its native companion...'
  $dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
  $extension = Join-Path $dshHome 'browser-extension'
  Write-Host "Chrome extension folder: $extension"
  try { Set-Clipboard -Value $extension } catch { }
  if (-not $NonInteractive) { Start-Process -FilePath (Get-Chrome) -ArgumentList 'chrome://extensions' }
  while (-not $ExtensionId) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $detected = & $Node $hostScript extension-id 2>&1; $code = $LASTEXITCODE } finally { $ErrorActionPreference = $previous }
    if ($code -eq 0 -and [string]$detected -match '^[a-p]{32}$') { $ExtensionId = [string]$detected; break }
    if ($NonInteractive) { throw 'Could not detect the Chrome extension ID. Supply -ExtensionId explicitly.' }
    Write-Host 'In Chrome: enable Developer mode, choose Load unpacked, and select the folder above.'
    $entered = Read-Host 'After loading it press Enter to retry, or paste the 32-letter Tandix extension ID'
    if ($entered -and $entered -notmatch '^[a-p]{32}$') { Write-Host 'Invalid extension ID.'; continue }
    if ($entered) { $ExtensionId = $entered }
  }
  if ($ExtensionId -notmatch '^[a-p]{32}$') { throw 'Invalid Chrome extension ID.' }
  # Registration/compilation failures are actual errors, not another request to load Chrome.
  Invoke-Checked $Node @($hostScript, 'install', '--extension-id', $ExtensionId)
}

function Test-AgentConnection {
  param([string]$Backend, [string]$Root, [string]$Node, [string]$ReportPath)
  $manifest = Join-Path $HOME '.dsh\traceforge-native-host\io.traceforge.bridge.json'
  $runtime = Join-Path $Root 'node_modules\@deepseek-ai\dsh\lib\bin.js'
  $arguments = @((Join-Path $Root 'scripts\runtime\connection-check.mjs'), '--manifest', $manifest,
    '--runtime', $runtime, '--backend', $Backend, '--report', $ReportPath)
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Node @arguments | Out-Host; $code = $LASTEXITCODE } finally { $ErrorActionPreference = $previous }
  if ($code -ne 0 -and -not (Test-Path -LiteralPath $ReportPath)) {
    return [pscustomobject]@{ backend = $Backend; status = 'failed'; message = 'Connection check could not start. See install.log.' }
  }
  return Get-Content -LiteralPath $ReportPath -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Assert-WindowsSetup {
  if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Use scripts/install/macos.sh on macOS.' }
}

function Invoke-TandixSetup {
  Assert-WindowsSetup
  if ($script:PromptForAgent -and -not $NonInteractive) { $Agent = Select-SetupAgent }
  if ($Agent -ne 'auto' -and -not $script:ExplicitAgentList) { $Agents = @($Agent) }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $installHome = if ($InstallHome) { $InstallHome } else { Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Tandix' }
  $tools = Join-Path $installHome 'tools'
  $temporaryDirectory = Join-Path ([IO.Path]::GetTempPath()) ('tandix-setup-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $installHome, $temporaryDirectory -Force | Out-Null
  $log = Join-Path $installHome 'install.log'
  $reportPath = Join-Path $installHome 'install-report.json'
  $transcript = $false
  $results = @()
  $selectedAgent = if ($Agent -eq 'auto') { $null } else { $Agent }
  try {
    try { Start-Transcript -Path $log -Append | Out-Null; $transcript = $true } catch { }
    $node = Ensure-BuildNode $installHome $temporaryDirectory
    $env:PATH = (Split-Path $node) + ';' + $tools + ';' + $env:PATH
    Install-Toolkit $node $tools
    Ensure-Chrome
    $root = $SourceRoot
    if ($root -and -not (Test-SourceRoot $root)) { throw "Incomplete Tandix source directory: $root" }
    if (-not $root) {
      foreach ($candidate in @((Join-Path $PSScriptRoot '../..'))) {
        if (Test-SourceRoot $candidate) { $root = (Resolve-Path -LiteralPath $candidate).ProviderPath; break }
      }
    }
    Install-Source $root $node $temporaryDirectory
    $root = $script:ReadySourceRoot
    $priority = @('codex', 'cursor', 'workbuddy', 'kimi', 'qwen', 'opencode', 'gemini', 'dsh')
    $requested = @($priority | Where-Object { $Agents -contains $_ -or $Agent -eq $_ })
    $installFailures = @{}
    if ($requested -contains 'workbuddy') {
      try {
        if (-not $env:WORKBUDDY_AGENT_PATH) {
          $lite = Get-Command 'codebuddy-lite-wb.exe' -CommandType Application -ErrorAction SilentlyContinue
          if ($lite) { $env:WORKBUDDY_AGENT_PATH = $lite.Source }
          else { $env:WORKBUDDY_AGENT_PATH = Install-AgentCli 'codebuddy' '@tencent-ai/codebuddy-code' $node $tools }
        }
      } catch { $installFailures['workbuddy'] = $_.Exception.Message; Write-Host "ATTENTION: WorkBuddy install failed: $_" }
    }
    if ($requested -contains 'codex') {
      try {
        # Existing desktop CLI discovery is performed by the runtime-discovery module.
        $discovery = Join-Path $root 'scripts\runtime\runtime-discovery.mjs'
        $codex = & $node --input-type=module -e "import {pathToFileURL} from 'node:url';const m=await import(pathToFileURL(process.argv[1]));process.stdout.write(m.findCodex()||'');" $discovery
        if ($codex) { $env:CODEX_CLI_PATH = $codex }
        else { $env:CODEX_CLI_PATH = Install-AgentCli 'codex' '@openai/codex' $node $tools }
      } catch { $installFailures['codex'] = $_.Exception.Message; Write-Host "ATTENTION: Codex install failed: $_" }
    }
    if ($requested -contains 'cursor') {
      try {
        $discovery = Join-Path $root 'scripts\runtime\cursor-bridge.mjs'
        $cursor = & $node --input-type=module -e "import {pathToFileURL} from 'node:url';const m=await import(pathToFileURL(process.argv[1]));process.stdout.write(m.findCursorAgent()||'');" $discovery
        if (-not $cursor) { throw 'Cursor CLI was not found. Install a CLI supporting agent acp and run agent login, then rerun setup.' }
        $env:CURSOR_AGENT_PATH = $cursor
      } catch { $installFailures['cursor'] = $_.Exception.Message; Write-Host "ATTENTION: Cursor discovery failed: $_" }
    }
    $extraLaunchers = @{}
    $packages = [ordered]@{ kimi = '@moonshot-ai/kimi-code'; qwen = '@qwen-code/qwen-code'; opencode = 'opencode-ai@1'; gemini = '@google/gemini-cli' }
    foreach ($backend in $packages.Keys) {
      try {
        $agentPath = Find-AdditionalAgent $backend $root $node
        if (-not $agentPath) {
          if ($requested -notcontains $backend) { continue }
          if ($backend -eq 'kimi') { Ensure-KimiShell }
          # V1 has an official Windows npm install path. Reuse an existing V2
          # CLI, but do not replace it or install V2 via unsupported npm shims.
          $agentPath = Install-AgentCli $backend $packages[$backend] $node $tools
        } elseif ($backend -eq 'kimi' -and $requested -contains $backend) {
          Ensure-KimiShell
        }
        if ($Agent -eq 'auto' -and $requested -notcontains $backend) { $requested += $backend }
        $extraLaunchers[$backend] = $agentPath
        [Environment]::SetEnvironmentVariable(($backend.ToUpperInvariant() + '_AGENT_PATH'), $agentPath, 'Process')
      } catch { $installFailures[$backend] = $_.Exception.Message; Write-Host "ATTENTION: $backend setup failed: $_" }
    }
    $requested = @($priority | Where-Object { $requested -contains $_ })
    Register-Companion $root $node
    Write-Host '[6/7] Checking the actual native messaging and WebSocket connections...'
    foreach ($backend in $requested) {
      $backendReport = Join-Path $temporaryDirectory "$backend.json"
      if ($installFailures.ContainsKey($backend)) {
        $result = [pscustomobject]@{ backend = $backend; status = 'failed'; message = $installFailures[$backend] }
      } else { $result = Test-AgentConnection $backend $root $node $backendReport }
      if ($result.status -ne 'ready' -and $backend -ne 'dsh' -and -not $NonInteractive -and -not $installFailures.ContainsKey($backend) -and
          ($Agent -ne 'auto' -or -not $selectedAgent)) {
          $launcher = if ($extraLaunchers.ContainsKey($backend)) { $extraLaunchers[$backend] } elseif ($backend -eq 'workbuddy') { $env:WORKBUDDY_AGENT_PATH } elseif ($backend -eq 'cursor') { $env:CURSOR_AGENT_PATH } else { $env:CODEX_CLI_PATH }
          Write-Host 'Complete sign-in in the CLI, then type /exit to return to setup.'
          $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
          try { if ($backend -eq 'opencode') { & $launcher auth login } elseif ($launcher -match '\.(mjs|cjs|js)$') { & $node $launcher } else { & $launcher } } finally { $ErrorActionPreference = $previous }
          $result = Test-AgentConnection $backend $root $node $backendReport
      }
      $results += $result
      if ($Agent -eq 'auto' -and -not $selectedAgent -and $result.status -eq 'ready') { $selectedAgent = $backend }
    }
    $ready = @($results | Where-Object { $_.backend -eq $selectedAgent -and $_.status -eq 'ready' }).Count -eq 1
    $overall = if (@($results | Where-Object { $_.status -ne 'ready' }).Count) { 'partial' } else { 'ready' }
    $report = [ordered]@{ status = $overall; schemaVersion = 1; sourceRoot = $root; node = $node; tools = $tools;
      extensionLoading = $(if ($NonInteractive) { 'not-verified' } else { 'user-confirmed-or-detected' });
      requestedAgent = $Agent; selectedAgent = $selectedAgent; selectedAgentReady = $ready; agents = $results }
    $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $reportPath -Encoding UTF8
    Write-Host "Connection report: $reportPath"
    if (-not $ready) { throw "$Agent is not ready. See the connection report and install.log." }
    Write-Host "[7/7] $selectedAgent connection check passed. Reload Tandix in chrome://extensions."
    $selection = if ($Agent -eq 'auto') { "Automatic (first ready: $selectedAgent)" } else { $selectedAgent }
    Write-Host "Open Tandix and select $selection. No pnpm start terminal is needed."
    if ($selectedAgent -eq 'dsh') { Write-Host 'If no model is configured yet, choose a provider/model in Tandix Settings and enter your own credentials.' }
    foreach ($result in $results) {
      if ($result.status -ne 'ready') { Write-Host "ATTENTION: $($result.backend) is not ready: $($result.message)" }
    }
    Write-Host "Install log: $log"
  } catch {
    @{ status = 'failed'; schemaVersion = 1; requestedAgent = $Agent; selectedAgent = $selectedAgent; selectedAgentReady = $false; message = $_.Exception.Message; agents = $results } | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $reportPath -Encoding UTF8
    Write-Host "FAILED: $($_.Exception.Message)"
    Write-Host "Install log: $log"
    throw
  } finally {
    Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
    if ($transcript) { Stop-Transcript | Out-Null }
  }
}

if ($FunctionsOnly) { return }
if ($Help) {
  Write-Host 'Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install/windows.ps1 [-Agent auto|codex|cursor|workbuddy|kimi|qwen|opencode|gemini|dsh]'
  Write-Host 'Without -Agent/-Agents, interactive setup offers an agent selection menu. -Agent qwen prepares only Qwen (plus the Tandix runtime).'
  Write-Host 'Default automatic priority: Codex > Cursor > WorkBuddy > Kimi > Qwen > OpenCode > Gemini > dsh. Cursor must already be installed.'
  Write-Host 'Automatically prepares Node, private pnpm, Chrome, source and the selected CLI. Missing Kimi Git Bash is installed using WinGet when available.'
  Write-Host 'Chrome first-time extension loading and account sign-in require your interaction.'
  Write-Host 'Use -NonInteractive -ExtensionId <id> -Agents dsh for an unattended dsh transport check.'
  exit 0
}
try { Invoke-TandixSetup; exit 0 } catch { exit 1 }
