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
function Write-FixtureVerifyStage {
  param([ValidateSet('launcher-entered','stamp-ok','runtime-files-ok','node-checked',
    'portable-tests-ok','web-starting','web-finished')][string]$Stage)
  if ($Phase -eq 'Verify') { [Console]::Out.WriteLine('WHALE51_VERIFY_STAGE: ' + $Stage) }
}
Write-FixtureInstallStage launcher-entered
Write-FixtureVerifyStage launcher-entered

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
  Write-FixtureVerifyStage stamp-ok
  if (-not (Test-Path -LiteralPath $dshBin -PathType Leaf) -or -not (Test-Path -LiteralPath $chromium -PathType Container)) {
    throw 'The pinned host or browser is missing. No download will be attempted during Verify.'
  }
  Write-FixtureVerifyStage runtime-files-ok
}
foreach ($dir in @($fixtureHome,$scratch,$roaming,$local)) {
  [void][IO.Directory]::CreateDirectory($dir)
}

function Invoke-FixtureNode([string[]]$CommandArgs, [string]$WorkingDirectory, [bool]$ForwardWeb = $false) {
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
    if ($ForwardWeb) { $info.Environment['WHALE_DIARY_VERIFY_PROOF'] = 'fixed-v1' }
  }
  foreach ($arg in $CommandArgs) { [void]$info.ArgumentList.Add($arg) }
  $process = [Diagnostics.Process]::Start($info)
  try {
    # Only the final Web child can publish proof. Drain every other output without buffering it.
    $stderr = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    if ($Phase -eq 'Verify' -and $ForwardWeb) {
      $allow = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
      foreach ($stage in @('web-entered','dependencies-ready','child-env-ok','host-version-ok',
          'plugin-installed','host-loopback-ready','browser-launched','page-loaded',
          'workspace-flow-done','chromium-ready','diary-entered')) {
        [void]$allow.Add('WHALE51_VERIFY_STAGE: ' + $stage)
      }
      foreach ($line in @(
          'WEB_DIARY_IMMEDIATE_REVOCATION_OK: owner GET remains available; POST denied without a model request or diary change',
          'WEB_DIARY_GENERATION_OK: restored grant leaves the cancelled result unwritten and accepts a new request',
          'WEB_DIARY_REVOCATION_OK: owner history survives restart; work space denied; ordinary chats in both sessions free of diary text',
          'WEB_DIARY_BLANK_NO_OVERWRITE_OK: one blank reply did not change the owner history'
        )) { [void]$allow.Add($line) }
      # Consume bounded chunks/lines and relay only exact tokens before the child exits.
      $buffer = [char[]]::new(4096)
      $current = [Text.StringBuilder]::new(256)
      $seen = 0
      while (($count = $process.StandardOutput.Read($buffer,0,$buffer.Length)) -gt 0) {
        $seen += $count
        if ($seen -gt 512KB) { throw 'Fixture Web stdout exceeded its diagnostic cap.' }
        for ($i=0; $i -lt $count; $i++) {
          if ($buffer[$i] -eq [char]10) {
            $proofLine = $current.ToString()
            if ($proofLine.EndsWith([char]13)) { $proofLine = $proofLine.Substring(0,$proofLine.Length - 1) }
            if ($allow.Contains($proofLine)) { [Console]::Out.WriteLine($proofLine) }
            elseif ($proofLine.StartsWith('WHALE51_VERIFY_STAGE:',[StringComparison]::Ordinal) -or
                $proofLine.StartsWith('WEB_DIARY_', [StringComparison]::Ordinal)) {
              [Console]::Out.WriteLine('WHALE51_VERIFY_STAGE: invalid-child-proof')
            }
            [void]$current.Clear()
          } else {
            if ($current.Length -ge 4096) { throw 'Fixture Web stdout line exceeded its diagnostic cap.' }
            [void]$current.Append($buffer[$i])
          }
        }
      }
      # Only complete newline-terminated child proof lines are eligible.
      if ($current.Length -ne 0) { throw 'Fixture Web stdout ended with an incomplete line.' }
    } else {
      $stdout = $process.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
      [void]$stdout.GetAwaiter().GetResult()
    }
    $process.WaitForExit()
    [void]$stderr.GetAwaiter().GetResult()
    if ($process.ExitCode -ne 0) { throw "Fixture command failed (exit $($process.ExitCode))." }
  } finally {
    try { if (-not $process.HasExited) { $process.Kill($true) } } catch {}
    $process.Dispose()
  }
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
  Write-FixtureVerifyStage node-checked
  Invoke-FixtureNode @('--test','tests/test-diary-web-fixture-env.mjs','tests/test-diary-scope.mjs') $repo
  Write-FixtureVerifyStage portable-tests-ok
  Write-FixtureVerifyStage web-starting
  Invoke-FixtureNode @('tests/test-dsh-web-diary-revocation.mjs') $repo $true
  Write-FixtureVerifyStage web-finished
}
