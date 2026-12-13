/**
 * 梳理链路的护栏回归：不联网、不碰真实记忆库。
 *
 * 覆盖：定时器默认不注册（只有 autoConsolidate === true 才注册）、
 * 备份失败则一条都不删、删除走事务（中途抛错整批回滚、条目仍在）、
 * 梳理前的备份文件名带时间戳。
 *
 * 跑法：node tests/test-consolidate.mjs
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createConsolidateAll, createConsolidator, scheduleConsolidate, CONSOLIDATE_INTERVAL_MS } from '../lib/domain/consolidate.mjs'
import { createBackup } from '../lib/core/backup.mjs'
import { rebuildScenes } from '../lib/domain/scenes.mjs'

let pass = 0
let fail = 0
const check = (name, cond, extra) => {
  if (cond) { pass += 1; console.log('  OK  ' + name) }
  else { fail += 1; console.log('  NG  ' + name + (extra ? ` — ${extra}` : '')) }
}

const root = mkdtempSync(join(tmpdir(), 'mem-consolidate-'))
const now = Date.now()

/** 造一份最小库（临时文件，VACUUM INTO 要落盘）。 */
const makeDb = (name) => {
  const path = join(root, name)
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, u TEXT NOT NULL, a TEXT NOT NULL, t INTEGER NOT NULL,
      w REAL NOT NULL DEFAULT 1, emo TEXT NOT NULL DEFAULT '[]', vec BLOB,
      hot INTEGER NOT NULL DEFAULT 1, owner TEXT NOT NULL DEFAULT '', space TEXT NOT NULL DEFAULT 'default',
      hits INTEGER NOT NULL DEFAULT 0, tier INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE facts (id INTEGER PRIMARY KEY AUTOINCREMENT, f TEXT NOT NULL UNIQUE, space TEXT NOT NULL DEFAULT 'default',
      valid_from INTEGER NOT NULL DEFAULT 0, valid_until INTEGER);
    CREATE TABLE scenes (topic TEXT PRIMARY KEY, body TEXT NOT NULL, entry_ids TEXT NOT NULL DEFAULT '[]',
      n INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL, space TEXT NOT NULL DEFAULT 'default');
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE entities (name TEXT NOT NULL, space TEXT NOT NULL, n INTEGER, updated INTEGER, PRIMARY KEY (name,space));
    CREATE TABLE edges (a TEXT NOT NULL, b TEXT NOT NULL, space TEXT NOT NULL, w INTEGER, updated INTEGER, PRIMARY KEY (a,b,space));
    CREATE TABLE stats (k TEXT PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE daily_stats (day TEXT NOT NULL, k TEXT NOT NULL, v INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, k));
  `)
  return { db, path }
}

const ins = (db, u, extra = '') => {
  db.prepare('INSERT INTO entries (u,a,t,w,emo,hot,space) VALUES (?,?,?,?,?,?,?)')
    .run(u, `回 ${u}${extra}`, now, 1, '[]', 0, 'default')
  return Number(db.prepare('SELECT last_insert_rowid() AS id').get().id)
}
const count = (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM entries').get().n)

/** 假的 llm：一次性吐出给定 JSON。 */
const fakeLlm = (json) => ({
  prepareCall: async () => ({
    config: { provider: 'p', model: 'm' },
    stream: async function* () { yield { type: 'text-delta', text: json } },
  }),
})

const noRoute = () => ({ provider: 'p', model: 'm' })
const okBackup = () => ({ ok: true, path: '/dev/null', entries: 0 })

/** 包一层：第 n 次匹配 sql 的 prepare 直接抛错，用来模拟事务中途炸掉。 */
const flaky = (db, pattern, n) => {
  let seen = 0
  return {
    prepare: (sql) => {
      if (pattern.test(sql)) {
        seen += 1
        if (seen === n) throw new Error('boom')
      }
      return db.prepare(sql)
    },
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
  }
}

// ---- 1. 定时器默认不注册 ----
{
  let armed = 0
  const handle = scheduleConsolidate({
    enabled: false,
    run: () => undefined,
    timer: () => { armed += 1; return { unref: () => undefined } },
  })
  check('默认（false）不注册定时器', handle === null && armed === 0)

  const off = scheduleConsolidate({ enabled: undefined, run: () => undefined, timer: () => { armed += 1; return null } })
  check('配置缺省也不注册', off === null && armed === 0)

  let ms = 0
  const on = scheduleConsolidate({
    enabled: true,
    run: () => undefined,
    timer: (_fn, _ms) => { armed += 1; ms = _ms; return { unref: () => undefined } },
  })
  check('autoConsolidate=true 才注册', on !== null && armed === 1)
  check('间隔是 6 小时', ms === CONSOLIDATE_INTERVAL_MS, String(ms))
}

// ---- 2. 备份失败就不删 ----
{
  const { db } = makeDb('backup-fail.db')
  for (const u of ['第一条记忆', '第二条记忆', '第三条记忆', '第四条记忆']) ins(db, u)
  const before = count(db)

  const { consolidateNow } = createConsolidator({
    db,
    bumpStat: () => undefined,
    defaultRoute: noRoute,
    routeFor: noRoute,
    getLlm: () => fakeLlm(JSON.stringify({ merge: [], drop: [1, 2], insight: '' })),
    space: () => 'default',
    backupNow: () => ({ ok: false, reason: 'vacuum-failed' }),
  })
  const r = await consolidateNow()
  check('备份失败直接返回 skipped', r.skipped === 'backup-failed', JSON.stringify(r))
  check('一条都没删', count(db) === before, `${count(db)} / ${before}`)
}

// ---- 3. 没有 backupNow 也不动手 ----
{
  const { db } = makeDb('no-backup.db')
  for (const u of ['甲条记忆', '乙条记忆', '丙条记忆']) ins(db, u)
  const before = count(db)
  const { consolidateNow } = createConsolidator({
    db,
    bumpStat: () => undefined,
    defaultRoute: noRoute,
    routeFor: noRoute,
    getLlm: () => fakeLlm(JSON.stringify({ merge: [], drop: [1], insight: '' })),
    space: () => 'default',
  })
  const r = await consolidateNow()
  check('没接备份函数也拒绝动手', r.skipped === 'backup-failed' && count(db) === before, JSON.stringify(r))
}

// ---- 4. 删除走事务：中途抛错整批回滚 ----
{
  const { db } = makeDb('tx-rollback.db')
  const ids = ['第一条记忆', '第二条记忆', '第三条记忆', '第四条记忆'].map((u) => ins(db, u))
  const before = count(db)
  const { backupNow } = createBackup({
    db,
    memoryDir: root,
    cfgVal: (v, d) => (v ?? d),
    config: {},
    bumpStat: () => undefined,
    dayKeyOf: () => '2026-11-01',
  })

  // 先合两条（第 1 次 DELETE），再删一条（第 2 次 DELETE 抛错）。
  const plan = JSON.stringify({ merge: [{ ids: [ids[0], ids[1]], into: '合并后的一句', reason: '重复' }], drop: [ids[2]], insight: '' })
  const { consolidateNow } = createConsolidator({
    db: flaky(db, /DELETE FROM entries/u, 2),
    bumpStat: () => undefined,
    defaultRoute: noRoute,
    routeFor: noRoute,
    getLlm: () => fakeLlm(plan),
    space: () => 'default',
    backupNow,
  })
  const r = await consolidateNow()
  check('中途抛错返回 tx-failed', r.error === 'tx-failed', JSON.stringify(r))
  check('回滚后条目数不变', count(db) === before, `${count(db)} / ${before}`)
  check('被合掉的那条还在', db.prepare('SELECT COUNT(*) AS n FROM entries WHERE id = ?').get(ids[1]).n === 1)
  const head = db.prepare('SELECT a FROM entries WHERE id = ?').get(ids[0]).a
  check('合并改写也一起回滚了', head === `回 第一条记忆`, head)

  const files = readdirSync(join(root, 'backups'))
  check(
    '梳理前留了带时间戳的备份',
    files.some((f) => /^memory-pre-consolidate-\d+\.db$/u.test(f)),
    files.join(','),
  )
}

// ---- 5. 正常路径：照删、照记账、备份留两份不覆盖 ----
{
  const { db } = makeDb('happy.db')
  const ids = ['这边一条记忆', '那边一条记忆', '第三条记忆', '第四条记忆'].map((u) => ins(db, u))
  const { backupNow } = createBackup({
    db,
    memoryDir: root,
    cfgVal: (v, d) => (v ?? d),
    config: {},
    bumpStat: () => undefined,
    dayKeyOf: () => '2026-11-01',
  })
  const { consolidateNow } = createConsolidator({
    db,
    bumpStat: () => undefined,
    defaultRoute: noRoute,
    routeFor: noRoute,
    getLlm: () => fakeLlm(JSON.stringify({ merge: [], drop: [ids[3]], insight: '' })),
    space: () => 'default',
    backupNow,
  })
  const r = await consolidateNow()
  check('删除照常执行', r.dropped === 1, JSON.stringify(r))
  check('条目确实少了一条', db.prepare('SELECT COUNT(*) AS n FROM entries WHERE id = ?').get(ids[3]).n === 0)
  check('记了 consolidatedAt', Number(db.prepare("SELECT v FROM meta WHERE k='consolidatedAt'").get()?.v) > 0)

  const before = readdirSync(join(root, 'backups')).filter((f) => /^memory-pre-consolidate-/u.test(f)).length
  await consolidateNow()
  const after = readdirSync(join(root, 'backups')).filter((f) => /^memory-pre-consolidate-/u.test(f)).length
  check('每次梳理都新留一份，不覆盖', after === before + 1, `${before} → ${after}`)
}

// ---- A preview must work with SQLite write-protected and never request backup. ----
for (const mode of ['no-llm','no-route','model-failed','model-ok']) {
  const {db}=makeDb('dry-'+mode+'.db')
  try {
    for (const u of ['第一条','第二条','第三条']) ins(db,u)
    db.exec('PRAGMA query_only=ON')
    const {consolidateNow}=createConsolidator({
      db, space:()=> 'default', backupNow(){ throw new Error('preview must not back up') },
      bumpStat(){ throw new Error('preview must not update metrics') },
      defaultRoute: mode==='no-route' ? ()=>null : noRoute,
      getLlm:()=>mode==='no-llm' ? null : mode==='model-failed'
        ? { async prepareCall() { throw new Error('model-fixture-failed') } }
        : fakeLlm('{"merge":[],"drop":[],"insight":""}'),
    })
    const consolidate = createConsolidateAll({db,consolidateNow,space:()=> 'default'})
    const r=await consolidate({dry:true})
    check(mode+'：预览无写入且不建备份', r.dry===true && count(db)===3 &&
      db.prepare('SELECT COUNT(*) AS n FROM meta').get().n===0 && (mode==='model-ok' ? r.count===3 : r.skipped==='preview-needs-model'), JSON.stringify(r))
  } finally { db.close() }
}

// ---- Manual and fallback writes both keep the captured space. ----
for (const model of [true,false]) {
  const {db}=makeDb('space-'+model+'.db')
  try {
    const add=(space,text)=>Number(db.prepare('INSERT INTO entries(u,a,t,w,hot,space) VALUES(?,?,?,1,0,?)')
      .run(text,'synthetic response',now,space).lastInsertRowid)
    const removal=add('work','短')
    add('work','work two'); add('work','work three')
    const untouched=add('default','短')
    add('default','OTHER_SPACE_MARKER'); add('default','other space three')
    let selected='work', providerText=''
    const resultText=JSON.stringify({merge:[],drop:[removal],insight:'work-only synthetic insight'})
    const stream = async function* () { yield {type:'text-delta',text:resultText} }
    const {consolidateNow}=createConsolidator({
      db, space:()=>selected, backupNow:okBackup, defaultRoute:noRoute, bumpStat(){}, embed:async()=>[],
      getLlm:()=>model ? { async prepareCall() {
        selected='default'
        return {config:{provider:'fixture',model:'fixture'},stream:async function*(args) {
          providerText=JSON.stringify(args)
          yield* stream()
        } }
      } } : null,
    })
    const r=await consolidateNow()
    const read=id=>db.prepare('SELECT u,space FROM entries WHERE id=?').get(id)
    check((model?'模型':'备用')+'：只写选定空间', !read(removal)&&read(untouched)?.space==='default'&&r.dropped===1, JSON.stringify(r))
    if(model) {
      check('模型请求不包含其他空间的材料', providerText.includes('work two') && !providerText.includes('OTHER_SPACE_MARKER'))
      check('新规律留在原空间', db.prepare("SELECT space FROM entries WHERE u LIKE '（规律）%'").get()?.space==='work')
    }
  } finally { db.close() }
}

// ---- A writable run keeps derived records belonging to another space intact. ----
{
  const {db}=makeDb('derived-scope.db')
  try {
    for (const u of ['群里那个 bot 收不到消息怎么办','那个 bot 补丁又失效了','bot 的 wakeword 也要重打']) {
      db.prepare("INSERT INTO entries(u,a,t,w,hot,space) VALUES(?,?,?,1,0,'work')").run(u,'synthetic',now)
    }
    rebuildScenes(db,{space:'work'})
    const name=db.prepare("SELECT topic FROM scenes WHERE space='work' LIMIT 1").get()?.topic
    check('测试库已产生可验证的同名场景',typeof name==='string')
    if (name) db.prepare("UPDATE scenes SET space='default',body='default scene' WHERE topic=?").run(name)
    db.prepare("INSERT INTO entities VALUES('default entity','default',3,?)").run(now)
    db.prepare("INSERT INTO meta VALUES('persona','default persona')").run()
    db.prepare("INSERT INTO scenes(topic,body,updated,space) VALUES('stale work','stale',?,'work')").run(now)
    const consolidate=createConsolidateAll({db,space:()=> 'work',consolidateNow:async()=>({merged:0,dropped:1})})
    await consolidate()
    check('重建保留其他空间的同名场景',name && db.prepare("SELECT body FROM scenes WHERE topic=? AND space='default'").get(name)?.body==='default scene')
    check('重建不改其他空间的图谱和画像',db.prepare("SELECT n FROM entities WHERE name='default entity' AND space='default'").get()?.n===3 &&
      db.prepare("SELECT v FROM meta WHERE k='persona'").get()?.v==='default persona')
    check('最大条目 ID 不变也清除旧场景',db.prepare("SELECT COUNT(*) AS n FROM scenes WHERE topic='stale work'").get().n===0)
  } finally {db.close()}
}

// 清理
try { rmSync(root, { recursive: true, force: true }) } catch { /* 临时目录删不掉就算了 */ }

console.log(`\n通过 ${pass}，失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
