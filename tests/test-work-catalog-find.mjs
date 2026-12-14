import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { previewWorkFile } from '../lib/domain/work-catalog-find.mjs'

const script=fileURLToPath(new URL('../scripts/preview-work-file.mjs',import.meta.url))
const fixture=t=>{
  const root=mkdtempSync(join(tmpdir(),'whale-find-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  return root
}
function put(root, dir, name, body='BODY_MUST_NOT_BE_READ') {
  mkdirSync(join(root,dir),{recursive:true})
  const f=join(root,dir,name)
  writeFileSync(f,body)
  return f
}

test('two explicit roots, exact filename, ambiguous and possible move, no automatic edits', t=>{
  const parent=fixture(t), a=join(parent,'fish-a'), b=join(parent,'fish-b')
  put(a,'docs/指南','交接.md')
  put(a,'excluded','交接.md')
  put(a,'docs/.hidden','交接.md')
  put(a,'docs/private','交接.md')
  put(a,'docs/私密材料','交接.md')
  put(b,'team/handover','交接.md')
  put(b,'office/runbook','交接.md')
  put(b,'office/runbook','work-交接.md')
  const req={root:a,scopes:['docs'],name:'交接.md',previous:'docs/old/交接.md'}
  assert.deepEqual(previewWorkFile(req).candidates,['docs/指南/交接.md'])
  assert.equal(previewWorkFile(req).status,'possible-move')
  assert.equal(previewWorkFile({...req,previous:'docs/指南/交接.md'}).status,'same-path')
  const duplicate=previewWorkFile({...req,root:b,scopes:['team','office']})
  assert.equal(duplicate.status,'multiple')
  assert.deepEqual(duplicate.candidates,['office/runbook/交接.md','team/handover/交接.md'])
  assert.equal(previewWorkFile({...req,previous:undefined,name:'NOT_FOUND.md'}).status,'not-found')
  assert.equal(previewWorkFile({...req,scopes:['docs','missing']}).status,'incomplete')
})

test('preview does not promote partial results into unique or not-found', t=>{
  const root=fixture(t)
  put(root,'docs','START.md')
  put(root,'docs/nested','START.md')
  const req={root,scopes:['docs'],name:'START.md'}
  assert.equal(previewWorkFile({...req,limits:{entries:1}}).status,'incomplete')
  assert.equal(previewWorkFile({...req,limits:{depth:0}}).status,'incomplete')
  const capped=previewWorkFile({...req,limits:{matches:1}})
  assert.equal(capped.status,'incomplete')
  assert.equal(capped.candidates.length,1)
  assert.ok(capped.reasons.includes('output-budget'))
})

test('preview resists accidental overscope and ignores link aliases', t=>{
  const root=fixture(t)
  const external=put(root,'outside','START.md')
  mkdirSync(join(root,'docs'))
  try {
    symlinkSync(join(root,'outside'),join(root,'docs','pointer'),'dir')
    symlinkSync(external,join(root,'docs','START.md'),'file')
  } catch (error) {
    if (process.platform!=='win32' || error.code!=='EPERM') throw error
  }
  mkdirSync(join(root,'docs','hard'))
  linkSync(external,join(root,'docs','hard','START.md'))
  const req={root,scopes:['docs'],name:'START.md'}
  assert.equal(previewWorkFile(req).status,'not-found')
  for (const scopes of [[],['.'],['../outside'],['docs','docs/hard'],['docs','docs'],['docs/.git'],['私密日记']]) {
    assert.throws(()=>previewWorkFile({...req,scopes}))
  }
  for (const name of ['private.md','日记.md','../START.md','START.log','START.md:ADS']) {
    assert.throws(()=>previewWorkFile({...req,name}))
  }
})

test('installed-style CLI returns only metadata and rejects implicit scans', t=>{
  const root=fixture(t)
  const unreadable=put(root,'work','START.md')
  if(process.platform!=='win32') {
    chmodSync(unreadable,0)
    t.after(()=>{ try { chmodSync(unreadable,0o600) } catch {} })
  }
  const invoke=(args)=>spawnSync(process.execPath,[script,'--root',root,'--name','START.md',...args],{encoding:'utf8'})
  const good=invoke(['--in','work'])
  assert.equal(good.status,0,good.stderr)
  assert.deepEqual(JSON.parse(good.stdout).candidates,['work/START.md'])
  assert.doesNotMatch(good.stdout,/BODY_MUST_NOT_BE_READ/)
  assert.ok(!good.stdout.includes(root))
  assert.equal(invoke([]).status,2)
})
