import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { TextDecoder } from 'node:util'

const workflowPath = '.github/workflows/whale-51-native-zip-pilot.yml'
const sidecarDir = '.github/whale-51-pilot/'
const adapterName = 'diary-windows-public-output.mjs'
const gateName = 'diary-windows-fixture-pin.mjs'
const extras = new Map([
  [workflowPath, null],
  [sidecarDir + 'stage-exact-pilot.mjs', null],
  [sidecarDir + 'Expand-WhaleNodeZip.ps1', null], // pinned by outer workflow before any Node process
  [sidecarDir + 'Get-WhaleOfficialNode.ps1', null], // pinned by outer workflow before any Node process
  [sidecarDir + adapterName, '5526778379729bc8bc360b3fa4f57227288d06ab1a96c58a1bbb5b6b2d49b9a5'],
  [sidecarDir + gateName, 'c2f6a92002cbaf2545229ffe0d9415f3a6d3a42939226712e78dbe6170c7645f'],
])
// Digest of [relative path, Git mode, blob OID] for all 267 files in reviewed
// source tree 1cb4db0…, sorted by exact path. Pilot wrapper files above are excluded.
const catalogPin = '64d5c4797b7325994a2f64edbc53ec40fe7e0ccd32422b932636c84dc8e0006e'
const maxBlobBytes = 512 * 1024
const maxBatchBytes = 8 * 1024 * 1024
const digest = (algo, bytes) => createHash(algo).update(bytes).digest('hex')
const fail = () => { throw new Error('Pilot preflight rejected') }
const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
const sha1 = /^[a-f0-9]{40}$/
const fixedMarkers = [
  'WEB_DIARY_IMMEDIATE_REVOCATION_OK', 'WEB_DIARY_GENERATION_OK',
  'WEB_DIARY_REVOCATION_OK', 'WEB_DIARY_BLANK_NO_OVERWRITE_OK',
]
const rejected = stop => ({
  phase: 'Install', exit: null, markers: Object.fromEntries(fixedMarkers.map(marker => [marker, 0])),
  install: { last: null, stop },
})
const samePath = (a, b) => sep === '\\' ? a.toLowerCase() === b.toLowerCase() : a === b

function trustedDirectory(arg) {
  if (typeof arg !== 'string' || !isAbsolute(arg)) fail()
  if (sep === '\\' && !/^[a-z]:\\/i.test(arg)) fail()
  const full = resolve(arg)
  const info = lstatSync(full)
  if (samePath(full, parse(full).root) || !info.isDirectory() || info.isSymbolicLink() ||
      !samePath(realpathSync.native(full), full)) fail()
  return full
}

function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    ['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TMP', 'TEMP', 'LANG', 'LC_ALL']
      .includes(k.toUpperCase())))
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
}

