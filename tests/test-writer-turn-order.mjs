import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { listFacts, recentConflicts, recordFact } from '../lib/core/facts.mjs'
import { openMemory } from '../lib/core/schema.mjs'
import { extractFacts } from '../lib/language.mjs'
import { createWriter } from '../lib/writer.mjs'

const before = '我叫深海小鲸甲'
const after = '我叫深海小鲸乙'
const deferred = () => Promise.withResolvers()

function fixture(t, embed, admit) {
  let scope = 'default'
  const dir = mkdtempSync(join(tmpdir(), 'whale-turn-order-'))
  const db = openMemory({ memoryDir: dir, dbPath: join(dir, 'memory.db'), config: {}, space: () => scope })
  t.after(() => { db.close(); rmSync(dir, { recursive:true, force:true }) })
  const writer = createWriter({ db, space: () => scope, embed, admit })
  let seq = 0
  const flush = (text, space = 'default', assistant = '') => {
    scope = space
    const id = String(++seq)
    writer.setUser(text, '', id)
    if (assistant !== '') writer.setAssistant(assistant, id)
    return writer.flush(id)
  }
  return { db, writer, flush, facts: (space) => listFacts(db, { space }).map(x => x.f) }
}

test('same-space slow embedding cannot make an older fact replace a later turn', async t => {
  const slow = deferred()
  const starts = []
  const { db, flush, facts } = fixture(t, ([s]) => {
    starts.push(s)
    return s === before ? slow.promise : null
  })
  const a = flush(before)
  const b = flush(after)
  assert.deepEqual(starts, [before, after], 'embeddings still start concurrently')
  slow.resolve(null)
  await Promise.all([a, b])
  assert.deepEqual(facts(), [after])
  assert.deepEqual(db.prepare('SELECT u FROM entries ORDER BY id').all().map(r => r.u), [before, after])
})

test('waiting for a turn in one space does not hold up a different space', async t => {
  const slow = deferred()
  const { flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : null)
  const waiting = flush(before)
  try {
    await flush(after, 'independent-space')
    assert.deepEqual(facts('independent-space'), [after])
    assert.deepEqual(facts(), [])
  } finally { slow.resolve(null); await waiting }
})

test('failed embedding and admission drops do not strand later turns', async t => {
  const slow = deferred()
  const { flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : null,
    (s) => s === before ? 'drop' : '')
  const a = flush(before)
  const b = flush(after)
  slow.reject(new Error('synthetic embedding unavailable'))
  await Promise.all([a, b])
  assert.deepEqual(facts(), [after])
})

test('failed saving still rejects its caller, without blocking the rest of the queue', async t => {
  const slow = deferred()
  const { db, flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : null)
  db.exec("CREATE TRIGGER fixture_reject_first BEFORE INSERT ON entries WHEN new.u = '我叫深海小鲸甲' BEGIN SELECT RAISE(ABORT, 'fixture write error'); END")
  const a = flush(before)
  const rejection = assert.rejects(a, /fixture write error/)
  const b = flush(after)
  slow.resolve(null)
  await Promise.all([rejection, b])
  assert.deepEqual(facts(), [after])
})

test('graceful close drains completed turns without waiting for embeddings or duplicating them', async t => {
  const slow = deferred()
  const { db, writer, flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : [new Float32Array([1, 0])])
  const a = flush(before)
  const b = flush(after)
  writer.setUser('still in progress', '', 'incomplete')
  await Promise.resolve() // the newer embedding is ready, but its commit still waits
  writer.stop()
  writer.stop()
  assert.deepEqual(facts(), [after])
  const rows = () => db.prepare('SELECT u,length(vec) AS bytes FROM entries ORDER BY id').all().map(r => [r.u,r.bytes])
  assert.deepEqual(rows(), [[before,null], [after,8]])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entry_evidence').get().n,2)
  slow.resolve([new Float32Array([3, 0])])
  await Promise.all([a,b,writer.flush('incomplete'),flush('not accepted after close')])
  assert.deepEqual(rows(), [[before,null], [after,8]])
})

