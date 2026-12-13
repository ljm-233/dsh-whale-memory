import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { maxPurposeCatalogBytes, previewWorkFilePurpose } from '../lib/domain/work-catalog-purpose.mjs'

const cli = fileURLToPath(new URL('../scripts/work-file-purpose.mjs', import.meta.url))
function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'whale-purpose-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'work', 'team'), { recursive: true })
  mkdirSync(join(root, 'outside'))
  const document = join(root, 'work', 'team', 'f7.md')
  writeFileSync(document, 'synthetic contents that must not appear in output')
  writeFileSync(join(root, 'work', 'hidden-from-catalog.md'), 'synthetic unregistered file')
  writeFileSync(join(root, 'outside', 'm5.md'), 'synthetic out-of-scope file')
  const entry = { path: 'work/team/f7.md', purposes: ['发布前的上线检查', 'release gate'] }
  return { root, document, entry, preview: options => previewWorkFilePurpose({
    root, scopes: ['work'], query: '上线检查', catalog: [entry], ...options,
  }) }
}

test('purpose lookup finds a cataloged file whose filename is unknown, returns metadata only', t => {
  const { preview, document } = fixture(t)
  // Metadata-only lookup can find a regular file even when its body is not readable.
  if (process.platform !== 'win32') chmodSync(document, 0)
  const expected = { status: 'single', matched: 1, candidates: [{ path: 'work/team/f7.md', available: true }], truncated: false }
  assert.deepEqual(preview(), expected)
  assert.deepEqual(preview({ query: 'ＲＥＬＥＡＳＥ   ＧＡＴＥ' }), expected)
  assert.deepEqual(preview({ query: 'hidden-from-catalog' }), {
    status: 'not-found', matched: 0, candidates: [], truncated: false,
  })
})

test('reports ambiguity, missing files and truncated results without choosing or finding similar names', t => {
  const { preview, entry } = fixture(t)
  const missing = { path: 'work/alias.md', purposes: ['上线检查'] }
  assert.equal(preview({ catalog: [missing] }).status, 'unavailable')
  const both = preview({ catalog: [missing, entry] })
  assert.equal(both.status, 'multiple')
  assert.deepEqual(both.candidates, [{ path: missing.path, available: false }, { path: entry.path, available: true }])
  const many = preview({ catalog: Array.from({ length: 20 }, (_, i) => ({ ...missing, path: 'work/' + i + '.md' })) })
  assert.equal(many.matched, 20)
  assert.equal(many.candidates.length, 12)
  assert.equal(many.truncated, true)
})

test('rejects unapproved paths and dangerous aliases before touching the workspace', t => {
  const { preview, entry } = fixture(t)
  for (const path of ['outside/m5.md', 'work/../outside/m5.md', '/work/f7.md', 'work/diary.md',
    'work/私密笔记.md', 'work/.hidden/f7.md', 'work/．．/f7.md', 'work\\f7.md', 'work/con.md', 'work/f7.exe']) {
    assert.throws(() => preview({ catalog: [{ ...entry, path }] }), /invalid.*path/u, path)
  }
  assert.throws(() => preview({ scopes: ['.'] }), /work subdirectory/u)
  assert.throws(() => preview({ catalog: [entry, entry] }), /duplicate/u)
  assert.throws(() => preview({ catalog: Array(321).fill(entry) }), /320/u)
  assert.throws(() => preview({ catalog: [{ ...entry, purposes: [''] }] }), /purpose labels/u)
})

test('rejects linked directories and hardlinked files without reading them', t => {
  const { root, preview, entry } = fixture(t)
  const linked = join(root, 'work', 'linked')
  symlinkSync(join(root, 'outside'), linked, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(preview({ catalog: [{ ...entry, path: 'work/linked/m5.md' }] }).status, 'unavailable')
  const linkedFile = 'work/hardlink.md'
  linkSync(join(root, 'outside', 'm5.md'), join(root, linkedFile))
  assert.equal(preview({ catalog: [{ ...entry, path: linkedFile }] }).status, 'unavailable')
  assert.equal(preview({ root: linked, catalog: [entry] }).status, 'root-unavailable')
})

test('CLI consumes only an explicitly supplied bounded catalog; has useful exit codes', t => {
  const { root, entry } = fixture(t)
  const run = (query, input) => spawnSync(process.execPath, [cli, root, query, 'work'], { input, encoding: 'utf8' })
  const found = run('上线检查', JSON.stringify([entry]))
  assert.equal(found.status, 0, found.stderr)
  assert.equal(JSON.parse(found.stdout).candidates[0].path, entry.path)
  assert.doesNotMatch(found.stdout, /synthetic contents|release gate/u)
  const absent = run('未登记的用途', JSON.stringify([entry]))
  assert.equal(absent.status, 1)
  assert.equal(JSON.parse(absent.stdout).status, 'not-found')
  const invalid = run('上线检查', 'bad input')
  assert.equal(invalid.status, 2)
  assert.doesNotMatch(invalid.stderr, /bad input/u)
  const oversize = run('上线检查', Buffer.alloc(maxPurposeCatalogBytes + 1, 32))
  assert.equal(oversize.status, 2)
  assert.match(oversize.stderr, /128 KiB/u)
})
