# Isolated RC.2 diary Web verification on Windows

The Windows Core job already checks synthetic SQLite, NTFS junctions and hard links. It cannot verify the native DSH Web owner route, session recording, Chromium or restart. Linux Web coverage and the Windows-shaped environment tests also do not establish native Windows Web acceptance.

## Two independent phases

Use PowerShell 7+, Windows Node 24.24.0, and a disposable Windows VM/account or a sanctioned ephemeral Actions runner. Do not copy an existing DSH profile, token, browser profile, credentials or database. The fixture itself generates placeholder messages and model results. A new prefix below Windows temporary storage or `RUNNER_TEMP` is mandatory:

```powershell
$parent = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$fixture = Join-Path $parent ('whale diary test ' + [Guid]::NewGuid().ToString('N'))
pwsh -NoProfile -File tests/run-diary-web-windows.ps1 -Phase Install -RuntimeRoot $fixture
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pwsh -NoProfile -File tests/run-diary-web-windows.ps1 -Phase Verify -RuntimeRoot $fixture
exit $LASTEXITCODE
```

**Install** is the only download phase. It installs official `@deepseek-ai/dsh@0.3.0-rc.2` and `playwright@1.61.1` from the public npm registry, with empty npm config, no inherited auth, no lifecycle scripts, and no audit; Playwright downloads its matching Chromium. **Verify** requires this exact provisioned runtime, never invokes npm installation, and passes offline npm settings through to the DSH test process as a fail-safe. Execution uses Node argument lists and a path containing spaces.

The fixture asserts the child resolves a temporary OS home and temporary directory; DSH, Agents, application data and browser profiles are isolated. The browser context blocks requests outside the loopback origin, service workers are disabled, and DSH is configured with a dummy key and a loopback-only mock provider. This is application-level isolation, not an OS egress firewall. For a hard network prohibition, run Verify in a disposable VM with its external network disabled after setup, or use a runner under an explicitly approved egress policy. Standard hosted runners have Internet access by default. Do not change system-wide firewall rules or policies from this script.

Expected Web evidence: `WEB_DIARY_IMMEDIATE_REVOCATION_OK`, `WEB_DIARY_GENERATION_OK`, and `WEB_DIARY_REVOCATION_OK`. Use sanitized statuses and marker evidence only, never upload the browser profile, cookies, raw server URLs, message traces, or temp databases. The restart tests persisted behavior, not graceful Windows signal handling. Real QQ/private labels, physical ownership and permission to enable on a real profile are separate gates.

## Proposed sanctioned Actions trial

Keep this separate from the existing required jobs until a native run proves it reliable. A new optional Windows job can use `windows-latest`, 15 minutes, inherited repository-approved checkout/setup-node pins, `contents: read`, checkout with no persisted credentials, and the PowerShell steps above. Do not use `pull_request_target` or provide secrets. For the first run use an approved dedicated branch push or ordinary PR event allowed by repository policy. A newly proposed workflow cannot rely on the UI's manual dispatch before the workflow file exists on the default branch. A Windows runner is feasible without a production profile; that has not yet been demonstrated for this candidate. Portable only costs less but does not exercise the host boundary.

References: [GitHub hosted Windows runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners); [default runner network access](https://docs.github.com/en/actions/concepts/runners/private-networking); [workflow trigger behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch); [Playwright browsers](https://playwright.dev/docs/browsers#install-browsers).
