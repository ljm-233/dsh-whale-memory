import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
  console.log('OK backup retention: labelled snapshot, verified replacement, failure preservation and isolated restore')
} finally {
  db.close()
  rmSync(root, { recursive: true, force: true })
}
