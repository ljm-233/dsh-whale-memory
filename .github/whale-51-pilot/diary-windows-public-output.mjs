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
const empty = phase => ({ phase, exit: null, markers: Object.fromEntries(names.map(name => [name, 0])) })
const validExit = code => Number.isSafeInteger(code) && code >= 0 && code <= 0xffff_ffff

function collectPhase(phase, launch, timeoutMs, maxStdoutBytes) {
  return new Promise(resolve => {
    const row = empty(phase)
    let child, timer, done = false, line = '', bytes = 0
    const inspect = raw => {
      if (phase !== 'Verify') return
      const name = markerFor.get(raw.endsWith('\r') ? raw.slice(0, -1) : raw)
      if (name !== undefined) row.markers[name]++
    }
    const finish = (code, abort = false) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (abort && child) {
        try { child.stdout?.destroy() } catch {}
        try { child.kill() } catch {}
      }
      row.exit = validExit(code) ? code : null
      resolve(row)
    }

    try {
      child = launch(phase)
      child.once('error', () => finish(null, true))
      if (!child.stdout) return finish(null, true)
      child.stdout.once('error', () => finish(null, true))
      child.stdout.on('data', chunk => {
        if (done) return
        bytes += chunk.length
        if (bytes > maxStdoutBytes) return finish(null, true)
        const lines = (line + chunk.toString('utf8')).split('\n')
        line = lines.pop()
        for (const raw of lines) inspect(raw)
      })
      child.once('close', code => {
        if (done) return
        inspect(line)
        finish(code)
      })
      timer = setTimeout(() => finish(null, true), timeoutMs)
    } catch {
      finish(null, true)
    }
  })
}

async function runPilot(launch, {
  timeoutMs = { Install: 8 * 60_000, Verify: 5 * 60_000 }, maxStdoutBytes = 512 * 1024,
} = {}) {
  const install = await collectPhase('Install', launch, timeoutMs.Install, maxStdoutBytes)
  if (install.exit !== 0) return { ok: false, rows: [install] }
  const verify = await collectPhase('Verify', launch, timeoutMs.Verify, maxStdoutBytes)
  const ok = verify.exit === 0 && names.every(name => verify.markers[name] === 1)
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

function windowsLauncher({ root, base }) {
  const env = launcherEnvironment()
  const runtime = join(base, 'whale diary test ' + randomUUID())
  const script = join(root, 'tests', 'run-diary-web-windows.ps1')
  return phase => spawn('pwsh.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, '-Phase', phase, '-RuntimeRoot', runtime,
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