function git(repo, args, input) {
  const result = spawnSync('git', args, { cwd: repo, env: gitEnv(), input, windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'], timeout: 30_000, maxBuffer: maxBatchBytes })
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) fail()
  return result.stdout
}

function safePath(path) {
  return path.split('/').every(piece => piece.length > 0 && piece !== '.' && piece !== '..' &&
    !piece.endsWith('.') && !piece.endsWith(' ') && !/^\.git$/i.test(piece) &&
    !/[\u0000-\u001f\\:*?"<>|]/u.test(piece) &&
    !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(piece))
}

function trackedPaths(contents) {
  const fields = decode(contents).split('\0')
  if (fields.pop() !== '' || fields.length !== 267 + extras.size) fail()
  const source = [], sidecars = new Map(), seen = new Map()
  for (const field of fields) {
    const split = field.indexOf('\t')
    const parts = /^(100644|100755) blob ([a-f0-9]{40})$/.exec(field.slice(0, split))
    const path = field.slice(split + 1)
    if (split < 0 || !parts || !safePath(path)) fail()
    const [, mode, oid] = parts
    const pathParts = path.split('/')
    for (let depth = 1; depth <= pathParts.length; depth++) {
      const prefix = pathParts.slice(0, depth).join('/')
      const kind = depth === pathParts.length ? 'file' : 'dir'
      const folded = prefix.toLowerCase(), prior = seen.get(folded)
      if (prior && (prior.prefix !== prefix || prior.kind !== kind || kind === 'file')) fail()
      seen.set(folded, { prefix, kind })
    }
    if (extras.has(path)) {
      if (mode !== '100644') fail()
      sidecars.set(path, oid)
    } else source.push([path, mode, oid])
  }
  source.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  if (sidecars.size !== extras.size || digest('sha256', JSON.stringify(source)) !== catalogPin) fail()
  return { source, sidecars }
}

function checkedBlobs(repo, casIds) {
  // Request only catalog-verified source blobs and the two digest-pinned drivers.
  const input = Buffer.from(casIds.join('\n') + '\n')
  const data = git(repo, ['cat-file', '--batch'], input)
  const blobs = new Map()
  let offset = 0
  for (const oid of casIds) {
    const newline = data.indexOf(10, offset)
    if (newline < offset || newline - offset > 100) fail()
    const header = /^([a-f0-9]{40}) blob (0|[1-9][0-9]*)$/.exec(data.toString('ascii', offset, newline))
    if (!header || header[1] !== oid) fail()
    const size = Number(header[2]), start = newline + 1, end = start + size
    if (!Number.isSafeInteger(size) || size > maxBlobBytes || data[end] !== 10) fail()
    const bytes = data.subarray(start, end)
    const gitObject = Buffer.concat([Buffer.from('blob ' + size + '\0'), bytes])
    if (digest('sha1', gitObject) !== oid) fail()
    blobs.set(oid, bytes)
    offset = end + 1
  }
  if (offset !== data.length) fail()
  return blobs
}

export function stageFixture(repoArg, tempArg, commit) {
  if (typeof commit !== 'string' || !sha1.test(commit)) fail()
  const repo = trustedDirectory(repoArg), temp = trustedDirectory(tempArg)
  if (decode(git(repo, ['rev-parse', 'HEAD'])).trim() !== commit) fail()
  const { source, sidecars } = trackedPaths(git(repo, ['ls-tree', '-rz', '--full-tree', commit]))
  const hasDriver = [...extras].filter(([, expected]) => expected !== null)
  const oids = [...new Set([...source.map(row => row[2]), ...hasDriver.map(([p]) => sidecars.get(p))])]
  const blobs = checkedBlobs(repo, oids)
  for (const [p, expected] of hasDriver) {
    if (digest('sha256', blobs.get(sidecars.get(p))) !== expected) fail()
  }

  // Object streams avoid checkout CRLF filters and archive export attributes.
  const parent = mkdtempSync(join(temp, 'w51-'))
  const sourceRoot = join(parent, 'source')
  const driverRoot = join(parent, 'driver')
  mkdirSync(sourceRoot, { mode: 0o700 })
  mkdirSync(driverRoot, { mode: 0o700 })
  for (const [p, mode, oid] of source) {
    const target = join(sourceRoot, ...p.split('/'))
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, blobs.get(oid), { flag: 'wx', mode: 0o600 })
    // NTFS cannot represent POSIX bits; original Git modes were verified above.
    if (process.platform !== 'win32') chmodSync(target, mode === '100755' ? 0o755 : 0o644)
  }
  for (const [p] of hasDriver) {
    writeFileSync(join(driverRoot, p.slice(sidecarDir.length)), blobs.get(sidecars.get(p)),
      { flag: 'wx', mode: 0o600 })
  }
  return { sourceRoot, driverRoot }
}

async function main() {
  let result = { ok: false, rows: [rejected('runtime-scope')] }
  try {
    const e = process.env
    if (process.argv.length !== 3 || process.argv[2] !== '--run-pilot' || process.platform !== 'win32' ||
        process.version !== 'v24.24.0' || process.arch !== 'x64' || e.GITHUB_ACTIONS !== 'true' ||
        e.RUNNER_ENVIRONMENT !== 'github-hosted' || e.GITHUB_EVENT_NAME !== 'push' ||
        e.GITHUB_RUN_ATTEMPT !== '1' ||
        e.GITHUB_REPOSITORY !== 'ljm-233/dsh-whale-memory' ||
        e.GITHUB_REF !== 'refs/heads/pilot/whale-51-win-verify-stages-20261216') fail()
    const exe = process.execPath
    const exact = e.WHALE_51_NODE_EXE
    const file = exact && samePath(exe, exact) && samePath(realpathSync.native(exe), exe) && lstatSync(exe)
    if (!file || !file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.size < 1 ||
        file.size > 128 * 1024 * 1024 ||
        digest('sha256', readFileSync(exe)) !== '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e') fail()
    result = { ok: false, rows: [rejected('source-staging')] }
    const { sourceRoot, driverRoot } = stageFixture(e.GITHUB_WORKSPACE, e.RUNNER_TEMP, e.GITHUB_SHA)
    const { gatedPilot } = await import(pathToFileURL(join(driverRoot, adapterName)).href)
    result = await gatedPilot(['--run-isolated-win32', '--fixture-root', sourceRoot])
  } catch {}
  for (const row of result.rows) process.stdout.write(JSON.stringify(row) + '\n')
  process.exitCode = result.ok ? 0 : 1
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main()
