import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openMemory } from '../lib/core/schema.mjs'
import { createNightly } from '../lib/nightly.mjs'
import { createBackup } from '../lib/core/backup.mjs'

const root = mkdtempSync(join(tmpdir(), 'whale-backup-'))
const db = new DatabaseSync(join(root, 'source.db'))
try {
  db.exec("CREATE TABLE entries (text TEXT); INSERT INTO entries VALUES ('first')")
  const settings = {
    memoryDir: root, config: { backup: { keep: 1 } },
    cfgVal: (value, fallback) => value ?? fallback, bumpStat() {}, dayKeyOf: () => '2099-02-03',
  }
  const backup = createBackup({ ...settings, db })
  const labelled = backup.backupNow({ label: 'before-edit' })
  assert.equal(labelled.ok, true)
  db.exec("INSERT INTO entries VALUES ('second')")
  const daily = backup.backupNow({ force: true })
  assert.equal(daily.ok, true)
  assert.equal(daily.entries, 2)
  assert.equal(existsSync(labelled.path), false)
  assert.equal(existsSync(daily.path), true)
  assert.equal(backup.backupNow().reason, 'already-today')

  const failed = createBackup({ ...settings, db: { exec() { throw Error('synthetic write failure') } } })
  assert.equal(failed.backupNow({ force: true }).reason, 'vacuum-failed')
  const invalid = new DatabaseSync(join(root, 'invalid.db'))
  try {
    invalid.exec('CREATE TABLE unrelated (id INTEGER)')
    assert.equal(createBackup({ ...settings, db: invalid }).backupNow({ force: true }).reason, 'verify-failed')
  } finally { invalid.close() }
  assert.equal(existsSync(daily.path), true)
  assert.equal(backup.listBackups().length, 1)
  assert.equal(readdirSync(backup.backupDir()).some(name => name.startsWith('.whale-stage-')), false)

  const restorePath = join(root, 'isolated-restore.db')
  copyFileSync(daily.path, restorePath)
  const restored = new DatabaseSync(restorePath, { readOnly: true })
  try {
    assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(restored.prepare('SELECT text FROM entries ORDER BY rowid').all().map(row => row.text), ['first','second'])
  } finally { restored.close() }
  const brokenConfig = {backup:{dir:join(root,'corrupt #% 今日备份'),keep:1}}
  const broken = createBackup({ ...settings, db, config:brokenConfig })
  const brokenDir = broken.backupDir()
  mkdirSync(brokenDir,{recursive:true})
  const brokenPath = join(brokenDir,'memory-2099-02-03.db')
  for (const content of ['synthetic truncated database','']) {
    writeFileSync(brokenPath, content)
    assert.equal(broken.backupNow().reason,'existing-backup-invalid')
    assert.equal(readFileSync(brokenPath,'utf8'),content)
    assert.deepEqual(readdirSync(brokenDir),['memory-2099-02-03.db'])
  }
  const fullDb = openMemory({ memoryDir:root, dbPath:join(root,'nightly-source.db'), config:{}, space:()=> 'default' })
  try {
    const forNight = createBackup({ ...settings, db:fullDb, config:brokenConfig })
    const nightly = createNightly({ ...settings, db:fullDb, backupNow:forNight.backupNow })
    const night = nightly.run()
    assert.equal(night.ok,false)
    assert.equal(night.backup,'existing-backup-invalid')
    assert.equal(night.reason,'backup-failed')
    assert.equal(nightly.hasCompleted('2099-02-03','default'),false)
    const fixed = forNight.backupNow({force:true})
    assert.equal(fixed.ok,true)
    assert.notEqual(fixed.path,brokenPath)
    assert.equal(readFileSync(brokenPath).length,0,'do not prune unverified daily backup during repair')
    assert.deepEqual(forNight.backupNow(),{ok:false,reason:'already-today',path:fixed.path})
    const retry = nightly.run()
    assert.equal(retry.ok,true)
    assert.equal(nightly.hasCompleted('2099-02-03','default'),true)
  } finally {fullDb.close()}

  const crossDayConfig = {backup:{dir:join(root,'cross-day backups'),keep:2}}
  const crossDay = createBackup({ ...settings, db, config:crossDayConfig })
  const crossDayDir = crossDay.backupDir()
  mkdirSync(crossDayDir,{recursive:true})
  const put = (name, contents, date) => {
    const file = join(crossDayDir,name)
    writeFileSync(file,contents)
    const time = new Date(date + 'T12:00:00Z')
    utimesSync(file,time,time)
    return file
  }
  const goodBytes = readFileSync(daily.path)
  const surplus = put('memory-2099-01-31.db',goodBytes,'2099-01-31')
  const lastGood = put('memory-2099-02-01.db',goodBytes,'2099-02-01')
  const corrupt = put('memory-2099-02-02.db','synthetic corrupt historical snapshot','2099-02-02')
  const other = put('memory-unmanaged-copy.db',goodBytes,'2099-02-02')
  const result = crossDay.backupNow()
  assert.equal(result.ok,true)
  assert.deepEqual(readFileSync(lastGood),goodBytes,'a corrupt older file must not consume a healthy retention slot')
  const recovered = new DatabaseSync(lastGood,{readOnly:true})
  try { assert.equal(recovered.prepare('SELECT COUNT(*) c FROM entries').get().c,2) }
  finally { recovered.close() }
  assert.equal(existsSync(surplus),false,'ordinary verified surplus is still pruned')
  assert.equal(readFileSync(corrupt,'utf8'),'synthetic corrupt historical snapshot')
  assert.deepEqual(readFileSync(other),goodBytes,'leave an unrecognized file alone')
  assert.equal(existsSync(result.path),true)

  const unknownConfig = {backup:{dir:join(root,'unknown historical backup'),keep:1}}
  const withUnknown = createBackup({ ...settings, db, config:unknownConfig })
  const unknownDir = withUnknown.backupDir()
  mkdirSync(unknownDir,{recursive:true})
  const previousGood = join(unknownDir,'memory-2099-02-01.db')
  copyFileSync(daily.path,previousGood)
  const unknownPath = join(unknownDir,'memory-2099-02-02.db')
  const unknownDb = new DatabaseSync(unknownPath)
  try { unknownDb.exec("CREATE TABLE different_schema (id INTEGER); INSERT INTO different_schema VALUES (1)") }
  finally { unknownDb.close() }
  const unknownBytes = readFileSync(unknownPath)
  assert.equal(withUnknown.backupNow().ok,true,'an unknown older file does not prevent publishing')
  assert.deepEqual(readFileSync(previousGood),goodBytes,'on uncertainty, skip pruning even if keep was exceeded')
  assert.deepEqual(readFileSync(unknownPath),unknownBytes,'preserve unknown copy unchanged')

  const shared = join(root,'shared #% backups')
  mkdirSync(shared)
  const unowned = join(shared,'memory-2099-02-03.db')
  copyFileSync(daily.path,unowned)
  const sharedConfig = {backup:{dir:shared,keep:1}}
  const otherDir = join(root,'other instance')
  mkdirSync(otherDir)
  const otherDb = new DatabaseSync(join(otherDir,'memory.db'))
  try {
    otherDb.exec("CREATE TABLE entries (text TEXT); INSERT INTO entries VALUES ('other memory')")
    const a = createBackup({ ...settings, db, config:sharedConfig, backupOwner:'instance-a' })
    const b = createBackup({ ...settings, db:otherDb, memoryDir:otherDir, config:sharedConfig, backupOwner:'instance-b' })
    const sameLocationDifferentOwner = createBackup({ ...settings, db, config:sharedConfig, backupOwner:'instance-c' })
    assert.notEqual(a.backupDir(), b.backupDir())
    assert.notEqual(a.backupDir(), sameLocationDifferentOwner.backupDir())
    const aSnap = a.backupNow()
    const bSnap = b.backupNow()
    assert.equal(aSnap.ok,true)
    assert.equal(bSnap.ok,true)
    assert.deepEqual(a.listBackups().map(x=>x.file),['memory-2099-02-03.db'])
    assert.equal(b.backupNow({force:true}).ok,true)
    assert.equal(existsSync(aSnap.path),true)
    assert.equal(existsSync(unowned),true)
    assert.equal(b.listBackups().length,1)
    assert.equal(a.backupNow().reason,'already-today')
  } finally {otherDb.close()}
  console.log('OK backup retention: labelled snapshot, verified replacement, failure preservation and isolated restore')
} finally {
  db.close()
  rmSync(root, { recursive: true, force: true })
}