test('a queued turn failing during graceful close does not lose the next completed turn', async t => {
  const slow = deferred()
  const { db, writer, flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : null)
  db.exec("CREATE TRIGGER fixture_reject_close BEFORE INSERT ON entries WHEN new.u = '我叫深海小鲸甲' BEGIN SELECT RAISE(ABORT, 'fixture close write error'); END")
  const a = flush(before)
  const b = flush(after)
  writer.stop()
  assert.deepEqual(facts(),[after])
  slow.reject(new Error('late mock vector failure'))
  await Promise.all([a,b])
  assert.deepEqual(facts(),[after])
})

test('a known expired fact does not roll back the completed dialogue or rewrite fact history', async t => {
  const clock = t.mock.method(Date, 'now', () => 2000)
  const warn = t.mock.method(console, 'warn', () => {})
  const { db, flush, facts } = fixture(t, async () => null)
  const history = () => listFacts(db, { includeExpired: true }).map(f => [f.f, f.valid_from, f.valid_until])
  const conflicts = () => recentConflicts(db).map(f => [f.oldText, f.newText, f.created])

  clock.mock.mockImplementation(() => 1000)
  await flush(before, 'default', 'first reply')
  clock.mock.mockImplementation(() => 2000)
  await flush(after, 'default', 'second reply')
  assert.deepEqual(history(), [[after, 2000, null], [before, 1000, 2000]])
  assert.deepEqual(conflicts(), [[before, after, 2000]])

  clock.mock.mockImplementation(() => 3000)
  await flush(before, 'default', 'third reply')
  assert.deepEqual(db.prepare('SELECT u,a FROM entries ORDER BY id').all().map(r => [r.u, r.a]),
    [[before, 'first reply'], [after, 'second reply'], [before, 'third reply']])
  const thirdId = db.prepare('SELECT MAX(id) AS id FROM entries').get().id
  const evidence = db.prepare('SELECT source_kind,source FROM entry_evidence WHERE entry_id=? ORDER BY rowid').all(thirdId)
  assert.deepEqual(evidence.map(r => [r.source_kind, r.source]), [['user', before], ['assistant', 'third reply']])
  assert.deepEqual(facts(), [after])
  assert.deepEqual(history(), [[after, 2000, null], [before, 1000, 2000]])
  assert.deepEqual(conflicts(), [[before, after, 2000]])
  assert.deepEqual(warn.mock.calls.map(c => c.arguments),
    [['[whale-memory] 对话已保存；旧事实候选未更新:', 1]])
})

test('an unrelated fact-insert failure still rejects and rolls back that turn', async t => {
  const { db, flush, facts } = fixture(t, async () => null)
  await flush(before, 'default', 'first reply')
  db.exec(`CREATE TRIGGER fixture_unexpected_fact_error BEFORE INSERT ON facts WHEN new.f = '${after}'
    BEGIN SELECT RAISE(ABORT, 'fixture unexpected fact write'); END`)
  await assert.rejects(flush(after, 'default', 'second reply'), /fixture unexpected fact write/)
  assert.deepEqual(facts(), [before])
  assert.deepEqual(db.prepare('SELECT u FROM entries ORDER BY id').all().map(r => r.u), [before])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entry_evidence').get().n, 2)
  assert.equal(recentConflicts(db).length, 0)
  await flush('ordinary future turn')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entries').get().n, 2)
})

test('a text collision with expired history in another space is not a same-space skip', async t => {
  const other = '我叫深海小鲸丙'
  const { db, flush, facts } = fixture(t, async () => null)
  await flush(before)
  await flush(after)
  await flush(other, 'second-space')
  await assert.rejects(flush(before, 'second-space'), /UNIQUE constraint failed: facts\.f/)
  assert.deepEqual(facts('second-space'), [other])
  assert.deepEqual(facts(), [after])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entries').get().n, 3)
})

