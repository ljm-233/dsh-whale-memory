import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const script = fileURLToPath(new URL('./release-verify-archive.mjs', import.meta.url))
const name = 'dsh-whale-memory'
const version = '0.30.0-rc.1'
const manifest = {
  name, version, private: false, main: 'lib/index.mjs',
  exports: {
    '.': './lib/index.mjs', './cordis.patch.yml': './cordis.patch.yml',
    './package.json': './package.json', './client': './client.js',
  },
}
const fixtureFiles = {
  // Content is not to be evaluated, even in the passing case.
  'lib/index.mjs': 'throw new Error("do not import this fixture")',
  'package.json': JSON.stringify(manifest),
  'client.js': '// static fixture',
  'cordis.patch.yml': 'plugins: []',
}
const sha = buffer => createHash('sha256').update(buffer).digest('hex')

function tar(files) {
  const blocks = []
  for (const [file, text] of Object.entries(files)) {
    const header = Buffer.alloc(512)
    const content = Buffer.from(text)
    header.write('package/' + file)
    header.write('0000644\0', 100)
    header.write('0000000\0', 108)
    header.write('0000000\0', 116)
    header.write(content.length.toString(8).padStart(11, '0') + '\0', 124)
    header.write('00000000000\0', 136)
    header.fill(32, 148, 156)
    header.write('0', 156)
    header.write('ustar\0', 257)
    header.write('00', 263)
    const checksum = header.reduce((sum, b) => sum + b, 0)
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148)
    blocks.push(header, content, Buffer.alloc((512 - content.length % 512) % 512))
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)])
}

function fixture(t, bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'whale-archive-metadata-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'fixture.tgz')
  writeFileSync(path, bytes)
  const args = ['--verify-only', '--archive', path, '--name', name, '--version', version, '--sha256', sha(bytes)]
  function run(input = args) {
    const result = spawnSync(process.execPath, [script, ...input], { cwd: dir, encoding: 'utf8', timeout: 5000 })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return result
  }
  return { dir, path, args, run }
}

function invalid(result, stage) {
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'Release archive metadata verification failed: ' + stage + '\n')
}

test('reports exact compressed hash, matches identity, and deterministically lists in-archive files without extracting', t => {
  const bytes = gzipSync(tar(fixtureFiles))
  const { dir, path, run } = fixture(t, bytes)
  const res = run()
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stderr, '')
  assert.equal(run().stdout, res.stdout)
  assert.deepEqual(JSON.parse(res.stdout), {
    verified: 'local-archive-metadata-only', package: name, version, sha256: sha(bytes), archiveBytes: bytes.length,
    files: Object.keys(fixtureFiles).sort().map(path => ({ path, size: Buffer.byteLength(fixtureFiles[path]) })),
    sourceProvenance: 'not-checked', publishAuthorization: 'not-granted-by-verifier',
  })
  assert.deepEqual(readdirSync(dir), ['fixture.tgz'])
  assert.deepEqual(readFileSync(path), bytes)
})

test('explicit verification and a caller-supplied matching digest are required before parsing', t => {
  const { run, args } = fixture(t, Buffer.from('not a gzip'))
  invalid(run(args.slice(1)), 'arguments')
  invalid(run(args.with(4, 'different-package')), 'arguments')
  invalid(run(args.with(6, '0.30.0-rc.01')), 'arguments')
  invalid(run(args.with(8, 'f'.repeat(63))), 'arguments')
  invalid(run(args.with(8, 'f'.repeat(64))), 'sha256')
  invalid(run(args.with(2, 'MISSING_FIXTURE')), 'archive-read')
  invalid(run(args), 'ustar')
})

test('damaged tar header and truncated end section are rejected even with matching hashes', t => {
  const damaged = tar(fixtureFiles)
  damaged[100] = 55
  invalid(fixture(t, gzipSync(damaged)).run(), 'ustar')
  const incomplete = tar(fixtureFiles).subarray(0, -512)
  invalid(fixture(t, gzipSync(incomplete)).run(), 'ustar')
})

for (const [label, pkg] of [
  ['wrong embedded name', { ...manifest, name: 'another-fixture' }],
  ['wrong embedded version', { ...manifest, version: '0.30.0-rc.2' }],
  ['private root', { ...manifest, private: true }],
  ['missing entrypoint declaration', { ...manifest, exports: { '.': './lib/index.mjs' } }],
]) test(label, t => {
  const content = tar({ ...fixtureFiles, 'package.json': JSON.stringify(pkg) })
  invalid(fixture(t, gzipSync(content)).run(), 'package-json')
})

test('absence of package.json or invalid JSON is not a pass', t => {
  const { 'package.json': unused, ...other } = fixtureFiles
  invalid(fixture(t, gzipSync(tar(other))).run(), 'package-json')
  invalid(fixture(t, gzipSync(tar({ ...fixtureFiles, 'package.json': '{' }))).run(), 'package-json')
})

