import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openMemory } from '../lib/core/schema.mjs'
import { keywordIds, searchEntries, diagnoseCardRecall } from '../lib/core/entries.mjs'

const root = mkdtempSync(join(tmpdir(), 'whale-recall-diagnostic-'))
const source = join(root, 'source.db')
const snapshot = join(root, 'synthetic.snapshot.db')
const postingSnapshot = join(root, 'posting.snapshot.db')
const offSnapshot = join(root, 'fts-off.snapshot.db')
const alternateSnapshot = join(root, 'fts-alternate.snapshot.db')
const cli = fileURLToPath(new URL('../scripts/diagnose-recall.mjs', import.meta.url))
const candidateScope = { space: 'scoped-candidate-space', zone: 'cold', owner: 'scoped-fixture' }

const literalSpace = 'literal-search-fixture'
const literalOther = 'literal-search-other'
const literalRows = [
  ['电量5%', '', 0], ['电量50', '', 0],
  ['A_B ZX', '', 0], ['A0B ZX', '', 0],
  ['literal ! marks', '', 0], ['雪洲曾见彩塔', '', 0],
  ['无关普通', '', 1], ['assistant fixture', '确认5% U_T!', 1],
  ['alternate A_B ZX', 'alt5%', 1, true],
  ['mix!%_ TEST', '', 0], ['ALPHA', '', 0], ['alt nothing', '', 1, true],
]
const literalCases = [
  ['%', [1,8,10]], ['_', [3,8,10]], ['5%', [1,8]], ['A_', [3]],
  ['A_B', [3]], ['A_ZX', [3], []], ['U_', [8]], ['!', [5,8,10]],
  ['!_', []], ['mix!%_', [10]], ['雪洲彩塔', [6], []], ['alpha', [11]],
  ['不存在的合成词', []], ['', [1,2,3,4,5,6,7,8,10,11]],
]
const ordered = xs => xs.slice().sort((a,b) => a-b)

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
  let literalIds
  let missingPosting, postingCompetitor, unrelatedPosting, quotePosting, astralPosting, casePosting
  let fallbackWithoutPosting, cappedPosting, assistantPosting
  const inScope = []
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

    literalIds = literalRows.map(([u,a,hot,other],i) => Number(add.run(
      u,a,fixedTime+i,1,'[]',hot,'literal-owner',other?literalOther:literalSpace).lastInsertRowid))
    db.prepare('VACUUM INTO ?').run(snapshot)

    // Preserve source text but remove only a target's posting. A competing exact
    // hit suppresses the fallback, reproducing the ambiguous ordinary outcome.
    const missingText = '蓝鲸灯塔温标完成'
    missingPosting = addRow(missingText, 1)
    postingCompetitor = addRow('灯塔温标对照', 2)
    unrelatedPosting = addRow('松鼠邮递', 1)
    quotePosting = addRow('风筝"温标', 1)
    astralPosting = addRow('𠀀灯塔', 1)
    casePosting = addRow('lighthouse fixture', 1)
    const discardPosting = db.prepare("INSERT INTO entries_fts(entries_fts,rowid,u,a) VALUES('delete',?,?,?)")
    discardPosting.run(missingPosting, missingText, '')
    const fallbackText = '霞光桥墩维修完成'
    fallbackWithoutPosting = addRow(fallbackText, 1)
    discardPosting.run(fallbackWithoutPosting, fallbackText, '')
    assistantPosting = Number(add.run('对照用户', '极光温计', fixedTime, 1, '[]', 1, '', 'sandbox').lastInsertRowid)
    db.exec('BEGIN')
    for (let i = 0; i < 501; i++) inScope.push(addRow('新月温标 样例 ' + i, 1))
    db.exec('COMMIT')
    db.prepare('VACUUM INTO ?').run(postingSnapshot)
    db.exec('DROP TABLE entries_fts')
    db.prepare('VACUUM INTO ?').run(offSnapshot)
    db.exec("CREATE VIRTUAL TABLE entries_fts USING fts5(u,a,content='entries',content_rowid='id',tokenize='unicode61')")
    db.exec("INSERT INTO entries_fts(entries_fts) VALUES('rebuild')")
    db.prepare('VACUUM INTO ?').run(alternateSnapshot)
  } finally { db.close() }

  // Select an actually capped ID from the same snapshot, rather than relying on
  // FTS's unspecified candidate order remaining unchanged across VACUUM.
  const cappedDb = new DatabaseSync(postingSnapshot, { readOnly: true })
  try {
    const capped = new Set(keywordIds(cappedDb, '新月温标', { allowRepair: false }))
    assert.equal(capped.size, 500)
    cappedPosting = inScope.find(id => !capped.has(id))
    assert.ok(cappedPosting)
  } finally { cappedDb.close() }

  const before = readFileSync(snapshot)
  const postingBefore = [postingSnapshot, offSnapshot, alternateSnapshot].map(p => readFileSync(p))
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
  const postingReplay = (id, keyword, { db = postingSnapshot, evidence = true, extra = [] } = {}) => {
    const r = run(['--db', db, '--space', 'sandbox', '--id', String(id),
      ...(evidence ? ['--posting-evidence'] : []), ...extra], keyword)
    assert.equal(r.status, 0, r.stderr)
    const result = JSON.parse(r.stdout)
    assert.deepEqual(Object.keys(result).sort(), ['outcome', 'replay', 'storeEvidence', 'toolEvidence'])
    assert.equal(result.outcome, 'snapshot-replay')
    assert.ok(!r.stdout.includes(db) && !r.stdout.includes('温标') && !r.stdout.includes('邮递'))
    return result.replay
  }
  // The ordinary report remains unchanged and cannot distinguish these causes.
  assert.deepEqual(postingReplay(missingPosting, '灯塔温标', { evidence: false }),
    { outcome: 'not-in-candidates', limit: 3 })
  assert.deepEqual(postingReplay(unrelatedPosting, '灯塔温标', { evidence: false }),
    { outcome: 'not-in-candidates', limit: 3 })
  assert.deepEqual(postingReplay(missingPosting, '灯塔温标'),
    { outcome: 'not-in-candidates', limit: 3, exactPostingEvidence: 'missing' })
  assert.deepEqual(postingReplay(unrelatedPosting, '灯塔温标'),
    { outcome: 'not-in-candidates', limit: 3, exactPostingEvidence: 'not-applicable' })
  assert.deepEqual(postingReplay(postingCompetitor, '灯塔温标'),
    { outcome: 'returned', limit: 3, exactPostingEvidence: 'present' })
  assert.deepEqual(postingReplay(fallbackWithoutPosting, '霞光桥墩'),
    { outcome: 'returned', limit: 3, exactPostingEvidence: 'missing' })
  assert.deepEqual(postingReplay(assistantPosting, '极光温计'),
    { outcome: 'returned', limit: 3, exactPostingEvidence: 'present' })
  assert.equal(postingReplay(cappedPosting, '新月温标').outcome, 'not-in-candidates')
  assert.equal(postingReplay(cappedPosting, '新月温标').exactPostingEvidence, 'present')
  assert.deepEqual(postingReplay(target, '灯塔巡检'),
    { outcome: 'outside-return-limit', limit: 3, exactPostingEvidence: 'present' })
  // No extra evidence when scope/absence already explains the replay.
  assert.deepEqual(postingReplay(otherSpace, '灯塔巡检'), { outcome: 'excluded-by-scope', limit: 3 })
  assert.deepEqual(postingReplay(postingCompetitor, '灯塔温标', { extra: ['--owner', 'other-fixture'] }),
    { outcome: 'excluded-by-scope', limit: 3 })
  assert.deepEqual(postingReplay(postingCompetitor, '灯塔温标', { extra: ['--zone', 'cold'] }),
    { outcome: 'excluded-by-scope', limit: 3 })
  assert.deepEqual(postingReplay(999999, '灯塔温标'), { outcome: 'target-not-in-snapshot', limit: 3 })
  assert.equal(postingReplay(postingCompetitor, '温标').exactPostingEvidence, 'not-applicable')
  assert.equal(postingReplay(quotePosting, '风筝"温标').exactPostingEvidence, 'not-applicable')
  assert.equal(postingReplay(astralPosting, '𠀀灯塔').exactPostingEvidence, 'not-applicable')
  assert.equal(postingReplay(casePosting, 'LIGHTHOUSE').exactPostingEvidence, 'not-applicable')
  assert.equal(postingReplay(casePosting, 'lighthouse').exactPostingEvidence, 'present')
  assert.equal(postingReplay(postingCompetitor, '灯塔 温标').exactPostingEvidence, 'not-applicable')
  assert.equal(postingReplay(postingCompetitor, undefined).exactPostingEvidence, 'not-applicable')
  assert.deepEqual(postingReplay(postingCompetitor, '灯塔温标', { db: offSnapshot }),
    { outcome: 'returned', limit: 3, exactPostingEvidence: 'unknown' })
  assert.equal(postingReplay(postingCompetitor, '灯塔温标', { db: alternateSnapshot }).exactPostingEvidence, 'unknown')
  const invalidId = run(['--db', postingSnapshot, '--space', 'sandbox', '--id', 'invalid', '--posting-evidence'], '灯塔温标')
  assert.equal(invalidId.status, 1)
  assert.ok(!invalidId.stderr.includes(postingSnapshot) && !invalidId.stderr.includes('温标'))
  for (const [i, p] of [postingSnapshot, offSnapshot, alternateSnapshot].entries()) {
    assert.deepEqual(readFileSync(p), postingBefore[i], 'posting evidence never modifies the snapshot')
  }
  for (const [flag, value, expected] of [
    ['--tool-evidence', 'not-registered', 'tool-not-registered'],
    ['--tool-evidence', 'other', 'other-tool'],
    ['--store-evidence', 'different', 'different-store'],
  ]) {
    const r = run(['--db', join(root, 'must-not-exist.db'), flag, value, '--posting-evidence'])
    assert.equal(r.status, 0, r.stderr)
    const report = JSON.parse(r.stdout)
    assert.equal(report.outcome, expected)
    assert.equal(report.replay, null)
  }

  for (const [p,indexed] of [[snapshot,true],[offSnapshot,false]]) {
    const pinned = readFileSync(p)
    const synthetic = new DatabaseSync(p,{readOnly:true})
    try {
      assert.equal(Boolean(synthetic.prepare("SELECT 1 FROM sqlite_schema WHERE name='entries_fts'").get()),indexed)
      for (const [keyword,withFts,withoutFts=withFts] of literalCases) {
        const selected = indexed?withFts:withoutFts
        const expected = selected.map(i=>literalIds[i-1])
        const actual = searchEntries(synthetic,{space:literalSpace,keyword,limit:100}).map(r=>r.id)
        assert.deepEqual(ordered(actual),ordered(expected),JSON.stringify({indexed,keyword}))
        // Card mode has limit <=8; don't conflate blank-query cap with keyword semantics.
        if (!keyword) continue
        for (const [i,targetId] of literalIds.entries()) {
          const outcome=diagnoseCardRecall(synthetic,{space:literalSpace,keyword,targetId,limit:8}).outcome
          assert.equal(outcome,literalRows[i][3]?'excluded-by-scope':selected.includes(i+1)?'returned':'not-in-candidates',JSON.stringify({indexed,keyword,i}))
        }
      }
    } finally { synthetic.close() }
    for (const [keyword,id,expected] of [['%',literalIds[3],'not-in-candidates'],['U_',literalIds[7],'returned']]) {
      const r=run(['--db',p,'--space',literalSpace,'--id',String(id),'--limit','8'],keyword)
      assert.equal(r.status,0,r.stderr)
      assert.deepEqual(JSON.parse(r.stdout).replay,{outcome:expected,limit:8})
    }
    assert.deepEqual(readFileSync(p),pinned,'literal search does not mutate snapshot')
  }
  const missing = run(['--db', join(root, 'must-not-exist.db'), '--space', 'sandbox', '--id', '1'])
  assert.equal(missing.status, 1)
  assert.ok(!missing.stderr.includes(root))
  assert.deepEqual(readdirSync(root).sort(), filesBefore, 'no new SQLite sidecars or output files')
  console.log('RECALL_DIAGNOSTIC_OK: scoped, ranked, read-only, no query or memory in report')
} finally { rmSync(root, { recursive: true, force: true }) }
