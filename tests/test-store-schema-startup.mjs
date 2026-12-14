import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { openMemory } from '../lib/core/schema.mjs'

test('failed startup releases the SQLite handle and preserves the startup error', t => {
  const memoryDir = mkdtempSync(join(tmpdir(), 'whale-startup-'))
  const dbPath = join(memoryDir, 'memory.db')
  const seed = new DatabaseSync(dbPath)
  try {
    seed.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY)')
  } finally {
    seed.close()
  }
  const close = DatabaseSync.prototype.close
  const touched = new Set()
  const exec = DatabaseSync.prototype.exec
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('CREATE INDEX IF NOT EXISTS idx_entries_hot')) touched.add(this)
    return exec.call(this, sql)
  })
  const closeSpy = t.mock.method(DatabaseSync.prototype, 'close')
  try {
    assert.throws(() => openMemory({ memoryDir, dbPath, config: {}, space: () => 'default' }), /no such column: hot/)
    assert.equal(touched.size, 1)
    assert.equal(closeSpy.mock.callCount(), 1)
    const [opened] = touched
    assert.equal(closeSpy.mock.calls[0].this, opened)
    assert.throws(() => opened.exec('SELECT 1'), /database is not open/i)
  } finally {
    for (const db of touched) { try { close.call(db) } catch { /* already closed */ } }
    rmSync(memoryDir, { recursive: true, force: true })
  }
})

test('successful startup transfers an initialized connection to the caller', () => {
  const memoryDir = mkdtempSync(join(tmpdir(), 'whale-open-'))
  let db
  try {
    db = openMemory({ memoryDir, dbPath: join(memoryDir, 'memory.db'), config: {}, space: () => 'default' })
    assert.equal(db.prepare("SELECT type FROM sqlite_schema WHERE name = 'entries'").get().type, 'table')
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  } finally {
    db?.close()
    rmSync(memoryDir, { recursive: true, force: true })
  }
})
