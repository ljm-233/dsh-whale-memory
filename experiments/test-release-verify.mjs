import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./release-verify.mjs', import.meta.url))
const manifests = ['package.json', 'corpus/package.json', 'proactive/package.json']
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-02T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-02T00:00:00Z' })

function fixture(t, { prior = '0.29.0', target = '0.29.1', amendBase, amendCandidate, extraCommit, objectFormat = 'sha1', addGitlink = false } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'whale-release-metadata-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const write = (file, value) => writeFileSync(join(cwd, file), value)
  const read = file => readFileSync(join(cwd, file), 'utf8')
  const metadata = (name, version, isPrivate) => JSON.stringify({ name, version, private: isPrivate }, null, 2) + '\n'
  const historical = '## ' + prior + '\n\n- Existing release.\n\n## 0.28.23（未发布）\n\n- Old draft.\n'
  const intro = '## 未发布\n\n'
  const baseLog = intro + '- Candidate note.\n\n' + historical
  const nextLog = intro + '## ' + target + '\n\n- Candidate note.\n\n' + historical

  git('init', '-q', '-b', 'fixture', ...(objectFormat === 'sha256' ? ['--object-format=sha256'] : []))
  for (const d of ['corpus', 'proactive']) mkdirSync(join(cwd, d))
  write(manifests[0], metadata('dsh-whale-memory', prior, false))
  write(manifests[1], metadata('dsh-group-corpus', '0.2.0', true))
  write(manifests[2], metadata('dsh-proactive-message', '0.2.0', true))
  write('CHANGELOG.md', baseLog)
  amendBase?.({ write, read, baseLog })
  git('add', '.')
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture base')
  const base = git('rev-parse', 'HEAD')
  if (extraCommit) git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'extra parent')
  write(manifests[0], metadata('dsh-whale-memory', target, false))
  write('CHANGELOG.md', nextLog)
  amendCandidate?.({ write, read, nextLog })
  git('add', '-A')
  if (addGitlink) {
    git('config', 'diff.ignoreSubmodules', 'all')
    git('update-index', '--add', '--cacheinfo', '160000,' + base + ',fixture-submodule')
  }
  git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture candidate')
  const candidate = git('rev-parse', 'HEAD')
  const args = ['--verify-only', '--channel', target.includes('-') ? 'rc' : 'stable',
    '--tag', 'v' + target, '--base', base, '--candidate', candidate]
  function run(input = args, from = '.') {
    const result = spawnSync(process.execPath, [script, ...input], { cwd: join(cwd, from), env, encoding: 'utf8', timeout: 10000 })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return result
  }
  return { base, candidate, args, run, git, read, write }
}

function rejected(out, reason) {
  assert.equal(out.status, 2)
  assert.equal(out.stdout, '')
  assert.equal(out.stderr, 'Release metadata verification failed: ' + reason + '\n')
}

test('stable verify checks committed objects, leaves refs/index/worktree untouched, and is deterministic', t => {
  const repo = fixture(t)
  repo.write('package.json', 'ignored dirty checkout')
  const snapshots = () => [repo.git('show-ref'), repo.git('status', '--porcelain=v1'), repo.read('package.json')]
  const before = snapshots()
  const first = repo.run()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.stderr, '')
  assert.deepEqual(repo.run().stdout, first.stdout)
  assert.deepEqual(JSON.parse(first.stdout), {
    verified: 'local-metadata-only', channel: 'stable', tag: 'v0.29.1',
    package: 'dsh-whale-memory', version: '0.29.1', base: repo.base, candidate: repo.candidate,
    excludedPrivatePackages: ['dsh-group-corpus', 'dsh-proactive-message'],
    priorRcAcceptance: 'not-checked', promotion: 'not-performed', tagExistence: 'not-checked',
    publishAuthorization: 'not-granted-by-verifier',
  })
  assert.deepEqual(snapshots(), before)
})

for (const [prior, target] of [
  ['0.29.0', '0.30.0-rc.0'], ['0.30.0-rc.9', '0.30.0-rc.10'], ['0.30.0-rc.2', '0.30.0'],
]) test(prior + ' → ' + target, t => {
  const out = fixture(t, { prior, target }).run()
  assert.equal(out.status, 0, out.stderr)
})

test('repository diff.relative must not narrow verification to a subdirectory', t => {
  const repo = fixture(t)
  repo.git('config', 'diff.relative', 'true')
  const out = repo.run(repo.args, 'corpus')
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(out.stdout, repo.run().stdout)
})

test('gitlink diff cannot be hidden by repository ignoreSubmodules config', t => {
  const repo = fixture(t, { addGitlink: true })
  assert.ok(repo.git('diff-tree', '--name-only', '--no-renames', '--ignore-submodules=none',
    '-r', repo.base, repo.candidate).includes('fixture-submodule'))
  assert.ok(!repo.git('diff-tree', '--name-only', '--no-renames', '--ignore-submodules=all',
    '-r', repo.base, repo.candidate).includes('fixture-submodule'))
  rejected(repo.run(), 'only package.json and CHANGELOG.md may change in the release commit')
})

function supportsSha256(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'whale-release-hash-support-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const probe = spawnSync('git', ['init', '--bare', '--object-format=sha256'], { cwd, env, encoding: 'utf8' })
  assert.ifError(probe.error)
  if (probe.status !== 0 && /unknown option.*object-format|unknown hash algorithm|sha256.*not supported/i.test(probe.stderr)) return false
  assert.equal(probe.status, 0, probe.stderr)
  return true
}

