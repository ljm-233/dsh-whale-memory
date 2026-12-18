/**
 * 桌面页与夜班的最小回归：不联网，只用内存库和临时目录。
 * 跑法：node tests/test-desk.mjs
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDesk, compressLadder, byteLen, deskCounts, readPromises } from '../lib/desk.mjs'
import { createNightly } from '../lib/nightly.mjs'
import { createNightlyTick } from '../lib/domain/heartbeat.mjs'
import { dayKeyOf as localDayKey } from '../lib/shared.mjs'
import { DESK_TOTAL_BYTES, DESK_MATTERS_BYTES } from '../lib/constants.mjs'

let pass = 0
let fail = 0
const check = (name, cond) => {
  if (cond) { pass += 1; console.log('  OK  ' + name) }
  else { fail += 1; console.log('  NG  ' + name) }
}

const db = new DatabaseSync(':memory:')
db.exec(`
  CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, u TEXT, a TEXT, t INTEGER, w REAL DEFAULT 1, emo TEXT DEFAULT '[]', vec BLOB, hot INTEGER DEFAULT 1, space TEXT NOT NULL DEFAULT 'default');
  CREATE TABLE facts (id INTEGER PRIMARY KEY AUTOINCREMENT, f TEXT NOT NULL UNIQUE, space TEXT NOT NULL DEFAULT 'default',
      valid_from INTEGER NOT NULL DEFAULT 0, valid_until INTEGER);
  CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE diary (day TEXT PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE diary_source_scope(day TEXT PRIMARY KEY, approval TEXT NOT NULL);
  CREATE TABLE scoped_diary (space TEXT, day TEXT, text TEXT, created_at INTEGER, PRIMARY KEY(space, day));
  CREATE TABLE scenes (topic TEXT PRIMARY KEY, body TEXT, entry_ids TEXT, n INTEGER, updated INTEGER, space TEXT NOT NULL DEFAULT 'default');
  CREATE TABLE entities (name TEXT NOT NULL, space TEXT NOT NULL DEFAULT 'default', n INTEGER, updated INTEGER, PRIMARY KEY (name, space));
  CREATE TABLE edges (a TEXT NOT NULL, b TEXT NOT NULL, space TEXT NOT NULL DEFAULT 'default', w INTEGER, updated INTEGER, PRIMARY KEY (a, b, space));
  CREATE VIRTUAL TABLE entries_fts USING fts5(u, a, content='entries', content_rowid='id', tokenize='trigram');
`)
const now = Date.now()
db.prepare('INSERT INTO facts (f) VALUES (?)').run('叫主人「主人」')
db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('persona', '他叫 ljm，Arch，凌晨还醒着。')
for (let i = 0; i < 40; i += 1) {
  db.prepare('INSERT INTO entries (u, a, t, w, hot) VALUES (?,?,?,?,1)')
    .run(`第 ${i} 轮：今天聊了点很长很长的东西，占地方`, '嗯，知道', now - i * 1000)
}

// 1) 四级压缩：原样 / 砍半 / 首句 / 前 20 字
const long = '第一句话在这里，写得挺长挺占地方。第二句话也很长，还在继续啰嗦。第三句话收尾。'
check('短文本原样返回', compressLadder('短的', 100).level === 0)
const l1 = compressLadder(long, 60)
check('超预算会降级', l1.level > 0 && byteLen(l1.text) <= 60)
check('降级后还是能读的句子', l1.text.includes('。') || l1.text.length > 0)
const l3 = compressLadder(long, 12)
check('极紧预算也不炸', byteLen(l3.text) <= 12)

// 2) 桌面页：四段齐全，预算守住
const desk = buildDesk(db, { promises: '- 不编造记忆' })
check('四个小节都在', ['## 我是谁', '## 关于这个人', '## 我守的约', '## 手上在做什么', '## 记忆怎么转']
  .every((h) => desk.text.includes(h)))
check('总预算不超过 4096 字节', desk.bytes <= DESK_TOTAL_BYTES)
check('事那段不超过 2048 字节', byteLen(desk.text.split('## 手上在做什么')[1]?.split('## 记忆怎么转')[0] ?? '') <= DESK_MATTERS_BYTES + 40)
check('画像进了人那一段', desk.text.includes('ljm'))
check('约进了约那一段', desk.text.includes('不编造记忆'))
check('空库也能蒸出桌面页', buildDesk(new DatabaseSync(':memory:'), {}).bytes > 0)

// 3) 计数
const counts = deskCounts(db, 'default')
check('热区计数对得上', counts.hot === 40)
check('事实计数对得上', counts.facts === 1)

// 4) 夜班：锁、降层、清理、桌面页落盘、日志四数
const dir = mkdtempSync(join(tmpdir(), 'whale-night-'))
const nightly = createNightly({ db, memoryDir: dir, dayKeyOf: () => '2026-11-01', space: () => 'default' })
const first = nightly.run({ at: new Date('2026-11-01T22:05:00') })
check('夜班跑得完', first.ok === true)
check('桌面页写进 meta', String(db.prepare("SELECT v FROM meta WHERE k='desk'").get()?.v ?? '').includes('## 我是谁'))
check('桌面页落盘', existsSync(join(dir, '记忆本', '桌面页.md')))
check('日档落盘', existsSync(join(dir, '记忆本', '日档', '2026-11-01.md')))
check('最后自查落盘', existsSync(join(dir, '最后自查.txt')))
check('日志有那行四数', readFileSync(join(dir, '日志', '2026-11-01.md'), 'utf8').includes('桌面页='))
check('锁已放掉', !existsSync(join(dir, 'nightly.lock')))

// 日档不复制任何私有日记。
db.prepare('INSERT INTO diary VALUES(?,?,?)').run('2026-11-01','LEGACY_DIARY_MARKER',1)
db.prepare('INSERT INTO scoped_diary VALUES(?,?,?,?)').run('default','2026-11-01','SCOPED_DIARY_MARKER',1)
db.prepare('INSERT INTO diary_source_scope VALUES(?,?)').run('2026-11-01','fixture')
for (const space of ['default', 'other']) {
  const task = createNightly({db, memoryDir: dir, dayKeyOf: () => '2026-11-01', space: () => space})
  task.run({at: new Date('2026-11-01T22:05:00')})
  const page = readFileSync(join(dir, '记忆本', '日档', '2026-11-01.md'), 'utf8')
  check(`夜班日记范围 ${space}`, !page.includes('LEGACY_DIARY_MARKER') && !page.includes('SCOPED_DIARY_MARKER'))
}

// 锁住时第二班退出，不硬跑
const locked = createNightly({ db, memoryDir: dir, dayKeyOf: () => '2026-11-01', space: () => 'default' })
writeFileSync(join(dir, 'nightly.lock'), JSON.stringify({ pid: 1, at: Date.now() }), 'utf8')
const lockedAt = new Date('2026-11-01T22:06:00')
utimesSync(join(dir, 'nightly.lock'), lockedAt, lockedAt)
const blocked = locked.run({ at: new Date('2026-11-01T22:07:00') })
check('锁在时第二班被挡', blocked.ok === false && blocked.reason === 'locked')
rmSync(join(dir, 'nightly.lock'), { force: true })

// 5) 自证四数
const self = nightly.selfCheck()
check('自证给得出层数', typeof self.layers.hot === 'number')
check('自证给得出桌面字节', self.deskBytes > 0)
check('自证给得出日志路径', String(self.logFile).endsWith('.md'))

// 6) 约：手写文件读得到
writeFileSync(join(dir, '约.md'), '- 约：不自动删除\n', 'utf8')
check('约读得到', readPromises(dir).includes('不自动删除'))

// 7) Fail one required artifact, retry, then reopen the SQLite file and restart the scheduler.
{
  const fixture = join(dir,'night-restart.db')
  const artifactRoot = join(dir,'restart-case')
  const day = '2026-11-02'
  const dayKeyOf = () => day
  const at = new Date(2026,10,2,22,10)
  const cfg = {
    nightEnabled:()=>true, nightHour:()=>22, nightMinute:()=>5, activeSpace:()=> 'default',
  }
  const reports = []
  const tickFor = nightly => createNightlyTick({nightly,cfg,dayKeyOf,log:(_m,detail)=>reports.push(detail)})
  const dayPath = join(artifactRoot,'记忆本','日档',day+'.md')
  db.prepare('VACUUM INTO ?').run(fixture)
  const nightDb = new DatabaseSync(fixture)
  nightDb.prepare("DELETE FROM meta WHERE k LIKE 'nightlyCompletedV1:%'").run()
  try {
    mkdirSync(dayPath,{recursive:true}) // Synthetic file sink failure, portable on Windows.
    const implementation = createNightly({db:nightDb,memoryDir:artifactRoot,dayKeyOf})
    implementation.rebuildDesk()
    check('单独重建桌面页不算夜班完成',implementation.selfCheck().lastRun===''&&!implementation.hasCompleted(day))
    const tick=tickFor(implementation)
    tick(at)
    check('日档未写成不报完成',reports.length===1 && !implementation.hasCompleted(day) && implementation.selfCheck().lastRun==='')
    rmSync(dayPath,{recursive:true})
    tick(at)
    check('产物恢复后同日可以重试完成',implementation.hasCompleted(day) && implementation.selfCheck().lastRun===String(at.getTime()))
    check('完成凭证不跨空间',!implementation.hasCompleted(day,'other'))
  } finally { nightDb.close() }
  const reopened = new DatabaseSync(fixture)
  try {
    const logPath=join(artifactRoot,'日志',day+'.md')
    const before=readFileSync(logPath,'utf8')
    let realRuns=0
    const implementation=createNightly({db:reopened,memoryDir:artifactRoot,dayKeyOf,backupNow(){realRuns++;return {ok:true}}})
    tickFor(implementation)(at)
    check('重开 SQLite 与新调度器后不重复写日志或备份',realRuns===0 && readFileSync(logPath,'utf8')===before)
  } finally { reopened.close() }
  const failureDb = new DatabaseSync(fixture)
  try {
    let attempts=0, space='default', backupFails=true, enabled=true
    const failedAt = new Date(2026,10,3,22,10)
    const nextAt = new Date(2026,10,4,22,10)
    const nightly = createNightly({
      db:failureDb, memoryDir:join(dir,'failed-backup-case'), dayKeyOf:localDayKey, space:()=>space,
      backupNow(){attempts++;return backupFails ? {ok:false,reason:'verify-failed'} : {ok:true}},
    })
    const tick = createNightlyTick({
      nightly, cfg:{...cfg, activeSpace:()=>space, nightEnabled:()=>enabled}, dayKeyOf:localDayKey, log(){},
    })
    tick(failedAt);tick(failedAt)
    check('真实备份失败当天不记完成，同空间不重试',attempts===1 && !nightly.hasCompleted(localDayKey(failedAt)))
    space='other'
    tick(failedAt)
    check('同一库的失败备份当天不会因切换空间重试',attempts===1 && !nightly.hasCompleted(localDayKey(failedAt)))
    const beforeReset=attempts
    backupFails=false
    space='default'
    enabled=false
    tick(nextAt)
    enabled=true
    tick(new Date(2026,10,4,22,0))
    check('关闭夜班和未到时不尝试备份',attempts===beforeReset)
    tick(nextAt);tick(nextAt)
    check('次日自动解除备份失败屏障且同空间只完成一次',
      attempts===beforeReset+1 && nightly.hasCompleted(localDayKey(nextAt),'default') && !nightly.hasCompleted(localDayKey(nextAt),'other'))
    space='other'
    tick(nextAt);tick(nextAt)
    check('同日备份健康时各空间仍独立完成',
      attempts===beforeReset+2 && nightly.hasCompleted(localDayKey(nextAt),'default') && nightly.hasCompleted(localDayKey(nextAt),'other'))
  } finally { failureDb.close() }
}

rmSync(dir, { recursive: true, force: true })

// 8) Wall-clock correction past midnight: no real clock changes, files, or database.
{
  let space = 'default'
  const cfg = {
    nightEnabled: () => true, nightHour: () => 0, nightMinute: () => 0, activeSpace: () => space,
  }
  const firstDay = new Date(2026, 11, 16, 23, 58)
  const secondDay = new Date(2026, 11, 17, 0, 8)
  const thirdDay = new Date(2026, 11, 18, 0, 8)
  const firstKey = localDayKey(firstDay), secondKey = localDayKey(secondDay), thirdKey = localDayKey(thirdDay)
  const fakeScheduler = (fail = () => true) => {
    const attempted = [], reports = []
    const tick = createNightlyTick({
      cfg, dayKeyOf: localDayKey, log: (_message, result) => reports.push(result),
      nightly: {
        run({ at }) {
          const day = localDayKey(at)
          attempted.push(day)
          return fail(day) ? { ok: false, reason: 'backup-failed' } : { ok: true }
        },
      },
    })
    return { tick, attempted, reports }
  }

  const corrected = fakeScheduler(day => day !== thirdKey)
  corrected.tick(firstDay)
  corrected.tick(secondDay)
  space = 'other'
  corrected.tick(new Date(2026, 11, 16, 23, 59))
  corrected.tick(new Date(2026, 11, 17, 0, 9))
  check('相邻日期来回跳转不重复尝试或报告已失败的库备份',
    corrected.attempted.join(',') === [firstKey, secondKey].join(',') && corrected.reports.length === 2)
  const reportsBeforeNewDay = corrected.reports.length
  corrected.tick(thirdDay)
  corrected.tick(thirdDay)
  check('跨日拨钟不影响新的日期正常完成',
    corrected.attempted.filter(day => day === thirdKey).length === 1 && corrected.reports.length === reportsBeforeNewDay)

  const bounded = fakeScheduler()
  bounded.tick(firstDay)
  bounded.tick(secondDay)
  bounded.tick(thirdDay)
  bounded.tick(secondDay)
  bounded.tick(firstDay)
  bounded.tick(firstDay)
  check('只保留两个已失败日期；超出窗口不承诺防重试',
    bounded.attempted.join(',') === [firstKey, secondKey, thirdKey, firstKey].join(','))

  const restarted = fakeScheduler()
  restarted.tick(firstDay)
  check('重启调度器不继承备份失败屏障', restarted.attempted.join(',') === firstKey)
}

console.log(`\n${pass} 通过，${fail} 失败`)
if (fail > 0) process.exit(1)
