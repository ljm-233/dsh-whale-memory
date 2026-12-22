import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, linkSync, symlinkSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { previewStoreOwnership } from '../lib/domain/store-ownership-preflight.mjs'

const cli=fileURLToPath(new URL('../scripts/preview-store-ownership.mjs',import.meta.url))
function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'wm-preflight-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const make=label=>{const dir=join(root,label);mkdirSync(dir);return dir}
  const a=make('profile-a'),b=make('profile-b')
  return {root,a,b,make}
}

test('different default/custom files are observed, not assigned; input bytes stay unchanged', t=>{
  const {a,b,make}=setup(t)
  const aDefault=join(a,'whale-memory'), bCustom=make('custom-store')
  mkdirSync(aDefault)
  const aFile=join(aDefault,'memory.db'), bFile=join(bCustom,'memory.db')
  writeFileSync(aFile,'SYNTHETIC_METADATA_ONLY_A');writeFileSync(bFile,'SYNTHETIC_METADATA_ONLY_B')
  const result=previewStoreOwnership([{profileDir:a},{profileDir:b,memoryPath:bCustom}])
  assert.deepEqual(result,[
    {slot:1,store:'default',status:'observed',sharedWith:[],ownership:'not-verified'},
    {slot:2,store:'custom',status:'observed',sharedWith:[],ownership:'not-verified'},
  ])
  assert.equal(readFileSync(aFile,'utf8'),'SYNTHETIC_METADATA_ONLY_A')
  assert.ok(!existsSync(aFile+'-wal')&&!existsSync(bFile+'-shm'))
})

test('shared current and intended targets are reported without creation', t=>{
  const {a,b,make}=setup(t)
  const path=make('shared')
  const plan=[{profileDir:a,memoryPath:path},{profileDir:b,memoryPath:path}]
  const before=previewStoreOwnership(plan)
  assert.deepEqual(before.map(x=>x.status),['same-intended-target','same-intended-target'])
  assert.deepEqual(before.map(x=>x.sharedWith),[[2],[1]])
  const db=join(path,'memory.db')
  assert.equal(existsSync(db),false)
  writeFileSync(db,'untouched')
  assert.deepEqual(previewStoreOwnership(plan).map(x=>x.status),['shared-target','shared-target'])
})

test('physical aliases are caught and existing link count is not equated with ownership', {skip:process.platform==='win32'}, t=>{
  const {a,b,make}=setup(t)
  const one=make('owned'),two=make('alternate')
  const owned=join(one,'memory.db'),alias=join(two,'memory.db')
  writeFileSync(owned,'untouched')
  const first={profileDir:a,memoryPath:one}
  const second={profileDir:b,memoryPath:two}
  symlinkSync(owned,alias)
  assert.equal(previewStoreOwnership([first,second])[1].status,'shared-target')
  rmSync(alias)
  linkSync(owned,alias)
  assert.equal(previewStoreOwnership([first])[0].status,'multiple-links')
  assert.equal(previewStoreOwnership([first,second])[1].status,'shared-target')
})

test('CLI masks private paths; explicit missing paths and invalid plans do not get accepted',t=>{
  const {root,a,b}=setup(t)
  const plan=join(root,'plan.json')
  writeFileSync(plan,JSON.stringify([{profileDir:a},{profileDir:b,memoryPath:join(root,'unknown-private') }]))
  const r=spawnSync(process.execPath,[cli,'--plan',plan],{encoding:'utf8'})
  assert.equal(r.status,0,r.stderr)
  assert.doesNotMatch(r.stdout,/profile-a|profile-b|unknown-private/)
  assert.deepEqual(JSON.parse(r.stdout).map(x=>x.status),['not-created','directory-not-verified'])
  assert.ok(!existsSync(join(a,'whale-memory')))
  assert.throws(()=>previewStoreOwnership([{profileDir:'relative'}]))
})

