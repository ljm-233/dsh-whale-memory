// Local-only #51 four-marker review candidate (da7abc3 + reviewed overlay).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { publicFixturePin, verifiedFixture } from './diary-windows-fixture-pin.mjs'

export const proofLines = Object.freeze({
  WEB_DIARY_IMMEDIATE_REVOCATION_OK: 'owner GET remains available; POST denied without a model request or diary change',
  WEB_DIARY_GENERATION_OK: 'restored grant leaves the cancelled result unwritten and accepts a new request',
  WEB_DIARY_REVOCATION_OK: 'owner history survives restart; work space denied; ordinary chats in both sessions free of diary text',
  WEB_DIARY_BLANK_NO_OVERWRITE_OK: 'one blank reply did not change the owner history',
})
const names = Object.keys(proofLines)
const markerFor = new Map(names.map(name => [name + ': ' + proofLines[name], name]))
const installPrefix = 'WHALE51_INSTALL_STAGE: '
const verifyPrefix = 'WHALE51_VERIFY_STAGE: '
export const installStages = Object.freeze(['launcher-entered', 'node-checked', 'npm-finished',
  'chromium-finished', 'install-stamped'])
export const verifyStages = Object.freeze(['launcher-entered','stamp-ok','runtime-files-ok','node-checked',
  'portable-tests-ok','web-starting','web-entered','dependencies-ready','child-env-ok','host-version-ok',
  'plugin-installed','host-loopback-ready','browser-launched','page-loaded','workspace-flow-done',
  'chromium-ready','diary-entered','web-finished'])
const empty = phase => ({ phase, exit: null, markers: Object.fromEntries(names.map(name => [name, 0])),
  [phase === 'Install' ? 'install' : 'verify']: { last: null, stop: 'preflight-denied' },
})
const validExit = code => Number.isSafeInteger(code) && code >= 0 && code <= 0xffff_ffff

function collectPhase(phase, launch, timeoutMs, maxStdoutBytes) {
  return new Promise(resolve => {
    const row = empty(phase)
    const install = phase === 'Install'
    const stages = install ? installStages : verifyStages
    const checkpoint = install ? installPrefix : verifyPrefix
    const field = install ? 'install' : 'verify'
    let child, timer, done = false, line = '', bytes = 0, completed = 0, wrongOrder = false
    const inspect = raw => {
      const cleaned = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (cleaned.startsWith(checkpoint.slice(0,-1))) {
        if (wrongOrder || completed >= stages.length ||
            cleaned !== checkpoint + stages[completed]) wrongOrder = true
        else completed++
        return
      }
      if (install) return
      const name = markerFor.get(cleaned)
      if (name !== undefined) {
        if (wrongOrder || stages[completed - 1] !== 'diary-entered') wrongOrder = true
        else row.markers[name]++
      }
    }
    const finish = (code, abort = false, stop = null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (abort && child) {
        try { child.stdout?.destroy() } catch {}
        try { child.kill() } catch {}
      }
      row.exit = validExit(code) ? code : null
      row[field] = {
        last: stages[completed - 1] ?? null,
        stop: wrongOrder ? 'invalid-evidence' : stop ??
          (row.exit === null ? 'no-exit' : row.exit !== 0 ? 'process-exit' :
            completed !== stages.length ? 'missing-evidence' : null),
      }
      resolve(row)
    }

    try {
      child = launch(phase)
      child.once('error', () => finish(null, true, 'spawn-error'))
      if (!child.stdout) return finish(null, true, 'missing-stream')
      child.stdout.once('error', () => finish(null, true, 'stream-error'))
      child.stdout.on('data', chunk => {
        if (done) return
        bytes += chunk.length
        if (bytes > maxStdoutBytes) return finish(null, true, 'output-limit')
        const lines = (line + chunk.toString('utf8')).split('\n')
        line = lines.pop()
        for (const raw of lines) inspect(raw)
      })
      child.once('close', code => {
        if (done) return
        inspect(line)
        finish(code)
      })
      timer = setTimeout(() => finish(null, true, 'timeout'), timeoutMs)
    } catch {
      finish(null, true, 'spawn-error')
    }
  })
}

async function runPilot(launch, {
  timeoutMs = { Install: 8 * 60_000, Verify: 5 * 60_000 }, maxStdoutBytes = 512 * 1024,
} = {}) {
  const install = await collectPhase('Install', launch, timeoutMs.Install, maxStdoutBytes)
  if (install.exit !== 0 || install.install.stop !== null) return { ok: false, rows: [install] }
  const verify = await collectPhase('Verify', launch, timeoutMs.Verify, maxStdoutBytes)
  const ok = verify.exit === 0 && verify.verify.stop === null && names.every(name => verify.markers[name] === 1)
  return { ok, rows: [install, verify] }
}

function launcherEnvironment() {
  const keys = Object.keys(process.env)
  return Object.fromEntries(['PATH', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'RUNNER_TEMP', 'TEMP', 'TMP']
    .flatMap(name => {
      const key = keys.find(k => k.toLowerCase() === name.toLowerCase())
      return key === undefined ? [] : [[name, process.env[key]]]
    }))
}

export function windowsLauncher({ root, base }, { launch = spawn, node = process.execPath } = {}) {
  const env = launcherEnvironment()
  const runtime = join(base, 'whale diary test ' + randomUUID())
  const script = join(root, 'tests', 'run-diary-web-windows.ps1')
  return phase => launch('pwsh.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, '-Phase', phase, '-RuntimeRoot', runtime, '-NodeExecutable', node,
  ], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
}

export async function gatedPilot(args, {
  platform = process.platform, temp = () => launcherEnvironment().RUNNER_TEMP || tmpdir(),
  pin = publicFixturePin, makeLaunch = windowsLauncher, limits,
} = {}) {
  const rejected = { ok: false, rows: [empty('Install')] }
  if (platform !== 'win32' || args.length !== 3 ||
      args[0] !== '--run-isolated-win32' || args[1] !== '--fixture-root') return rejected
  try {
    const checked = verifiedFixture(args[2], temp(), pin)
    return await runPilot(makeLaunch(checked), limits)
  } catch {
    return rejected
  }
}

async function main() {
  const result = await gatedPilot(process.argv.slice(2))
  process.stdout.on('error', () => { process.exitCode = 1 })
  for (const row of result.rows) process.stdout.write(JSON.stringify(row) + '\n')
  process.exitCode = result.ok ? 0 : 1
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main()
