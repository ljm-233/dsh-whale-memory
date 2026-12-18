// Read-only gate for one metadata commit, not a release or candidate-promotion command.
// node experiments/release-verify.mjs --verify-only --channel stable|rc --tag v<version> --base <commit> --candidate <commit>
// Tags must agree with the root package and the first bare "## <version>" after the
// leading "## 未发布". Release notes need a nonempty bullet outside comments/fences.
// This is the repository's lexical convention, not a general Markdown parse.
// No check of existing tags, registry contents, prior RC acceptance, or publish permissions.
import { execFileSync } from 'node:child_process'
import { devNull } from 'node:os'
import { pathToFileURL } from 'node:url'

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?![\s\S])/
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-rc\.(0|[1-9][0-9]*))?(?![\s\S])/
const packages = [
  ['package.json', 'dsh-whale-memory', false],
  ['corpus/package.json', 'dsh-group-corpus', true],
  ['proactive/package.json', 'dsh-proactive-message', true],
]
const changelogPath = 'CHANGELOG.md'

function requireThat(value, message) {
  if (!value) throw new Error(message)
}

function parseArgs(args) {
  requireThat(args.length === 9 && args[0] === '--verify-only', 'explicit verify-only arguments required')
  const flags = new Map()
  for (let i = 1; i < args.length; i += 2) flags.set(args[i], args[i + 1])
  const channel = flags.get('--channel')
  const tag = flags.get('--tag')
  const base = flags.get('--base')
  const candidate = flags.get('--candidate')
  requireThat(channel === 'stable' || channel === 'rc', 'channel must be stable or rc')
  requireThat(oid.test(base) && oid.test(candidate) && base !== candidate, 'distinct full commit IDs required')
  const version = tag?.startsWith('v') ? tag.slice(1) : ''
  const target = versionPattern.exec(version)
  requireThat(target && (channel === 'rc') === (target[4] !== undefined), 'tag does not match the channel')
  return { channel, tag, version, base, candidate }
}

function gitReader(cwd) {
  // Read only local objects. Never fetch missing blobs on a partial clone.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  return (...args) => {
    try {
      return execFileSync('git', ['--no-replace-objects', ...args], {
        cwd,
        env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
          GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      throw new Error('required local Git objects or history unavailable')
    }
  }
}

function readBlob(git, rev, file) {
  requireThat(git('ls-tree', '--full-tree', '-z', rev, '--', file).startsWith('100644 blob '), 'required metadata is not a regular file')
  return git('cat-file', 'blob', rev + ':' + file)
}

function manifest(source, name, isPrivate) {
  let data
  try { data = JSON.parse(source) } catch { throw new Error('invalid package metadata') }
  requireThat(data?.name === name && data.private === isPrivate, 'package identity or private flag mismatch')
  requireThat(typeof data.version === 'string' && versionPattern.test(data.version), 'noncanonical package version')
  return data
}

function newer(target, previous) {
  const a = versionPattern.exec(target)
  const b = versionPattern.exec(previous)
  for (let i = 1; i <= 3; i++) {
    if (a[i] !== b[i]) return BigInt(a[i]) > BigInt(b[i])
  }
  return b[4] !== undefined && (a[4] === undefined || BigInt(a[4]) > BigInt(b[4]))
}

function releaseNotes(source, version) {
  const lines = source.split('\n')
  const headings = []
  let fence = null
  let comment = false
  let hasNote = false
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r$/, '')
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null
      continue
    }
    // Lexical repository format, not a general Markdown parser. Require the
    // bare "## 未发布" and "## <canonical version>" lines; never headings in
    // fenced code or comments. Reject unsupported HTML blocks near new notes.
    if (!comment && headings.length < 3 && /^ {0,3}<(?!!--)/.test(line)) {
      throw new Error('unsupported HTML block near release headings')
    }
    const masked = comment || line.includes('<!--')
    for (const token of line.matchAll(/<!--|-->/g)) {
      if (!comment && token[0] === '<!--') comment = true
      else if (comment && token[0] === '-->') comment = false
    }
    if (masked) continue
    if (marker) { fence = marker[1]; continue }
    if (/^##[ \t]/.test(line)) headings.push({ index, line })
    else if (headings.length === 2 && /^-\s+\S/.test(line)) hasNote = true
  }
  requireThat(lines[0]?.replace(/\r$/, '') === '## 未发布' && headings[0]?.index === 0,
    'expected a leading Unreleased section')
  const expected = '## ' + version
  requireThat(headings[1]?.line === expected && headings.filter(h => h.line === expected).length === 1,
    'first release heading must uniquely match the candidate version')
  requireThat(hasNote, 'release section must include a nonempty note bullet')
  return {
    history: lines.slice(headings[1].index).join('\n'),
    olderHistory: headings[2] ? lines.slice(headings[2].index).join('\n') : '',
  }
}

