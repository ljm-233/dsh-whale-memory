#requires -Version 7.0
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Install','Verify')][string]$Phase,
  [Parameter(Mandatory)][string]$RuntimeRoot,
  [Parameter(Mandatory)][string]$NodeExecutable
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Use PowerShell 7+ on a disposable Windows runner or VM.' }
function Write-FixtureInstallStage {
  param([ValidateSet('launcher-entered','node-checked','npm-finished','chromium-finished','install-stamped')][string]$Stage)
  if ($Phase -eq 'Install') { [Console]::Out.WriteLine('WHALE51_INSTALL_STAGE: ' + $Stage) }
}
Write-FixtureInstallStage launcher-entered

# Installation is intentionally explicit. Verify never invokes npm or downloads a browser.
$root = [IO.Path]::GetFullPath($RuntimeRoot)
$separator = [IO.Path]::DirectorySeparatorChar
$allowedTemps = @([IO.Path]::GetTempPath())
if ($env:RUNNER_TEMP) { $allowedTemps += $env:RUNNER_TEMP }
$inTemp = $false
foreach ($parent in $allowedTemps) {
  $prefix = [IO.Path]::GetFullPath($parent).TrimEnd([char[]]@([char]92,[char]47)) + $separator
  if ($root.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and $root.Length -gt $prefix.Length) {
    $inTemp = $true
  }
}
if (-not $inTemp) { throw 'RuntimeRoot must be a specific child directory under Windows temp or RUNNER_TEMP.' }
$marker = Join-Path $root '.whale-diary-fixture-rc2'
$versionStamp = 'dsh=0.3.0-rc.2;playwright=1.61.1;node=24.24.0'
$repo = Split-Path -Parent $PSScriptRoot
# The outer gate selects one approved x64 Node binary. Do not resolve PATH here.
if ($NodeExecutable -notmatch '^[A-Za-z]:\\[^:*?"<>|]+\\node\.exe$' -or
    -not [string]::Equals($NodeExecutable, [IO.Path]::GetFullPath($NodeExecutable), [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Use an explicit absolute Windows node.exe path.'
}
$nodeEntry = Get-Item -LiteralPath $NodeExecutable -Force
if ($nodeEntry.PSIsContainer -or ($nodeEntry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $nodeEntry.Length -lt 1) {
  throw 'Use a regular Windows node.exe file.'
}
$node = $nodeEntry.FullName
$nodeDir = Split-Path -Parent $node
$npmCli = Join-Path $nodeDir 'node_modules/npm/bin/npm-cli.js'
$modules = Join-Path $root 'node_modules'
$pwCli = Join-Path $modules 'playwright/cli.js'
$dshBin = Join-Path $modules '@deepseek-ai/dsh/lib/bin.js'
$chromium = Join-Path $root 'chromium'
$fixtureHome = Join-Path $root 'isolated-home'
$scratch = Join-Path $root 'isolated-temp'
$roaming = Join-Path $fixtureHome 'AppData/Roaming'
$local = Join-Path $fixtureHome 'AppData/Local'
$userNpm = Join-Path $root 'empty-user.npmrc'
$globalNpm = Join-Path $root 'empty-global.npmrc'
$npmCache = Join-Path $root 'npm-cache'

if ($Phase -eq 'Install') {
  if (Test-Path -LiteralPath $root) { throw 'Install requires a fresh RuntimeRoot that does not exist yet.' }
  [void][IO.Directory]::CreateDirectory($root)
} else {
  $rootEntry = Get-Item -LiteralPath $root
  if (-not $rootEntry.PSIsContainer -or ($rootEntry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Verify requires a regular previously provisioned fixture directory.'
  }
  if (-not (Test-Path -LiteralPath $marker -PathType Leaf) -or [IO.File]::ReadAllText($marker) -ne $versionStamp) {
    throw 'Provision this exact synthetic runtime with the Install phase before Verify.'
  }
  if (-not (Test-Path -LiteralPath $dshBin -PathType Leaf) -or -not (Test-Path -LiteralPath $chromium -PathType Container)) {
    throw 'The pinned host or browser is missing. No download will be attempted during Verify.'
  }
}
foreach ($dir in @($fixtureHome,$scratch,$roaming,$local)) {
  [void][IO.Directory]::CreateDirectory($dir)
}

function Invoke-FixtureNode([string[]]$CommandArgs, [string]$WorkingDirectory) {
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $node
  $info.WorkingDirectory = $WorkingDirectory
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $info.Environment.Clear()
  foreach ($name in @('PATH','SystemRoot','windir','ComSpec','PATHEXT')) {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ($value) { $info.Environment[$name] = $value }
  }
  $info.Environment['HOME'] = $fixtureHome
  $info.Environment['USERPROFILE'] = $fixtureHome
  $info.Environment['APPDATA'] = $roaming
  $info.Environment['LOCALAPPDATA'] = $local
  $info.Environment['TEMP'] = $scratch
  $info.Environment['TMP'] = $scratch
  $info.Environment['PLAYWRIGHT_BROWSERS_PATH'] = $chromium
  $info.Environment['NO_PROXY'] = '127.0.0.1,localhost'
  if ($Phase -eq 'Verify') {
    $info.Environment['NODE_PATH'] = $modules
    $info.Environment['WHALE_DSH_BIN'] = $dshBin
    $info.Environment['WHALE_EXPECTED_DSH_VERSION'] = '0.3.0-rc.2'
    $info.Environment['npm_config_offline'] = 'true'
  }
  foreach ($arg in $CommandArgs) { [void]$info.ArgumentList.Add($arg) }
  $process = [Diagnostics.Process]::Start($info)
  try {
    # Drain both handles so the Actions log keeps proof markers even without a console.
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    $process.WaitForExit()
    $capturedOut = ($stdout.GetAwaiter()).GetResult()
    $capturedErr = ($stderr.GetAwaiter()).GetResult()
    # Only the launcher emits Install checkpoints; child output cannot impersonate them.
    if ($Phase -eq 'Verify') {
      [Console]::Out.Write($capturedOut)
      [Console]::Error.Write($capturedErr)
    }
    if ($process.ExitCode -ne 0) { throw "Fixture command failed (exit $($process.ExitCode))." }
  } finally { $process.Dispose() }
}

Invoke-FixtureNode @('-e','if (process.platform !== "win32" || process.version !== "v24.24.0" || process.arch !== "x64") { console.error("Use Windows x64 Node 24.24.0"); process.exit(1) }') $root
if ($Phase -eq 'Install') {
  Write-FixtureInstallStage node-checked
  if (-not (Test-Path -LiteralPath $npmCli -PathType Leaf)) { throw 'Use an official Node installation with bundled npm.' }
  [IO.File]::WriteAllText($userNpm,'')
  [IO.File]::WriteAllText($globalNpm,'')
  $packages = @($npmCli,'install','--prefix',$root,'--registry','https://registry.npmjs.org/',
    '--userconfig',$userNpm,'--globalconfig',$globalNpm,'--cache',$npmCache,
    '--no-audit','--no-fund','--ignore-scripts','--save-exact','@deepseek-ai/dsh@0.3.0-rc.2','playwright@1.61.1')
  Invoke-FixtureNode $packages $root
  Write-FixtureInstallStage npm-finished
  Invoke-FixtureNode @($pwCli,'install','chromium') $root
  Write-FixtureInstallStage chromium-finished
  [IO.File]::WriteAllText($marker,$versionStamp)
  if ([IO.File]::ReadAllText($marker) -cne $versionStamp) { throw 'Synthetic Install stamp could not be confirmed.' }
  Write-FixtureInstallStage install-stamped
} else {
  Invoke-FixtureNode @('--test','tests/test-diary-web-fixture-env.mjs','tests/test-diary-scope.mjs') $repo
  Invoke-FixtureNode @('tests/test-dsh-web-diary-revocation.mjs') $repo
}
