import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createSalvage } from '../lib/salvage.mjs'

test('same-second archive collisions never overwrite an earlier document', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-archive-synthetic-'))
  const RealDate = Date
  let archived = 0
  try {
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : ['2026-01-02T03:04:05Z'])) }
      static now() { return +new RealDate('2026-01-02T03:04:05Z') }
    }
    const { archiveCompaction } = createSalvage({
      archiveDir: () => dir, archiveNotify: () => ({enabled:false}),
      bumpStat: key => { assert.equal(key, 'archived'); archived++ },
    })
    const make = (id, marker) => archiveCompaction({id}, {},
      [{u:marker,a:'synthetic reply'}])
    const a = await make('session-abcdefgh-one','SYNTHETIC_FIRST')
    assert.equal(a.saved, true)
    const first = readFileSync(a.path)
    const b = await make('session-abcdefgh-two','SYNTHETIC_SECOND')
    assert.equal(b.saved, true)
    assert.notEqual(a.path, b.path)
    assert.deepEqual(readFileSync(a.path), first)
    assert.match(readFileSync(b.path,'utf8'), /SYNTHETIC_SECOND/)
    const c = await make('session-abcdefgh-one','SYNTHETIC_THIRD')
    assert.equal(c.saved, true)
    assert.equal(new Set([a.path,b.path,c.path]).size, 3)
    assert.deepEqual(readFileSync(a.path), first)
    assert.match(readFileSync(b.path,'utf8'), /SYNTHETIC_SECOND/)
    assert.match(readFileSync(c.path,'utf8'), /SYNTHETIC_THIRD/)
    assert.equal(archived, 3)
    const stem = basename(a.path,'.md')
    assert.match(stem,/^\d{8}-\d{6}-abcdefgh$/)
    for (let i=3; i<100; i++) writeFileSync(join(dir,`${stem}-${i}.md`),'occupied',{flag:'wx'})
    const before = readdirSync(dir).sort().map(name=>[name,readFileSync(join(dir,name),'utf8')])
    assert.deepEqual(await make('session-abcdefgh-one','SYNTHETIC_OVERFLOW'),{saved:false,sent:false})
    assert.deepEqual(readdirSync(dir).sort().map(name=>[name,readFileSync(join(dir,name),'utf8')]),before)
    assert.equal(archived,3)
    assert.equal([a,b,c].some(x=>x.sent),false)
  } finally {
    globalThis.Date = RealDate
    rmSync(dir,{recursive:true,force:true})
  }
})
