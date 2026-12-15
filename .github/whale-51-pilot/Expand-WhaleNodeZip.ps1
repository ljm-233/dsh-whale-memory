# Review-only, no side effects when loaded. Caller must authenticate the exact
# release ZIP SHA-256 on the same open read-only stream, and supply an exclusive,
# already-existing empty destination under its authority. No download or spawn.
function Expand-WhaleNodeZip {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][IO.Stream]$Archive,
        [Parameter(Mandatory)][string]$EmptyDestination
    )
    $ErrorActionPreference = 'Stop'
    $prefix = 'node-v24.24.0-win-x64'
    $expectedNode = '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'
    $nodeName = $prefix + '/node.exe'
    $npmMetaName = $prefix + '/node_modules/npm/package.json'
    $npmEntryName = $prefix + '/node_modules/npm/bin/npm-cli.js'
    $npmLibName = $prefix + '/node_modules/npm/lib/cli.js'
    $maxArchive = 128MB
    $maxFile = 128MB
    $maxExpanded = 512MB
    $maxEntries = 12000
    $maxPaths = 24000
    $buffer = [byte[]]::new(65536)
    $stage = 'archive'
    $zip = $null

    function Test-WzPart([string]$Part) {
        if (-not $Part -or $Part -match '[\u0000-\u001f\u007f\\/:*?"<>|]' -or
            $Part.EndsWith('.') -or $Part.EndsWith(' ')) { return $false }
        $stem = $Part.Split([char]46)[0].TrimEnd([char]32)
        if ($stem -match '^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9\u00B9\u00B2\u00B3]|lpt[1-9\u00B9\u00B2\u00B3])$' -or
            $Part -match '^[^~]{1,6}~[0-9]+(?:\.[^.]{1,3})?$') { return $false }
        return $true
    }

    function Add-WzName($Table, [string]$Key, [bool]$Directory, [bool]$Explicit, $Entry) {
        if ($Table.ContainsKey($Key)) {
            $prior = $Table[$Key]
            if ($prior.Key -cne $Key -or $prior.Directory -ne $Directory -or
                ($Explicit -and $prior.Explicit)) { throw 'zip-policy' }
            if ($Explicit) { $prior.Explicit = $true; $prior.Entry = $Entry }
        } else {
            if ($Table.Count -ge $maxPaths) { throw 'zip-policy' }
            $Table.Add($Key, [pscustomobject]@{
                Key = $Key; Directory = $Directory; Explicit = $Explicit; Entry = $Entry
            })
        }
    }

    function Copy-WzEntry($Entry, [long]$Limit, [IO.Stream]$Sink,
                          [Security.Cryptography.IncrementalHash]$Hasher) {
        if ($Entry.Length -lt 0 -or $Entry.Length -gt $Limit) { throw 'zip-policy' }
        $count = [long]0
        $source = $Entry.Open()
        try {
            while (($n = $source.Read($buffer, 0, $buffer.Length)) -ne 0) {
                if ($n -gt ($Entry.Length - $count) -or $n -gt ($Limit - $count)) { throw 'zip-policy' }
                if ($null -ne $Sink) { $Sink.Write($buffer, 0, $n) }
                if ($null -ne $Hasher) { $Hasher.AppendData($buffer, 0, $n) }
                $count += $n
            }
        } finally { $source.Dispose() }
        if ($count -ne $Entry.Length) { throw 'zip-policy' }
        return $count
    }

    function Get-WzDestination([string]$Spelling) {
        if (-not $IsWindows -or $Spelling -notmatch '^[A-Za-z]:[\\/]') { throw 'zip-policy' }
        $clean = $Spelling.Replace([char]47,[char]92).TrimEnd([char]92)
        $full = [IO.Path]::GetFullPath($clean)
        $volume = [IO.Path]::GetPathRoot($full)
        if ($full.Length -le $volume.Length -or
            -not [string]::Equals($clean,$full,[StringComparison]::OrdinalIgnoreCase)) { throw 'zip-policy' }
        $where = $volume
        $rootItem = [IO.DirectoryInfo]::new($where)
        if (-not $rootItem.Exists -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'zip-policy' }
        foreach ($part in $full.Substring($volume.Length).Split([char]92)) {
            if (-not (Test-WzPart $part)) { throw 'zip-policy' }
            $where = [IO.Path]::Combine($where,$part)
            $item = [IO.DirectoryInfo]::new($where)
            if (-not $item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'zip-policy' }
        }
        $e = [IO.Directory]::EnumerateFileSystemEntries($full).GetEnumerator()
        try { if ($e.MoveNext()) { throw 'zip-policy' } }
        finally { $e.Dispose() }
        return $full
    }

    try {
        if (-not $Archive.CanRead -or -not $Archive.CanSeek -or $Archive.CanWrite -or
            $Archive.Length -lt 1 -or $Archive.Length -gt $maxArchive) { throw 'zip-policy' }
        $Archive.Position = 0
        $zip = [IO.Compression.ZipArchive]::new($Archive,[IO.Compression.ZipArchiveMode]::Read,$true)
        if ($zip.Entries.Count -lt 1 -or $zip.Entries.Count -gt $maxEntries) { throw 'zip-policy' }

        $stage = 'layout'
        $paths = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
        $total = [long]0
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName
            if (-not $name.StartsWith($prefix + '/',[StringComparison]::Ordinal) -or $name.Length -gt 240) { throw 'zip-policy' }
            $isDir = $name.EndsWith('/')
            $key = if ($isDir) { $name.Substring(0,$name.Length - 1) } else { $name }
            $parts = $key.Split([char]47)
            foreach ($part in $parts) { if (-not (Test-WzPart $part)) { throw 'zip-policy' } }
            $attrs = [long]$entry.ExternalAttributes -band 0xFFFFFFFFL
            $type = ($attrs -shr 16) -band 0xF000
            # Reject Windows reparse/device/volume names and Unix links/special files.
            if (($attrs -band 0x448) -or ($isDir -and $type -notin @(0,0x4000)) -or
                (-not $isDir -and (($attrs -band 0x10) -or $type -notin @(0,0x8000)))) { throw 'zip-policy' }
            if ($entry.Length -lt 0 -or $entry.CompressedLength -lt 0 -or
                $entry.CompressedLength -gt $Archive.Length) { throw 'zip-policy' }
            if ($isDir) {
                if ($entry.Length -ne 0) { throw 'zip-policy' }
            } else {
                if ($entry.Length -gt $maxFile -or $entry.Length -gt ($maxExpanded - $total)) { throw 'zip-policy' }
                $total += $entry.Length
            }
            $partial = ''
            for ($i = 0; $i -lt $parts.Count; $i++) {
                if ($i -gt 0) { $partial += '/' }
                $partial += $parts[$i]
                $explicit = $i -eq ($parts.Count - 1)
                Add-WzName $paths $partial ($isDir -or -not $explicit) $explicit $entry
            }
        }

        $stage = 'stock-node'
        if (-not $paths.ContainsKey($nodeName)) { throw 'zip-policy' }
        $node = $paths[$nodeName]
        if ($node.Key -cne $nodeName -or $node.Directory -or $node.Entry.Length -lt 1) { throw 'zip-policy' }
        $h = [Security.Cryptography.IncrementalHash]::CreateHash([Security.Cryptography.HashAlgorithmName]::SHA256)
        try {
            [void](Copy-WzEntry $node.Entry $maxFile $null $h)
            if ([BitConverter]::ToString($h.GetHashAndReset()).Replace('-', '') -ine $expectedNode) { throw 'zip-policy' }
        } finally { $h.Dispose() }

        $stage = 'stock-npm'
        foreach ($required in @($npmMetaName,$npmEntryName,$npmLibName)) {
            if (-not $paths.ContainsKey($required) -or $paths[$required].Key -cne $required -or
                $paths[$required].Directory -or $paths[$required].Entry.Length -lt 1) { throw 'zip-policy' }
        }
        $data = [IO.MemoryStream]::new()
        try {
            [void](Copy-WzEntry $paths[$npmMetaName].Entry 1MB $data $null)
            $json = [Text.UTF8Encoding]::new($false,$true).GetString($data.ToArray())
            $doc = [Text.Json.JsonDocument]::Parse($json)
            try {
                if ($doc.RootElement.GetProperty('name').GetString() -cne 'npm' -or
                    $doc.RootElement.GetProperty('version').GetString() -cne '11.21.3' -or
                    $doc.RootElement.GetProperty('bin').GetProperty('npm').GetString() -cne 'bin/npm-cli.js') { throw 'zip-policy' }
            } finally { $doc.Dispose() }
        } finally { $data.Dispose() }

        $stage = 'destination'
        $root = Get-WzDestination $EmptyDestination
        $stem = $root + [IO.Path]::DirectorySeparatorChar
        function Get-WzTarget([string]$Key) {
            $native = $Key.Replace([char]47,[IO.Path]::DirectorySeparatorChar)
            $target = [IO.Path]::GetFullPath([IO.Path]::Combine($root,$native))
            if (-not $target.StartsWith($stem,[StringComparison]::OrdinalIgnoreCase) -or
                $target.Length -gt 247) { throw 'zip-policy' }
            return $target
        }
        foreach ($record in $paths.Values) { [void](Get-WzTarget $record.Key) }

        $stage = 'extract'
        $dirs = @($paths.Values | Where-Object Directory | Sort-Object { $_.Key.Length })
        foreach ($dir in $dirs) {
            $target = Get-WzTarget $dir.Key
            if ([IO.Directory]::Exists($target) -or [IO.File]::Exists($target)) { throw 'zip-policy' }
            [void][IO.Directory]::CreateDirectory($target)
        }
        $written = [long]0
        foreach ($record in ($paths.Values | Where-Object { -not $_.Directory })) {
            $target = Get-WzTarget $record.Key
            $sink = [IO.FileStream]::new($target,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try {
                $written += Copy-WzEntry $record.Entry ([Math]::Min([long]$maxFile,($maxExpanded - $written))) $sink $null
            } finally { $sink.Dispose() }
        }
        if ($written -ne $total) { throw 'zip-policy' }

        $stage = 'verify-extracted'
        $nodeExe = Get-WzTarget $nodeName
        $nodeHash = Get-FileHash -LiteralPath $nodeExe -Algorithm SHA256 -ErrorAction Stop
        if ($nodeHash.Hash -ine $expectedNode) { throw 'zip-policy' }
        # Private handoff only; never serialize these paths in a public proof.
        return [pscustomobject]@{ NodeExe = $nodeExe; NpmCli = (Get-WzTarget $npmEntryName) }
    } catch {
        throw [IO.InvalidDataException]::new('node-zip-' + $stage)
    } finally {
        if ($null -ne $zip) { $zip.Dispose() }
    }
}
