#requires -Version 5.1
# Native opt-in fixture only. Never invokes the installer or any rendered launcher.
param([switch]$IsolatedGitHubRunner)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
if (-not $IsolatedGitHubRunner -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows') {
    throw 'NOT_RUN: requires explicit opt-in on a disposable GitHub-hosted Windows runner'
}
if ($PSVersionTable.PSEdition -cne 'Desktop' -or
    $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
    throw 'NOT_RUN: native Windows PowerShell 5.1 required'
}

function Assert-PlainItem([string]$Path) {
    if (([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'Unsafe fixture path: reparse point'
    }
}
function Get-TextHash([string]$Text) {
    $hasher = [Security.Cryptography.SHA256]::Create()
    try {
        return ([BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text)))).Replace('-', '').ToLowerInvariant()
    } finally { $hasher.Dispose() }
}
function Assert-That([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

$repo = [IO.Path]::GetDirectoryName($PSScriptRoot)
$runnerRepo = [IO.Path]::GetFullPath($env:GITHUB_WORKSPACE).TrimEnd('\')
Assert-That ([string]::Equals($repo, $runnerRepo, [StringComparison]::OrdinalIgnoreCase)) 'Expected the fixture at GITHUB_WORKSPACE\tests\'
$sourceDir = Join-Path $repo 'scripts'
$source = Join-Path $sourceDir 'install-embed-startup.ps1'
foreach ($path in @($repo, $sourceDir, $source)) { Assert-PlainItem $path }
Assert-That (([IO.FileInfo]::new($source)).Length -lt 4096) 'Unexpected source size'

# Decode the PS source as explicit UTF-8 data, not through the PS5.1 script loader.
$crlf = [string][char]13 + [string][char]10
$sourceText = ([IO.File]::ReadAllText($source, [Text.UTF8Encoding]::new($false, $true))).Replace($crlf, [string][char]10)
$start = [regex]::Matches($sourceText, '(?m)^\$cmd = .*$')
$ends = [regex]::Matches($sourceText, '(?m)^Set-Content -Path \$vbs -Value \$vbsBody -Encoding Unicode$')
Assert-That ($start.Count -eq 1 -and $ends.Count -eq 1 -and $ends[0].Index -gt $start[0].Index) 'Cannot locate the approved Unicode writer fragment'
$writerLine = $ends[0].Value
$fragment = $sourceText.Substring($start[0].Index, $ends[0].Index + $ends[0].Length - $start[0].Index)
$oldWriter = $writerLine.Replace(' -Encoding Unicode', ' -Encoding ASCII')
$controlFragment = $fragment.Substring(0, $fragment.Length - $writerLine.Length) + $oldWriter
Assert-That ((Get-TextHash $fragment) -ceq '9e88c6a22350809c2e07f7711ee97aef54d4e759612d811ceb8ad31eb58be87c') 'Unapproved render fragment'
Assert-That ((Get-TextHash $controlFragment) -ceq '6e675ba84a636d40f8891baa5fc861e8b52b1fef4817c789a62057458634834b') 'Unapproved ASCII control fragment'
# Trusted by exact reviewed hash, not by a command-name blacklist.
$render = [ScriptBlock]::Create($fragment)
$renderAscii = [ScriptBlock]::Create($controlFragment)
$writeUnicode = [ScriptBlock]::Create($writerLine)
$writeAscii = [ScriptBlock]::Create($oldWriter)

$runnerTemp = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')
Assert-That ($runnerTemp -notmatch '[?*\[\]]' -and $runnerTemp -ne [IO.Path]::GetPathRoot($runnerTemp).TrimEnd('\')) 'Unexpected runner temp path'
Assert-PlainItem $runnerTemp
$scratch = Join-Path $runnerTemp ('WhaleEncodingFixture-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $scratch

function Get-FixtureLeaf([string]$Name) {
    Assert-That ($Name -cmatch '^[a-z0-9.-]+\.(bytes|vbs)$') 'Unexpected output leaf'
    Assert-PlainItem $scratch
    $leaf = Join-Path $scratch $Name
    if ([IO.File]::Exists($leaf)) { Assert-PlainItem $leaf }
    return $leaf
}
function Render-Fixture([scriptblock]$ApprovedFragment, [string]$Name,
                        [string]$ModelDir, [string]$Libs, [string]$PythonExe, [string]$ServiceScript) {
    Assert-That ($Name.EndsWith('.bytes', [StringComparison]::Ordinal)) 'Rendered launcher must not be executable'
    $vbs = Get-FixtureLeaf $Name
    [int]$Port = 8377
    & $ApprovedFragment
    Assert-PlainItem $vbs
}
function Invoke-DecoderFixture {
    param([Parameter(Mandatory=$true)][ValidateSet('Ascii','Unicode')][string]$Mode)
    # Neither source nor path is an input to this function.
    $Unicode = $Mode -ceq 'Unicode'
    if ($Unicode) {
        $literal = ([string][char]0x6D4B) + ([string][char]0x8BD5)
        $Name = 'decode-only.vbs'
        $Marker = 'WSH_UTF16_SOURCE_OK'
        $vbsBody = @('Option Explicit',
            ('If StrComp("{0} path", ChrW(27979) & ChrW(35797) & " path", vbBinaryCompare) <> 0 Then WScript.Quit 38' -f $literal),
            'WScript.Echo "WSH_UTF16_SOURCE_OK"', 'WScript.Quit 0') -join $crlf
    } else {
        $Name = 'ascii-control.vbs'
        $Marker = 'WSH_ASCII_CONTROL_OK'
        $vbsBody = @('Option Explicit',
            'If StrComp("plain path", "plain path", vbBinaryCompare) <> 0 Then WScript.Quit 37',
            'WScript.Echo "WSH_ASCII_CONTROL_OK"', 'WScript.Quit 0') -join $crlf
    }
    $vbs = Get-FixtureLeaf $Name
    if ($Unicode) {
        & $writeUnicode
        [byte[]]$expected = [byte[]]@(0xff, 0xfe) + $strictUtf16.GetBytes($vbsBody + $crlf)
    } else {
        & $writeAscii
        [byte[]]$expected = [Text.Encoding]::ASCII.GetBytes($vbsBody + $crlf)
    }
    Assert-PlainItem $vbs
    $actual = [IO.File]::ReadAllBytes($vbs)
    Assert-That ([Convert]::ToBase64String($actual) -ceq [Convert]::ToBase64String($expected)) 'Unsafe or unexpected decoder fixture bytes'
    # The only WSH process in the test. Its source was built independently above;
    # never read or transform rendered *.bytes here.
    $cscript = Join-Path ([Environment]::SystemDirectory) 'cscript.exe'
    if (-not ([IO.File]::Exists($cscript))) { throw 'NOT_RUN: cscript missing' }
    $lines = @(& $cscript '//B' '//NoLogo' '//T:10' $vbs)
    $result = $LASTEXITCODE
    if ($result -ne 0 -or $lines.Count -ne 1 -or [string]$lines[0] -cne $Marker) {
        if (-not $Unicode) { throw 'NOT_RUN: the plain VBScript engine control did not execute successfully' }
        throw 'FAIL: VBScript ran the ASCII control but did not confirm Unicode source'
    }
    Write-Output $Marker
}

$safeFiles = @('baseline.bytes','unicode.bytes','without-libs.bytes','ascii-control.vbs','decode-only.vbs')
$madeDirs = @()
$strictUtf16 = [Text.UnicodeEncoding]::new($false, $false, $true)
try {
    $cjk = ([string][char]0x6D4B) + ([string][char]0x8BD5)
    $model = Join-Path $scratch ($cjk + ' model')
    $libs = Join-Path $scratch ($cjk + ' libs')
    $pythonPath = Join-Path $scratch ($cjk + ' fake python.exe')
    $servicePath = Join-Path $scratch ($cjk + ' fake service.py')
    foreach ($name in @($model,$libs)) {
        $null = New-Item -ItemType Directory -Path $name
        $madeDirs += $name
    }

    Render-Fixture $renderAscii 'baseline.bytes' $model $libs $pythonPath $servicePath
    $baseBytes = [IO.File]::ReadAllBytes((Get-FixtureLeaf 'baseline.bytes'))
    $ascii = [Text.Encoding]::ASCII.GetString($baseBytes)
    foreach ($value in @($model,$libs,$pythonPath,$servicePath)) {
        Assert-That (-not $ascii.Contains($value)) 'Negative control did not expose lost path characters'
    }

    Render-Fixture $render 'unicode.bytes' $model $libs $pythonPath $servicePath
    $bytes = [IO.File]::ReadAllBytes((Get-FixtureLeaf 'unicode.bytes'))
    Assert-That ($bytes.Length -gt 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) 'UTF-16LE BOM missing'
    $decoded = $strictUtf16.GetString($bytes, 2, ($bytes.Length - 2))
    $expectedCommand = ('$env:WHALE_MODEL_DIR=''{0}''; $env:EMBED_PORT=''8377''; $env:PYTHONPATH=''{1}''; & ''{2}'' ''{3}''' -f $model,$libs,$pythonPath,$servicePath)
    $expectedLine = ('sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -Command ""{0}""", 0, False' -f $expectedCommand)
    Assert-That (($decoded -split '\r?\n') -ccontains $expectedLine) 'Rendered launch command changed or lost path characters'

    $plainModel = Join-Path $scratch 'ascii model'
    $plainPython = Join-Path $scratch 'fake-python.exe'
    $plainService = Join-Path $scratch 'fake-service.py'
    Render-Fixture $render 'without-libs.bytes' $plainModel '' $plainPython $plainService
    $plainBytes = [IO.File]::ReadAllBytes((Get-FixtureLeaf 'without-libs.bytes'))
    Assert-That ($plainBytes.Length -gt 2 -and $plainBytes[0] -eq 0xff -and $plainBytes[1] -eq 0xfe) 'ASCII input lost the UTF-16LE output BOM'
    $plain = $strictUtf16.GetString($plainBytes, 2, ($plainBytes.Length - 2))
    $plainCommand = ('$env:WHALE_MODEL_DIR=''{0}''; $env:EMBED_PORT=''8377''; & ''{1}'' ''{2}''' -f $plainModel,$plainPython,$plainService)
    $plainLine = ('sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -Command ""{0}""", 0, False' -f $plainCommand)
    Assert-That (($plain -split '\r?\n') -ccontains $plainLine) 'ASCII path launch command changed or unexpectedly adds libraries'
    Write-Output 'PS51_RENDER_BYTES_OK'

    Invoke-DecoderFixture -Mode Ascii
    Invoke-DecoderFixture -Mode Unicode
} finally {
    # Remove owned named files only. Non-recursive deletion refuses unknown files.
    Assert-PlainItem $scratch
    foreach ($leaf in $safeFiles) {
        $path = Get-FixtureLeaf $leaf
        if ([IO.File]::Exists($path)) { [IO.File]::Delete($path) }
    }
    foreach ($path in $madeDirs) {
        Assert-PlainItem $path
        [IO.Directory]::Delete($path, $false)
    }
    [IO.Directory]::Delete($scratch, $false)
}
Write-Output 'WINDOWS_UNICODE_LAUNCHER_FIXTURE_OK'