test('check mode rejects conflicting or unverifiable plans and accepts separate intended targets', t=>{
  const {root,a,b,make}=setup(t)
  const plan=join(root,'plan.json'), shared=make('shared')
  const invoke = (records, extra = [])=>{
    writeFileSync(plan,JSON.stringify(records))
    return spawnSync(process.execPath,[cli,'--plan',plan,...extra],{encoding:'utf8'})
  }
  assert.equal(invoke([{profileDir:a},{profileDir:b}],['--check']).status,0)
  const aliased = [{profileDir:a,memoryPath:shared},{profileDir:b,memoryPath:shared}]
  assert.equal(invoke(aliased).status,0)
  const conflict=invoke(aliased,['--check'])
  assert.equal(conflict.status,1)
  assert.deepEqual(JSON.parse(conflict.stdout).map(x=>x.status),['same-intended-target','same-intended-target'])
  assert.doesNotMatch(conflict.stdout,/shared["/\\]|profile-a|profile-b/)
  assert.equal(invoke([{profileDir:a,memoryPath:join(root,'unverified')}],['--check']).status,1)
  assert.equal(invoke([{profileDir:'relative'}],['--check']).status,2)
  assert.equal(existsSync(join(shared,'memory.db')),false)
})

test('relative memoryPath is resolved from the plugin default directory and aliases of one profile are not two fish', t=>{
  const {root,a,b,make}=setup(t)
  const shared=make('shared')
  const plan=[{profileDir:a,memoryPath:'../../shared'},{profileDir:b,memoryPath:shared}]
  writeFileSync(join(shared,'memory.db'),'fixture')
  assert.deepEqual(previewStoreOwnership(plan).map(x=>x.status),['shared-target','shared-target'])
  const alias=join(root,'profile-alias')
  symlinkSync(a,alias,process.platform==='win32'?'junction':'dir')
  assert.deepEqual(previewStoreOwnership([{profileDir:a,memoryPath:shared},{profileDir:alias,memoryPath:shared}]).map(x=>x.status),['observed','observed'])
})

test('a dangling database alias cannot be reported as a new store', {skip:process.platform==='win32'}, t=>{
  const {root,a,make}=setup(t)
  const target=make('alias-store')
  symlinkSync(join(root,'missing.sqlite'),join(target,'memory.db'))
  assert.equal(previewStoreOwnership([{profileDir:a,memoryPath:target}])[0].status,'unavailable')
  assert.equal(existsSync(join(root,'missing.sqlite')),false)
})

test('distinct profiles with directory aliases report current and intended collisions without writes or disclosure', t=>{
  const {root,a,b,make}=setup(t)
  const original=make('private-original-store')
  const alias=join(root,'private-directory-alias')
  symlinkSync(original,alias,process.platform==='win32'?'junction':'dir')
  const db=join(original,'memory.db')
  const aliasDb=join(alias,'memory.db')
  const plan=join(root,'plan.json')
  const records=[{profileDir:a,memoryPath:original},{profileDir:b,memoryPath:alias}]
  const planBytes=JSON.stringify(records)
  const sentinel='SYNTHETIC_CONTENT_MUST_NOT_APPEAR'
  writeFileSync(plan,planBytes)
  const report=(status)=>[
    {slot:1,store:'custom',status,sharedWith:[2],ownership:'not-verified'},
    {slot:2,store:'custom',status,sharedWith:[1],ownership:'not-verified'},
  ]
  const verify=(status,names)=>{
    assert.deepEqual(previewStoreOwnership(records),report(status))
    for (const [flags,exit] of [[[],0],[['--check'],1]]) {
      const result=spawnSync(process.execPath,[cli,'--plan',plan,...flags],{encoding:'utf8'})
      assert.equal(result.status,exit,result.stderr)
      assert.deepEqual(JSON.parse(result.stdout),report(status))
      assert.doesNotMatch(result.stdout+result.stderr,/profile-a|profile-b|private-original-store|private-directory-alias|SYNTHETIC_CONTENT_MUST_NOT_APPEAR/)
    }
    assert.deepEqual(readdirSync(original).sort(),names)
    assert.deepEqual(readdirSync(alias).sort(),names)
    assert.deepEqual(readdirSync(a),[])
    assert.deepEqual(readdirSync(b),[])
    assert.equal(readFileSync(plan,'utf8'),planBytes)
  }
  verify('same-intended-target',[])
  assert.equal(existsSync(db),false)
  assert.equal(existsSync(aliasDb),false)
  writeFileSync(db,sentinel)
  verify('shared-target',['memory.db'])
  assert.equal(readFileSync(db,'utf8'),sentinel)
  assert.equal(readFileSync(aliasDb,'utf8'),sentinel)
})