const noisyAssertions = [
  '补充一下，我是在排查测试配置',
  '顺便说一句，我是说测试不是部署',
  '我是在排查测试配置',
  '我在Windows回归测试',
  '我用数据库副本跑它自己的记忆卡渲染',
  '“我喜欢乌龙茶”',
  '菲比说：我喜欢乌龙茶。',
  '我喜欢乌龙茶，但这句话只是示例',
  '我喜欢乌龙茶？',
  '我喜欢乌龙茶?',
  '我喜欢乌龙茶……',
  '我喜欢乌龙茶但是这只是例句',
  '我喜欢乌龙茶...',
  '我叫你先等一下',
  '我叫个外卖',
  '我叫一名同事过来',
  '我叫谁',
  '我叫一杯咖啡',
  '我叫醒了他',
  '我叫救护车',
  '我住在杭州吗',
  '我住在杭州几天',
  '我住在朋友家一周',
  '我住在酒店3天',
  '我住在宿舍半个月',
  '我住在宾馆２晚',
  '我住在酒店3天了',
  '我住在酒店3 天',
  '我住在酒店 3 天了',
  '我住在民宿三天了',
  '我住在朋友家一周了',
  '我住在宾馆２ 晚',
  '我住在学校宿舍半 个月了',
  '我住在旅馆半个 月',
  '我住在杭州还是上海',
  '我喜欢今天的茶',
  '我喜欢就试试',
  '我喜欢哪种茶',
  '我喜欢不喜欢喝茶',
  '我爱不爱喝茶',
  '我喜欢用独立副本来验证这些不容易复现的异常并记录每一次操作的完整步骤和最终的检查结果',
]

test('fact extraction keeps complete standalone facts and rejects contextual or truncated matches', () => {
  for (const text of noisyAssertions) assert.deepEqual(extractFacts(text), [], text)
  for (const [input, expected] of [
    ['我叫小明', '我叫小明'],
    ['我的名字是 Fubi。', '我的名字是 Fubi'],
    ['我名字叫他山', '我名字叫他山'],
    ['我住在杭州。', '我住在杭州'],
    ['我住在三亚', '我住在三亚'],
    ['我住在十日町', '我住在十日町'],
    ['我住在七天酒店', '我住在七天酒店'],
    ['我住在学校宿舍', '我住在学校宿舍'],
    ['我住在朋友家', '我住在朋友家'],
    ['我住在旅馆3号楼', '我住在旅馆3号楼'],
    ['我住在酒店3月街', '我住在酒店3月街'],
    ['我住在三天酒店', '我住在三天酒店'],
    ['我住在宾馆3号', '我住在宾馆3号'],
    ['我住在学校宿舍3号', '我住在学校宿舍3号'],
    ['我喜欢茶', '我喜欢茶'],
    ['我喜欢用独立副本来验证这些不容易复现的异常', '我喜欢用独立副本来验证这些不容易复现的异常'],
  ]) assert.deepEqual(extractFacts(input), [expected], input)
})

test('writer retains chat and source evidence without automatically writing contextual snippets', async t => {
  const { db, flush, facts } = fixture(t, async () => null)
  const messages = [...noisyAssertions, '我喜欢茶']
  for (const text of messages) await flush(text, 'default', 'fixture reply')
  assert.deepEqual(facts(), ['我喜欢茶'])
  assert.deepEqual(db.prepare('SELECT u FROM entries ORDER BY id').all().map(r => r.u), messages)
  assert.deepEqual(
    db.prepare("SELECT source FROM entry_evidence WHERE source_kind='user' ORDER BY entry_id").all().map(r => r.source),
    messages,
  )
  const explicit = '这是一条通过显式 API 整理的规则'
  recordFact(db, { text: explicit, space: 'default' })
  assert.ok(facts().includes(explicit))
})