test('declared files must be in the archive and companion root manifests are excluded', t => {
  const { 'client.js': unused, ...other } = fixtureFiles
  invalid(fixture(t, gzipSync(tar(other))).run(), 'files')
  invalid(fixture(t, gzipSync(tar({ ...fixtureFiles, 'corpus/package.json': '{"private":true}' }))).run(), 'files')
})

test('case-mixed companion root manifest is also excluded', t => {
  const files = { ...fixtureFiles, 'Proactive/Package.JSON': '{"private":true}' }
  invalid(fixture(t, gzipSync(tar(files))).run(), 'files')
})

// Freeze independent expected fixture metadata rather than inspecting the tarball.
const pinnedCommit = 'a'.repeat(40)
const pinnedProfile = 'd'.repeat(64)
const expectedFiles = Object.freeze([
  Object.freeze({ path: 'client.js', size: 17,
    sha256: 'd35ce5bb093d6fbf95e52cc9eb512d705cc77c59761ec58696b3c0d247605211' }),
  Object.freeze({ path: 'cordis.patch.yml', size: 11,
    sha256: 'cb580e55538339736d3df6a04d4c364c14e6781fd537aa201f459f49a88edf34' }),
  Object.freeze({ path: 'lib/index.mjs', size: 45,
    sha256: '122acb19a4584ad2ad684214cf985491e8f99eed3794eee3938610015abc5347' }),
  Object.freeze({ path: 'package.json', size: 225,
    sha256: '2d41ff8014f13e4ca09eb328f1fa5f57c9fa4aaf78f58e427b0840278f0708b6' }),
])
const expected = Object.freeze({
  schema: 'whale-release-manifest-v1', package: name, version,
  commit: pinnedCommit, tree: 'b'.repeat(40), profileSha256: pinnedProfile, files: expectedFiles,
})

function optInFixture(t) {
  const bytes = gzipSync(tar(fixtureFiles))
  const base = fixture(t, bytes)
  const path = join(base.dir, 'expected-manifest.json')
  const pin = (value, text = JSON.stringify(value) + '\n') => {
    writeFileSync(path, text)
    return [...base.args, '--expect-manifest', path, '--expect-manifest-sha256', sha(text),
      '--expect-commit', pinnedCommit, '--expect-profile-sha256', pinnedProfile]
  }
  return { ...base, bytes, pin }
}

test('opt-in compares frozen files and keeps legacy JSON identical', t => {
  const { run, bytes, pin } = optInFixture(t)
  const legacy = JSON.stringify({
    verified: 'local-archive-metadata-only', package: name, version, sha256: sha(bytes),
    archiveBytes: bytes.length, files: expectedFiles.map(({ path, size }) => ({ path, size })),
    sourceProvenance: 'not-checked', publishAuthorization: 'not-granted-by-verifier',
  }) + '\n'
  assert.equal(run().stdout, legacy)
  const args = pin(expected)
  const out = run(args)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stderr, '')
  assert.deepEqual(JSON.parse(out.stdout), {
    verified: 'local-archive-manifest-match', package: name, version, sha256: sha(bytes),
    manifestSha256: args[12], archiveBytes: bytes.length, matchedFiles: expectedFiles.length,
    sourceProvenance: 'not-checked', publishAuthorization: 'not-granted-by-verifier',
  })
  assert.equal(run().stdout, legacy)
})

test('opt-in rejects incomplete/duplicate/unknown flags and unbound or invalid manifests', t => {
  const { run, pin } = optInFixture(t)
  const args = pin(expected)
  invalid(run(args.slice(0, -2)), 'arguments')
  invalid(run(args.with(15, '--expect-commit')), 'arguments')
  invalid(run(args.with(15, '--different-option')), 'arguments')
  invalid(run(args.with(10, 'MISSING_FIXTURE_MANIFEST')), 'manifest-read')
  invalid(run(args.with(12, 'f'.repeat(64))), 'manifest-sha256')
  invalid(run(args.with(14, 'f'.repeat(40))), 'manifest-metadata')
  invalid(run(args.with(16, 'f'.repeat(64))), 'manifest-metadata')
  invalid(run(args.with(8, 'f'.repeat(64))), 'sha256')
  invalid(run(pin({ ...expected, files: expectedFiles.with(0, { ...expectedFiles[0], size: -1 }) })), 'manifest-metadata')
  invalid(run(pin({ ...expected, files: [expectedFiles[0], ...expectedFiles] })), 'manifest-metadata')
  invalid(run(pin(expected, '{"version":"' + version + '",' + JSON.stringify(expected).slice(1) + '\n')), 'manifest-metadata')
})

test('opt-in rejects missing/extra paths, wrong lengths and same-length different digests', t => {
  const { run, pin } = optInFixture(t)
  for (const files of [
    expectedFiles.slice(1),
    [...expectedFiles, { ...expectedFiles[0], path: 'zz-extra.txt' }],
    expectedFiles.with(0, { ...expectedFiles[0], size: expectedFiles[0].size + 1 }),
    expectedFiles.with(0, { ...expectedFiles[0], sha256: 'f'.repeat(64) }),
  ]) invalid(run(pin({ ...expected, files })), 'manifest-mismatch')
})
