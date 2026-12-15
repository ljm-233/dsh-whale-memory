# Isolated RC.2 diary Web verification on Windows

The Windows Core job already checks synthetic SQLite, NTFS junctions and hard links. It cannot verify the native DSH Web owner route, session recording, Chromium or restart. Linux Web coverage and the Windows-shaped environment tests also do not establish native Windows Web acceptance.

## Two independent phases

Use PowerShell 7+, Windows x64 Node 24.24.0, and a disposable Windows VM/account or a sanctioned ephemeral Actions runner. Do not copy an existing DSH profile, token, browser profile, credentials or database. The fixture itself generates placeholder messages and model results.

For a separately approved native run, use the reviewed **filtered output adapter**, not a direct invocation of the PowerShell launcher. Keep the adapter outside the pinned source archive. Set `$pinnedFixtureRoot` to a private, one-use temp source directory with no concurrent writers, and `$reviewedAdapter` to the matching reviewed adapter. The adapter verifies the source pin first and creates a separate temporary runtime for both phases. Pin-to-launch is not race-free.

```powershell
& $verifiedNode $reviewedAdapter --run-isolated-win32 --fixture-root $pinnedFixtureRoot
exit $LASTEXITCODE
```

**Install** is the only download phase. It installs official `@deepseek-ai/dsh@0.3.0-rc.2` and `playwright@1.61.1` from the public npm registry, with empty npm config, no inherited auth, no lifecycle scripts, and no audit; Playwright downloads its matching Chromium. **Verify** requires this exact provisioned runtime, never invokes npm installation, and passes offline npm settings through to the DSH test process as a fail-safe. Execution uses Node argument lists and a path containing spaces.

The adapter supplies the same absolute Node executable to both phases via `-NodeExecutable`; the launcher does not search PATH for Node. Set `$verifiedNode` to the absolute executable of the runner’s approved Windows x64 Node 24.24.0 installation, verified together with its original bundled npm. Do not invoke the launcher directly or substitute bare `node`. An executable-path check is not a substitute for establishing that installation’s provenance.

The fixture asserts the child resolves a temporary OS home and temporary directory; DSH, Agents, application data and browser profiles are isolated. The browser context blocks requests outside the loopback origin, service workers are disabled, and DSH is configured with a dummy key and a loopback-only mock provider. This is application-level isolation, not an OS egress firewall. For a hard network prohibition, run Verify in a disposable VM with its external network disabled after setup, or use a runner under an explicitly approved egress policy. Standard hosted runners have Internet access by default. Do not change system-wide firewall rules or policies from this script.

### Acceptable shared proof

The matching pinned adapter must report **Install exit 0, ordered Install checkpoints through `install-stamped`, Verify exit 0**, and all four fixed markers exactly once in Verify stdout. On failure it publishes only the last confirmed phase checkpoint and a fixed stop class, not child output. Verify separates the runtime stamp and files, Node version, portable tests, and the final Web child through dependency load, isolated environment, host, Chromium and diary assertions. Its success requires the Web child to finish, not just all marker strings. The RC.2 test pins the workspace controller’s Documents directory inside the disposable Home and checks both persisted session workspaces. The chooser distinguishes a selected default workspace, an existing menu entry and the first-use directory dialog. Only that last path adopts the same known fixture directory; a restart does not create a new workspace.

- `WEB_DIARY_IMMEDIATE_REVOCATION_OK`
- `WEB_DIARY_GENERATION_OK`
- `WEB_DIARY_REVOCATION_OK`
- `WEB_DIARY_BLANK_NO_OVERWRITE_OK`

The last marker only proves the blank/no-overwrite stage: one mocked blank reply, a rejected write, and the same saved history afterward. It does not prove the full pilot by itself. The historical three-marker result does not pass this candidate's gate, even if both phases exited 0. Raw PowerShell launcher stdout/stderr is not acceptable shared proof, even when it contains all marker names; keep it private even on failure. Share only the pinned candidate identifier and the adapter's fixed phase, exit code and per-marker counts. Do not upload paths, server URLs, browser profiles, cookies, message traces or temporary databases.

The restart test concerns persisted behavior, not graceful Windows signal handling. Real QQ/private labels, physical ownership and permission to enable on a real profile are separate gates.

## Proposed sanctioned Actions trial

Keep this separate from the existing required jobs until a native run proves it reliable. A new optional Windows job can use `windows-latest`, 15 minutes, inherited repository-approved checkout/setup-node pins, `contents: read`, checkout with no persisted credentials, and the filtered adapter above; do not publish launcher logs. Do not use `pull_request_target` or provide secrets. For the first run use an approved dedicated branch push or ordinary PR event allowed by repository policy. A newly proposed workflow cannot rely on the UI's manual dispatch before the workflow file exists on the default branch. A Windows runner is feasible without a production profile; that has not yet been demonstrated for this candidate. Portable only costs less but does not exercise the host boundary.

References: [GitHub hosted Windows runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners); [default runner network access](https://docs.github.com/en/actions/concepts/runners/private-networking); [workflow trigger behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch); [Playwright browsers](https://playwright.dev/docs/browsers#install-browsers).
