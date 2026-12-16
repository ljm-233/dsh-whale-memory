// Read-only release check for the npm-emitted regular USTAR subset used here.
// node experiments/release-verify-archive.mjs --verify-only --archive <tgz> --name dsh-whale-memory --version <version> --sha256 <trusted hex>
// Optional group: --expect-manifest <file> --expect-manifest-sha256 <hex>
//                 --expect-commit <oid> --expect-profile-sha256 <hex>
// These pins come from the caller's independently recorded source/profile, not the archive.
// Expected manifest v1 is compact UTF-8 JSON plus LF, with files sorted by path.
// SHA-256 checks the supplied bytes against independent evidence, not the origin
// of those bytes. This does not extract, install, execute, sign, publish, or use npm.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

const name = 'dsh-whale-memory'
const versionPattern = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-rc\.(?:0|[1-9][0-9]*))?(?![\s\S])/
const digestPattern = /^[a-f0-9]{64}(?![\s\S])/
const maxArchiveBytes = 10_000_000
const maxManifestBytes = 256 * 1024
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?![\s\S])/
const manifestOptions = ['--expect-manifest', '--expect-manifest-sha256', '--expect-commit', '--expect-profile-sha256']
const companionRootManifests = new Set(['corpus/package.json', 'proactive/package.json'])
const entrypoints = {
  '.': './lib/index.mjs', './cordis.patch.yml': './cordis.patch.yml',
  './package.json': './package.json', './client': './client.js',
}

// The next two functions are extracted unchanged from the isolated archive smoke
// parser reviewed against npm-emitted tarballs. No packaging/installation code.
function safeMember(path) {
  const parts = path.split('/')
  assert.ok(parts.length > 0)
  for (const part of parts) {
    assert.match(part, /^[A-Za-z0-9._+-]+$/)
    assert.ok(part !== '.' && part !== '..' && !part.endsWith('.'))
    assert.ok(!/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))
    assert.ok(!/\.bak(?:[-.]|$)/i.test(part))
    assert.ok(!/^(?:\.npmrc|\.git|binding\.gyp)$/i.test(part))
  }
  return parts
}

export function inspectPlainUstar(tgz) {
  assert.ok(tgz.length > 0 && tgz.length <= 10_000_000)
  const data = gunzipSync(tgz, { maxOutputLength: 24_000_000 })
  const contents = new Map()
  const folded = new Set()
  const prefixes = new Map()
  const octal = part => {
    const raw = part.toString('latin1').replace(/\0/g, '').trim()
    assert.match(raw, /^[0-7]+$/)
    const n = Number.parseInt(raw, 8)
    assert.ok(Number.isSafeInteger(n))
    return n
  }
  const undecorated = part => {
    const end = part.indexOf(0)
    assert.ok(end === -1 || part.subarray(end).every(n => n === 0))
    const plain = end === -1 ? part : part.subarray(0, end)
    assert.ok(plain.every(n => n >= 32 && n <= 126))
    return plain.toString('ascii')
  }
  let offset = 0
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512)
    if (header.every(n => n === 0)) break
    assert.equal(header.subarray(257, 263).toString('latin1'), 'ustar\0')
    assert.equal(header.subarray(263, 265).toString('ascii'), '00')
    // npm pack for this package emits regular USTAR files only. Reject all
    // link/type extensions, PAX overrides, non-ASCII names and special files.
    assert.equal(header[156], 48)
    assert.ok(header.subarray(157, 257).every(n => n === 0))
    const checksum = header.reduce((sum, n, i) => sum + (i >= 148 && i < 156 ? 32 : n), 0)
    assert.equal(octal(header.subarray(148, 156)), checksum)
    const prefix = undecorated(header.subarray(345, 500))
    const name = undecorated(header.subarray(0, 100))
    const full = prefix ? prefix + '/' + name : name
    assert.ok(full.startsWith('package/'))
    const path = full.slice('package/'.length)
    const parts = safeMember(path)
    const normalized = path.toLowerCase()
    assert.ok(!folded.has(normalized) && !prefixes.has(normalized))
    for (let i = 1; i < parts.length; i++) {
      const spelling = parts.slice(0, i).join('/')
      const dir = spelling.toLowerCase()
      assert.ok(!folded.has(dir))
      assert.equal(prefixes.get(dir) ?? spelling, spelling)
      prefixes.set(dir, spelling)
    }
    folded.add(normalized)
    const size = octal(header.subarray(124, 136))
    const start = offset + 512
    const end = start + Math.ceil(size / 512) * 512
    assert.ok(end <= data.length && contents.size < 600)
    assert.ok(data.subarray(start + size, end).every(n => n === 0))
    contents.set(path, data.subarray(start, start + size))
    offset = end
  }
  assert.ok(data.length - offset >= 1024 && data.length % 512 === 0)
  assert.ok(data.subarray(offset).every(n => n === 0))
  return contents
}