for (const [format, width] of [['sha1', 40], ['sha256', 64]]) test('exact commit ID width for ' + format, t => {
  if (format === 'sha256' && !supportsSha256(t)) { t.skip('Git lacks SHA-256 repository support'); return }
  const repo = fixture(t, { objectFormat: format })
  assert.equal(repo.base.length, width)
  assert.equal(repo.candidate.length, width)
  assert.equal(repo.run().status, 0)
  const foreignWidth = '1'.repeat(width === 40 ? 64 : 40)
  rejected(repo.run(repo.args.with(6, foreignWidth)), 'object IDs must use the repository hash width')
  rejected(repo.run(repo.args.with(8, foreignWidth)), 'object IDs must use the repository hash width')
  const tree = repo.git('rev-parse', 'HEAD^{tree}')
  assert.equal(tree.length, width)
  rejected(repo.run(repo.args.with(6, tree)), 'required local Git objects or history unavailable')
  rejected(repo.run(repo.args.with(8, tree)), 'required local Git objects or history unavailable')
})

test('explicit verify plus canonical tag and channel; reject malformed strings without echo', t => {
  const { args, run } = fixture(t)
  rejected(run(args.slice(1)), 'explicit verify-only arguments required')
  const invalidTags = ['0.29.1', 'v00.29.1', 'v0.29.01', 'v0.29.1+local', 'v0.29.1-rc.1', 'v0.29.1\n']
  for (const tag of invalidTags) rejected(run(args.with(4, tag)), 'tag does not match the channel')
  for (const tag of ['v0.30.0-rc.01', 'v0.30.0-rc.foo', 'v0.30.0-rc1', 'v0.30.0-rc']) {
    rejected(run(args.with(2, 'rc').with(4, tag)), 'tag does not match the channel')
  }
  rejected(run(args.with(2, 'next')), 'channel must be stable or rc')
  rejected(run(args.with(6, 'HEAD')), 'distinct full commit IDs required')
  rejected(run(args.with(6, '1'.repeat(40))), 'required local Git objects or history unavailable')
  rejected(run(args.with(4, 'v0.29.2')), 'package version does not match the tag')
})

for (const [label, setup, reason] of [
  ['rolled-back version', { target: '0.28.9' }, 'release version must increase'],
  ['RC after its stable', { target: '0.29.0-rc.1' }, 'release version must increase'],
  ['extra commit', { extraCommit: true }, 'candidate must be a single commit on the explicit base'],
  ['extra file', { amendCandidate: ({ write }) => write('extra.txt', 'not release metadata\n') },
    'only package.json and CHANGELOG.md may change in the release commit'],
  ['stable promotion changes a shipped file', {
    prior: '0.30.0-rc.2', target: '0.30.0',
    amendBase: ({ write }) => write('client.js', '// Fixture client.\n'),
    amendCandidate: ({ write }) => write('client.js', '// Unrelated change.\n'),
  }, 'only package.json and CHANGELOG.md may change in the release commit'],
  ['changed root metadata', { amendCandidate: ({ write, read }) => write(manifests[0], read(manifests[0]).replace('false', 'false, "main": "another.mjs"')) },
    'only the root package version may change'],
  ['wrong package name', { amendCandidate: ({ write, read }) => write(manifests[0], read(manifests[0]).replace('dsh-whale-memory', 'wrong-root')) },
    'package identity or private flag mismatch'],
  ['publishable companion', { amendBase: ({ write, read }) => write(manifests[1], read(manifests[1]).replace('true', 'false')) },
    'package identity or private flag mismatch'],
  ['private root candidate', { amendCandidate: ({ write, read }) => write(manifests[0], read(manifests[0]).replace('false', 'true')) },
    'package identity or private flag mismatch'],
  ['malformed manifest', { amendCandidate: ({ write }) => write(manifests[0], '{') }, 'invalid package metadata'],
  ['unpublished candidate heading', { amendCandidate: ({ write, nextLog }) => write('CHANGELOG.md', nextLog.replace('## 0.29.1', '## 0.29.1（未发布）')) },
    'first release heading must uniquely match the candidate version'],
  ['only text mention', { amendCandidate: ({ write, nextLog }) => write('CHANGELOG.md', nextLog.replace('## 0.29.1', '- See 0.29.1')) },
    'first release heading must uniquely match the candidate version'],
  ['hidden heading in fence', { amendCandidate: ({ write, nextLog }) => write('CHANGELOG.md', nextLog.replace('## 0.29.1', '~~~md\n## 0.29.1\n~~~')) },
    'first release heading must uniquely match the candidate version'],
  ['unsupported HTML block near candidate heading', { amendCandidate: ({ write, nextLog }) => write('CHANGELOG.md', nextLog.replace('## 0.29.1', '<div>\n## 0.29.1\n</div>')) },
    'unsupported HTML block near release headings'],
  ['hidden heading in comment', { amendCandidate: ({ write, nextLog }) => write('CHANGELOG.md', nextLog.replace('## 0.29.1', '<!--\n## 0.29.1\n-->')) },
    'first release heading must uniquely match the candidate version'],
  ['duplicate candidate headings', { amendCandidate: ({ write, nextLog }) => write('CHANGELOG.md', nextLog.replace('## 0.29.0', '## 0.29.1\n\n## 0.29.0')) },
    'first release heading must uniquely match the candidate version'],
  ['no release note', { amendCandidate: ({ write, nextLog }) => write('CHANGELOG.md', nextLog.replace('- Candidate note.', '')) },
    'release section must include a nonempty note bullet'],
  ['rewritten prior history', { amendCandidate: ({ write, nextLog }) => write('CHANGELOG.md', nextLog.replace('Existing release.', 'changed history.')) },
    'previous release notes must be preserved'],
]) test(label, t => rejected(fixture(t, setup).run(), reason))
