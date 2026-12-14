import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openMemory } from '../lib/core/schema.mjs'
import { searchEntries } from '../lib/core/entries.mjs'

const root = mkdtempSync(join(tmpdir(), 'whale-recall-diagnostic-'))
const source = join(root, 'source.db')
const snapshot = join(root, 'synthetic.snapshot.db')
const cli = fileURLToPath(new URL('../scripts/diagnose-recall.mjs', import.meta.url))
const defaults = ['--db', snapshot, '--space', 'sandbox']
const run = (args, keyword) => {
  const r = spawnSync(process.execPath, [cli, ...args, ...(keyword === undefined ? [] : ['--keyword-stdin'])],
    { cwd: root, input: keyword, encoding: 'utf8', timeout: 10_000 })
  assert.ifError(r.error)
  return r
}
try {
  const db = openMemory({ memoryDir: root, dbPath: source, config: {}, space: () => 'sandbox' })
  let target, otherSpace
  try {
    const add = db.prepare('INSERT INTO entries(u,a,t,w,emo,hot,owner,space) VALUES(?,?,?,?,?,?,?,?)')
    const addRow = (user, weight, owner = '', space = 'sandbox') =>
      Number(add.run(user, '', Date.now(), weight, '[]', 1, owner, space).lastInsertRowid)
    target = addRow('蓝鲸 灯塔巡检 DEMO_PRIVATE_PAYLOAD', 1)
    for (let i = 0; i < 5; i++) addRow('灯塔巡检 竞争条目 ' + i, 9 + i)
    otherSpace = addRow('灯塔巡检 测试', 12, 'fubi-fixture', 'other')
    const live = searchEntries(db, { space: 'sandbox', keyword: '灯塔巡检', limit: 4 })
    assert.equal(live.length, 4)
    assert.ok(!live.some(({ id }) => id === target))
    assert.ok(searchEntries(db, { space: 'sandbox', keyword: '灯塔巡检', limit: 9 }).some(({ id }) => id === target))
    db.prepare('VACUUM INTO ?').run(snapshot)
  } finally { db.close() }

  const before = readFileSync(snapshot)
  const filesBefore = readdirSync(root).sort()
  const replay = (id, keyword, extra = []) => {
    const r = run([...defaults, '--id', String(id), ...extra], keyword)
    assert.equal(r.status, 0, r.stderr)
    // Node 22 emits this one runtime notice when loading node:sqlite.
    // Keep the diagnostic's stderr contract strict for all other output.
    const stderr = r.stderr.replace(/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n(?:\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n)?/gmu, '')
    assert.equal(stderr, '')
    const result = JSON.parse(r.stdout)
    assert.equal(result.outcome, 'snapshot-replay')
    assert.deepEqual(Object.keys(result.replay).sort(), ['limit', 'outcome'])
    assert.ok(!r.stdout.includes('DEMO_PRIVATE_PAYLOAD') && !r.stdout.includes(snapshot))
    return result.replay.outcome
  }
  assert.equal(replay(target, '蓝鲸'), 'returned')
  assert.equal(replay(target, '灯塔巡检'), 'outside-return-limit')
  assert.equal(replay(target, '灯塔巡检', ['--limit', '8']), 'returned')
  assert.equal(replay(target, '松鼠邮递'), 'not-in-candidates')
  assert.equal(replay(target, '灯塔巡检', ['--zone', 'cold']), 'excluded-by-scope')
  assert.equal(replay(otherSpace, '灯塔巡检'), 'excluded-by-scope')
  assert.equal(replay(target, '灯塔巡检', ['--owner', 'fubi-fixture']), 'excluded-by-scope')
  assert.equal(replay(target, undefined, ['--limit', '8']), 'returned')
  assert.equal(replay(999999, '灯塔巡检'), 'target-not-in-snapshot')
  assert.deepEqual(readFileSync(snapshot), before)
  for (const [flag, value, expected] of [
    ['--tool-evidence', 'not-registered', 'tool-not-registered'],
    ['--tool-evidence', 'other', 'other-tool'],
    ['--store-evidence', 'different', 'different-store'],
  ]) {
    const r = run(['--db', join(root, 'must-not-exist.db'), flag, value])
    assert.equal(r.status, 0, r.stderr)
    const report = JSON.parse(r.stdout)
    assert.equal(report.outcome, expected)
    assert.equal(report.replay, null)
  }
  const missing = run(['--db', join(root, 'must-not-exist.db'), '--space', 'sandbox', '--id', '1'])
  assert.equal(missing.status, 1)
  assert.ok(!missing.stderr.includes(root))
  assert.deepEqual(readdirSync(root).sort(), filesBefore, 'no new SQLite sidecars or output files')
  console.log('RECALL_DIAGNOSTIC_OK: scoped, ranked, read-only, no query or memory in report')
} finally { rmSync(root, { recursive: true, force: true }) }
