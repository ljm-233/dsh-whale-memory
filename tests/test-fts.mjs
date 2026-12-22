/**
 * 全文索引体检与重建的回归：索引和正文对不上时要能自己发现并修好。
 * 跑法：node tests/test-fts.mjs
 */
import { DatabaseSync } from 'node:sqlite'
import { checkFts, rebuildFts, isCorrupt } from '../lib/core/fts.mjs'
import { keywordIds } from '../lib/core/entries.mjs'

let pass = 0
let fail = 0
const check = (name, cond) => {
  if (cond) { pass += 1; console.log('  OK  ' + name) }
  else { fail += 1; console.log('  NG  ' + name) }
}

const db = new DatabaseSync(':memory:')
db.exec(`
  CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, u TEXT, a TEXT);
  CREATE VIRTUAL TABLE entries_fts USING fts5(u, a, content='entries', content_rowid='id', tokenize='trigram');
  CREATE TRIGGER entries_ai AFTER INSERT ON entries BEGIN
    INSERT INTO entries_fts(rowid, u, a) VALUES (new.id, new.u, new.a);
  END;
`)
db.prepare('INSERT INTO entries (u,a) VALUES (?,?)').run('记忆库坏了要重建索引', '嗯')
db.prepare('INSERT INTO entries (u,a) VALUES (?,?)').run('今天重启了好几次插件', '重启不是坏事')

check('一致时体检通过', checkFts(db).ok === true)
check('搜索能命中', (keywordIds(db, '重建索引') ?? []).length === 1)

// 人为制造不同步：绕过触发器直接删索引行
db.exec('DELETE FROM entries_fts')
const verdict = checkFts(db)
check('不同步能被发现并修好', verdict.ok === true && verdict.repaired === true)
check('修好后搜索恢复', (keywordIds(db, '重启了好几次') ?? []).length >= 1)

// 短语搜不到时按两字一组拆开做交集
check('短语不连续也能搜到', (keywordIds(db, '重启插件') ?? []).length >= 1)

check('损坏判定认 malformed', isCorrupt(new Error('database disk image is malformed')) === true)
check('普通错误不误判', isCorrupt(new Error('database is locked')) === false)

db.prepare('INSERT INTO entries (u,a) VALUES (?,?)').run('又一条', '好')
check('重建是幂等的', rebuildFts(db) === true && rebuildFts(db) === true)


// Force the sampled row outside the first five hits of a common prefix.
const crowded = new DatabaseSync(':memory:')
try {
  crowded.exec(`
    CREATE TABLE entries (id INTEGER PRIMARY KEY, u TEXT, a TEXT);
    CREATE VIRTUAL TABLE entries_fts USING fts5(u, a, content='entries', content_rowid='id', tokenize='trigram');
    CREATE TRIGGER entries_ai AFTER INSERT ON entries BEGIN
      INSERT INTO entries_fts(rowid, u, a) VALUES (new.id, new.u, new.a);
    END;
  `)
  const put = crowded.prepare('INSERT INTO entries (id,u,a) VALUES (?,?,?)')
  for (let id = 1; id <= 100; id++) put.run(id, '青山灯塔巡检合成样例' + id, '')
  const selected = {
    exec: (sql) => crowded.exec(sql),
    prepare: (sql) => crowded.prepare(sql.replace('ORDER BY RANDOM()', 'ORDER BY id DESC')),
  }
  crowded.exec("INSERT INTO entries_fts(entries_fts,rank) VALUES('integrity-check',1)")
  const healthy = checkFts(selected)
  check('常见前缀不因前五条截断而误修复', healthy.ok === true && healthy.repaired === false)

  crowded.prepare("INSERT INTO entries_fts(entries_fts,rowid,u,a) VALUES('delete',?,?,?)")
    .run(100, '青山灯塔巡检合成样例100', '')
  const missing = checkFts(selected)
  check('缺失抽样目标仍能检出并重建', missing.ok === true && missing.repaired === true)
  crowded.exec("INSERT INTO entries_fts(entries_fts,rank) VALUES('integrity-check',1)")
  const restored = checkFts(selected)
  check('重建后重复前缀索引通过且不再重建', restored.ok === true && restored.repaired === false)
} finally {
  crowded.close()
}

console.log(`\n通过 ${pass}，失败 ${fail}`)
if (fail > 0) process.exit(1)
