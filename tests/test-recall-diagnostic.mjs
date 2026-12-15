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
const candidateScope = { space: 'scoped-candidate-space', zone: 'cold', owner: 'scoped-fixture' }
const defaults = ['--db', snapshot]
const run = (args, keyword) => {
  const r = spawnSync(process.execPath, [cli, ...args, ...(keyword === undefined ? [] : ['--keyword-stdin'])],
    { cwd: root, input: keyword, encoding: 'utf8', timeout: 10_000 })
  assert.ifError(r.error)
  return r
}
try {
  const db = openMemory({ memoryDir: root, dbPath: source, config: {}, space: () => 'sandbox' })
  let target, otherSpace, fallback, exactFromCap, chunkFromCap, exactPriority, fallbackExcluded, exactOutside
  try {
    const add = db.prepare('INSERT INTO entries(u,a,t,w,emo,hot,owner,space) VALUES(?,?,?,?,?,?,?,?)')
    const fixedTime = Date.UTC(2031, 0, 1)
    const addRow = (user, weight, owner = '', space = 'sandbox', hot = 1) =>
      Number(add.run(user, '', fixedTime, weight, '[]', hot, owner, space).lastInsertRowid)
    target = addRow('蓝鲸 灯塔巡检 DEMO_PRIVATE_PAYLOAD', 1)
    for (let i = 0; i < 5; i++) addRow('灯塔巡检 竞争条目 ' + i, 9 + i)
    otherSpace = addRow('灯塔巡检 测试', 12, 'fubi-fixture', 'other')
    const live = searchEntries(db, { space: 'sandbox', keyword: '灯塔巡检', limit: 4 })
    assert.equal(live.length, 4)
    assert.ok(!live.some(({ id }) => id === target))
    assert.ok(searchEntries(db, { space: 'sandbox', keyword: '灯塔巡检', limit: 9 }).some(({ id }) => id === target))
    const scope = candidateScope
    const ids = (keyword, opts = scope) => searchEntries(db, { ...opts, keyword, limit: 3 }).map(r => r.id)
    fallback = addRow('雪山的缆车登记完毕，巡检完成', 1, scope.owner, scope.space, 0)
    assert.deepEqual(ids('雪山缆车巡检'), [fallback], 'standalone scoped chunk fallback')
    exactOutside = addRow('雪山缆车巡检 外区样例', 10, scope.owner, 'other', 0)
    addRow('雪山缆车巡检 热区样例', 10, scope.owner, scope.space, 1)
    const exactOtherOwner = addRow('雪山缆车巡检 不同作者样例', 10, 'another-fixture', scope.space, 0)
    assert.deepEqual(ids('雪山缆车巡检'), [fallback],
      'unrelated exact matches must not suppress fallback within the requested scope')

    // Both existing candidate limits should count only matching rows in the selected scope.
    db.exec('BEGIN')
    for (let i = 0; i < 500; i++) {
      addRow('海港栈桥勘测 同类样例 ' + i, 10, scope.owner, 'other', 0)
      addRow('海角的栈桥日志，勘测完成 ' + i, 10, scope.owner, 'other', 0)
    }
    exactFromCap = addRow('海港栈桥勘测 本区样例', 1, scope.owner, scope.space, 0)
    chunkFromCap = addRow('海角的栈桥日志，勘测完成 本区样例', 1, scope.owner, scope.space, 0)
    exactPriority = addRow('松林山道维护 本区精确样例', 1, scope.owner, scope.space, 0)
    fallbackExcluded = addRow('松林的山道记录，维护完成 本区断词样例', 10, scope.owner, scope.space, 0)
    db.exec('COMMIT')

    assert.deepEqual(ids('海港栈桥勘测'), [exactFromCap], 'FTS limit follows the space filter')
    assert.deepEqual(ids('海角栈桥勘测'), [chunkFromCap], 'chunk limit follows the space filter')
    assert.deepEqual(ids('松林山道维护'), [exactPriority], 'an exact match in scope still wins over the fallback branch')
    assert.deepEqual(ids('雪山缆车巡检', { zone: 'cold' }).sort((a, b) => a - b),
      [exactOutside, exactOtherOwner], 'unchanged intentional lack of a space/owner filter on direct callers')
    db.prepare('VACUUM INTO ?').run(snapshot)
  } finally { db.close() }

  const before = readFileSync(snapshot)
  const filesBefore = readdirSync(root).sort()
  const replay = (id, keyword, extra = [], space = 'sandbox') => {
    const r = run([...defaults, '--space', space, '--id', String(id), ...extra], keyword)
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
  const scopedReplay = (id, keyword) =>
    replay(id, keyword, ['--zone', candidateScope.zone, '--owner', candidateScope.owner], candidateScope.space)
  assert.equal(scopedReplay(fallback, '雪山缆车巡检'), 'returned')
  assert.equal(scopedReplay(exactOutside, '雪山缆车巡检'), 'excluded-by-scope')
  assert.equal(scopedReplay(exactFromCap, '海港栈桥勘测'), 'returned')
  assert.equal(scopedReplay(chunkFromCap, '海角栈桥勘测'), 'returned')
  assert.equal(scopedReplay(exactPriority, '松林山道维护'), 'returned')
  assert.equal(scopedReplay(fallbackExcluded, '松林山道维护'), 'not-in-candidates')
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
