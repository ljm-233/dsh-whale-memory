import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname,join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GENERATED_INPUT_PREFIXES } from '../lib/domain/generated-input.mjs'

const tool = fileURLToPath(new URL('../scripts/preview-injection-residue.mjs',import.meta.url))
const invoke=(p,space='default')=>spawnSync(process.execPath,[tool,'--snapshot',p,'--space',space],{encoding:'utf8'})

test('preview counts candidates, preserves replies and scopes without exposing bodies', t => {
  const tmp=mkdtempSync(join(tmpdir(),'residue-preview-'))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const dir=join(tmp,'有 空格'); mkdirSync(dir)
  const p=join(dir,'snapshot.db')
  const db=new DatabaseSync(p)
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE entries(u TEXT,a TEXT,space TEXT);')
  const insert=db.prepare('INSERT INTO entries VALUES (?,?,?)')
  for (const prefix of GENERATED_INPUT_PREFIXES) insert.run(prefix+'ONLY_USER_FIXTURE','NORMAL_ASSISTANT_FIXTURE','default')
  insert.run(GENERATED_INPUT_PREFIXES[0]+'ONLY_USER_FIXTURE','  \t','default')
  insert.run(GENERATED_INPUT_PREFIXES[1]+'OTHER_SPACE_FIXTURE','yes','alt')
  insert.run('quoted ［身份］ is not a generated prefix','yes','default')
  db.close()
  const before=readFileSync(p)
  const r=invoke(p)
  assert.equal(r.status,0,r.stderr)
  const result=JSON.parse(r.stdout)
  assert.equal(result.mode,'snapshot-read-only')
  assert.equal(result.matchedRows,7)
  assert.equal(result.distinctUserTexts,6)
  assert.equal(result.scopedEntries,8)
  assert.equal(result.withAssistant,6)
  assert.deepEqual(result.provenance, {
    authority:'unavailable', unknownRows:7, verifiedGeneratedRows:null,
  })
  assert.equal(result.prefixes[0].withoutAssistant,1)
  assert.doesNotMatch(r.stdout,/ONLY_USER_FIXTURE|NORMAL_ASSISTANT_FIXTURE|OTHER_SPACE_FIXTURE|snapshot\.db/)
  const another=JSON.parse(invoke(p,'alt').stdout)
  assert.equal(another.matchedRows,1)
  assert.deepEqual(another.provenance, {
    authority:'unavailable', unknownRows:1, verifiedGeneratedRows:null,
  })
  const empty=JSON.parse(invoke(p,'unused').stdout)
  assert.deepEqual(empty.provenance, {
    authority:'unavailable', unknownRows:0, verifiedGeneratedRows:null,
  })
  assert.deepEqual(readFileSync(p),before)
  assert.deepEqual(readdirSync(dirname(p)),['snapshot.db'])
  writeFileSync(p+'-wal','fixture—not a detached snapshot')
  const unsafe=invoke(p)
  assert.equal(unsafe.status,1)
  assert.match(unsafe.stderr,/附属文件/)
  assert.deepEqual(readFileSync(p),before)
})
