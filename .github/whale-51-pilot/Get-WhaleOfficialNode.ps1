# Review-only; defining/loading this function does not download or execute code.
# The caller must separately authorize the network step and load the exact reviewed
# Expand-WhaleNodeZip helper (Git blob 5a6252c...). Do not print the result object:
# both paths are private to the calling, exclusive hosted job.
function Get-WhaleOfficialNodeToolchain {
    [CmdletBinding()] param()

    $ErrorActionPreference = 'Stop'
    $url = [Uri]::new('https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip')
    $expectedZip = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
    $maxCompressed = [long]128MB
    $budget = [TimeSpan]::FromSeconds(120)
    $stage = 'scope'
    $handler = $client = $request = $response = $cancel = $network = $writer = $verifiedStream = $null

    try {
        if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or
            $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_ARCH -cne 'X64') {
            throw 'provision'
        }

        $stage = 'destination'
        if ($env:RUNNER_TEMP -notmatch '^[A-Za-z]:[\\/]') { throw 'provision' }
        $spelling = $env:RUNNER_TEMP.Replace([char]47,[char]92).TrimEnd([char]92)
        $temp = [IO.Path]::GetFullPath($spelling)
        $volume = [IO.Path]::GetPathRoot($temp)
        if ($temp.Length -le $volume.Length -or
            -not [string]::Equals($temp,$spelling,[StringComparison]::OrdinalIgnoreCase)) { throw 'provision' }
        $cursor = $volume
        $container = [IO.DirectoryInfo]::new($cursor)
        if (-not $container.Exists -or ($container.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'provision' }
        foreach ($part in $temp.Substring($volume.Length).Split([char]92)) {
            if (-not $part -or $part.EndsWith('.') -or $part.EndsWith(' ') -or
                $part -match '[\u0000-\u001f\u007f\\/:*?"<>|]') { throw 'provision' }
            $cursor = [IO.Path]::Combine($cursor,$part)
            $container = [IO.DirectoryInfo]::new($cursor)
            if (-not $container.Exists -or ($container.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'provision' }
        }

        # A short random child in an exclusive hosted-job temp, not an ACL or a
        # defense against a concurrent privileged writer. Fail on any collision.
        $token = [Guid]::NewGuid().ToString('N').Substring(0,16)
        $base = [IO.Path]::Combine($temp,'w51-' + $token)
        if ([IO.Directory]::Exists($base) -or [IO.File]::Exists($base)) { throw 'provision' }
        $owned = [IO.Directory]::CreateDirectory($base)
        if ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'provision' }
        $archivePath = [IO.Path]::Combine($owned.FullName,'official.zip')
        $stock = [IO.Path]::Combine($owned.FullName,'stock')
        if ([IO.Directory]::Exists($stock) -or [IO.File]::Exists($stock)) { throw 'provision' }
        $empty = [IO.Directory]::CreateDirectory($stock)
        if ($empty.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'provision' }
        $writer = [IO.FileStream]::new($archivePath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None,
                                       65536,[IO.FileOptions]::Asynchronous)

        $stage = 'response'
        $handler = [Net.Http.HttpClientHandler]::new()
        $handler.AllowAutoRedirect = $false
        $handler.UseCookies = $false
        $handler.UseProxy = $false
        $handler.UseDefaultCredentials = $false
        $handler.AutomaticDecompression = [Net.DecompressionMethods]::None
        $client = [Net.Http.HttpClient]::new($handler,$false)
        $client.Timeout = $budget
        $cancel = [Threading.CancellationTokenSource]::new($budget)
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get,$url)
        $response = $client.SendAsync($request,[Net.Http.HttpCompletionOption]::ResponseHeadersRead,
                                      $cancel.Token).GetAwaiter().GetResult()
        if ($response.StatusCode -ne [Net.HttpStatusCode]::OK -or
            $response.RequestMessage.RequestUri.AbsoluteUri -cne $url.AbsoluteUri -or
            $response.Content.Headers.ContentEncoding.Count -ne 0) { throw 'provision' }
        $declared = $response.Content.Headers.ContentLength
        if ($null -ne $declared -and ($declared -lt 1 -or $declared -gt $maxCompressed)) { throw 'provision' }

        $stage = 'stream'
        # Use the parameterless overload for PowerShell 7.0/.NET Core 3.1.
        # This stock handler with ResponseHeadersRead exposes the body as a stream.
        $remain = $budget - $clock.Elapsed
        if ($remain -le [TimeSpan]::Zero) { throw 'provision' }
        $streamTask = $response.Content.ReadAsStreamAsync()
        if (-not $streamTask.Wait($remain)) { throw 'provision' }
        $network = $streamTask.GetAwaiter().GetResult()
        $buffer = [byte[]]::new(65536)
        $received = [long]0
        while ($true) {
            $cancel.Token.ThrowIfCancellationRequested()
            $n = $network.ReadAsync($buffer,0,$buffer.Length,$cancel.Token).GetAwaiter().GetResult()
            if ($n -eq 0) { break }
            if ($n -gt ($maxCompressed - $received) -or
                ($null -ne $declared -and $n -gt ($declared - $received))) { throw 'provision' }
            [void]$writer.WriteAsync($buffer,0,$n,$cancel.Token).GetAwaiter().GetResult()
            $received += $n
        }
        if ($received -lt 1 -or ($null -ne $declared -and $received -ne $declared) -or
            $clock.Elapsed -ge $budget) { throw 'provision' }

        $stage = 'archive-pin'
        $writer.Dispose()
        $writer = $null
        # The writer is closed only before verification. From here on, verify
        # the truly read-only FileStream and pass that SAME handle, never reopen it.
        $verifiedStream = [IO.FileStream]::new($archivePath,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        if ($verifiedStream.Length -ne $received -or $verifiedStream.Length -gt $maxCompressed) { throw 'provision' }
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $digest = [BitConverter]::ToString($sha.ComputeHash($verifiedStream)).Replace('-', '') }
        finally { $sha.Dispose() }
        if ($digest -ine $expectedZip) { throw 'provision' }
        $verifiedStream.Position = 0

        $stage = 'extract'
        # Caller keeps the returned NodeExe/NpmCli in process; this function never
        # starts them, never prints them, and never removes any existing files.
        return (Expand-WhaleNodeZip -Archive $verifiedStream -EmptyDestination $empty.FullName)
    } catch {
        # Never relay raw path, URL, HTTP headers, data, environment or exception.
        $candidate = $_.Exception.Message
        if ($stage -ceq 'extract' -and $candidate -cmatch '^node-zip-(archive|layout|stock-node|stock-npm|destination|extract|verify-extracted)$') {
            throw [IO.InvalidDataException]::new($candidate)
        }
        throw [IO.InvalidDataException]::new('node-provision-' + $stage)
    } finally {
        # These are caller-owned per-invocation handles. Job-temp disposal is the
        # caller's responsibility, including an abandoned partial destination.
        foreach ($item in @($verifiedStream,$writer,$network,$response,$request,$cancel,$client,$handler)) {
            if ($null -ne $item) {
                try { $item.Dispose() } catch {}
            }
        }
    }
}
