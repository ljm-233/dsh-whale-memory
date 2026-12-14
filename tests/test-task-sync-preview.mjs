import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const root = mkdtempSync(join(tmpdir(),'whale-task-preview-'))
try {
  const script = fileURLToPath(new URL('../scripts/task-sync.mjs',import.meta.url))
  const next = join(root,'下一步 #.md'), path = join(root,'现有库 #.db'), missing = join(root,'missing.db')
  writeFileSync(next,'- [ ] Pending fixture\n- [x] Already done\n')
  const db = new DatabaseSync(path)
  try { db.exec('CREATE TABLE sentinel(value TEXT)') } finally { db.close() }
  const original = readFileSync(path)
  const run = (...args) => spawnSync(process.execPath,[script,'--dry-run',...args],{
    cwd:root, env:{...process.env,WHALE_DB:''}, encoding:'utf8', timeout:10000,
  })
  for (const args of [[],['--db',path],['--db',missing]]) {
    const p = run('--next',next,...args)
    assert.equal(p.status,0,p.stderr)
    assert.match(p.stdout,/Pending fixture/)
    assert.doesNotMatch(p.stdout,/Already done/)
    assert.deepEqual(readFileSync(path),original)
    assert.equal(existsSync(missing),false)
    assert.deepEqual(readdirSync(root).sort(),['下一步 #.md','现有库 #.db'].sort())
  }
  assert.equal(run('--next',join(root,'missing-next.md')).status,2)
  console.log('OK NEXT preview: existing DB byte-identical, no new DB or sidecars')
} finally { rmSync(root,{recursive:true,force:true}) }