export function verifyRelease(args, cwd = process.cwd()) {
  const { channel, tag, version, base, candidate } = parseArgs(args)
  const git = gitReader(cwd)
  const objectFormat = git('rev-parse', '--show-object-format=storage').trim()
  const width = { sha1: 40, sha256: 64 }[objectFormat]
  requireThat(Number.isInteger(width) && base.length === width && candidate.length === width,
    'object IDs must use the repository hash width')
  for (const id of [base, candidate]) {
    const resolved = git('rev-parse', '--verify', '--end-of-options', id + '^{commit}').trim()
    requireThat(resolved === id, 'base and candidate must be exact commit object IDs')
  }
  // Read the actual commit header, not an ancestry heuristic or a working tree.
  const [header] = git('cat-file', '-p', candidate).split('\n\n', 1)
  const parents = header.split('\n').filter(line => line.startsWith('parent '))
  requireThat(parents.length === 1 && parents[0] === 'parent ' + base, 'candidate must be a single commit on the explicit base')
  const changed = git('diff-tree', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--no-relative', '--ignore-submodules=none', '-r', '--name-only', '-z', base, candidate)
    .split('\0').filter(Boolean).sort()
  requireThat(changed.length === 2 && changed[0] === changelogPath && changed[1] === packages[0][0],
    'only package.json and CHANGELOG.md may change in the release commit')

  const [root, name] = packages[0]
  const before = readBlob(git, base, root)
  const after = readBlob(git, candidate, root)
  const previous = manifest(before, name, false).version
  requireThat(manifest(after, name, false).version === version, 'package version does not match the tag')
  requireThat(newer(version, previous), 'release version must increase')
  const expectedLine = '  "version": "' + previous + '",'
  const replacement = '  "version": "' + version + '",'
  const sourceLines = before.split('\n')
  const versionLines = sourceLines.filter(line => line.replace(/\r$/, '') === expectedLine)
  requireThat(versionLines.length === 1 &&
    sourceLines.map(line => line.replace(/\r$/, '') === expectedLine ? line.replace(expectedLine, replacement) : line)
      .join('\n') === after, 'only the root package version may change')
  for (const [file, companionName, isPrivate] of packages.slice(1)) {
    manifest(readBlob(git, candidate, file), companionName, isPrivate)
  }
  const past = releaseNotes(readBlob(git, base, changelogPath), previous)
  const next = releaseNotes(readBlob(git, candidate, changelogPath), version)
  requireThat(next.olderHistory === past.history, 'previous release notes must be preserved')

  return {
    verified: 'local-metadata-only',
    channel, tag, package: name, version, base, candidate,
    excludedPrivatePackages: packages.slice(1).map(([, packageName]) => packageName),
    priorRcAcceptance: 'not-checked',
    promotion: 'not-performed',
    tagExistence: 'not-checked',
    publishAuthorization: 'not-granted-by-verifier',
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(verifyRelease(process.argv.slice(2))))
  } catch (error) {
    console.error('Release metadata verification failed: ' + error.message)
    process.exitCode = 2
  }
}