function readRegularFile(path, maxBytes) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= maxBytes)
    // Bound reads even if the explicitly supplied file changes after fstat.
    const bytes = Buffer.alloc(stat.size + 1)
    let n = 0
    while (n < bytes.length) {
      const count = readSync(fd, bytes, n, bytes.length - n, null)
      if (!count) break
      n += count
    }
    assert.equal(n, stat.size)
    return bytes.subarray(0, n)
  } finally {
    closeSync(fd)
  }
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function parseExpectedManifest(bytes, { version, commit, profileSha256 }) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const value = JSON.parse(text)
  // Round-trip the compact format to reject duplicate JSON keys and alternate encodings.
  assert.equal(JSON.stringify(value) + '\n', text)
  assert.ok(exactKeys(value, ['schema', 'package', 'version', 'commit', 'tree', 'profileSha256', 'files']))
  assert.equal(value.schema, 'whale-release-manifest-v1')
  assert.equal(value.package, name)
  assert.equal(value.version, version)
  assert.equal(value.commit, commit)
  assert.equal(value.profileSha256, profileSha256)
  assert.ok(typeof value.tree === 'string' && value.tree.length === commit.length && commitPattern.test(value.tree))
  assert.ok(Array.isArray(value.files) && value.files.length > 0 && value.files.length <= 600)
  let previous = ''
  const folded = new Set()
  for (const entry of value.files) {
    assert.ok(exactKeys(entry, ['path', 'size', 'sha256']))
    assert.ok(typeof entry.path === 'string' && entry.path.length <= 255 && entry.path > previous)
    safeMember(entry.path)
    const normalized = entry.path.toLowerCase()
    assert.ok(!folded.has(normalized))
    folded.add(normalized)
    assert.ok(Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= 24_000_000)
    assert.ok(typeof entry.sha256 === 'string' && digestPattern.test(entry.sha256))
    previous = entry.path
  }
  return value.files
}

export function verifyArchive(args) {
  let step = 'arguments'
  try {
    assert.ok((args.length === 9 || args.length === 17) && args[0] === '--verify-only')
    const matching = args.length === 17
    const allowed = ['--archive', '--name', '--version', '--sha256', ...(matching ? manifestOptions : [])]
    const flags = new Map()
    for (let i = 1; i < args.length; i += 2) {
      assert.ok(allowed.includes(args[i]) && !flags.has(args[i]))
      flags.set(args[i], args[i + 1])
    }
    const archive = flags.get('--archive')
    const version = flags.get('--version')
    const expectedDigest = flags.get('--sha256')
    assert.ok(archive && flags.get('--name') === name && versionPattern.test(version) && digestPattern.test(expectedDigest))
    let expectedFiles, manifestSha256
    if (matching) {
      const file = flags.get('--expect-manifest')
      manifestSha256 = flags.get('--expect-manifest-sha256')
      const commit = flags.get('--expect-commit')
      const profileSha256 = flags.get('--expect-profile-sha256')
      assert.ok(file && digestPattern.test(manifestSha256) && commitPattern.test(commit) && digestPattern.test(profileSha256))
      step = 'manifest-read'
      const data = readRegularFile(file, maxManifestBytes)
      step = 'manifest-sha256'
      assert.equal(createHash('sha256').update(data).digest('hex'), manifestSha256)
      step = 'manifest-metadata'
      expectedFiles = parseExpectedManifest(data, { version, commit, profileSha256 })
    }

    step = 'archive-read'
    const bytes = readRegularFile(archive, maxArchiveBytes)
    step = 'sha256'
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    assert.equal(sha256, expectedDigest)

    step = 'ustar'
    const members = inspectPlainUstar(bytes)
    step = 'package-json'
    const raw = members.get('package.json')
    assert.ok(raw && raw.length <= 128 * 1024)
    const pkg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
    assert.equal(pkg.name, name)
    assert.equal(pkg.version, version)
    assert.equal(pkg.private, false)
    assert.equal(pkg.main, 'lib/index.mjs')
    assert.deepEqual(pkg.exports, entrypoints)

    step = 'files'
    assert.ok(Object.values(entrypoints).every(path => members.has(path.slice(2))))
    const paths = [...members.keys()].sort()
    // Exclude these two companion root manifests, not arbitrary companion code.
    assert.ok(paths.every(path => !companionRootManifests.has(path.toLowerCase())))
    if (matching) {
      step = 'manifest-mismatch'
      assert.equal(members.size, expectedFiles.length)
      for (const { path, size, sha256: expectedSha } of expectedFiles) {
        const contents = members.get(path)
        assert.ok(contents && contents.length === size)
        assert.equal(createHash('sha256').update(contents).digest('hex'), expectedSha)
      }
      return {
        verified: 'local-archive-manifest-match', package: name, version, sha256, manifestSha256,
        archiveBytes: bytes.length, matchedFiles: members.size,
        sourceProvenance: 'not-checked', publishAuthorization: 'not-granted-by-verifier',
      }
    }
    return {
      verified: 'local-archive-metadata-only', package: name, version, sha256,
      archiveBytes: bytes.length, files: paths.map(path => ({ path, size: members.get(path).length })),
      sourceProvenance: 'not-checked', publishAuthorization: 'not-granted-by-verifier',
    }
  } catch {
    throw new Error(step)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(verifyArchive(process.argv.slice(2))))
  } catch (error) {
    console.error('Release archive metadata verification failed: ' + error.message)
    process.exitCode = 2
  }
}
