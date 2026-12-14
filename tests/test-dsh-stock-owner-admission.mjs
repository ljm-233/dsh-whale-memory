/** Negative ownership contract against the official launcher; never opens a real store. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { admitLeasedPinnedMemory, admitPinnedMemory } from '../lib/core/schema.mjs'

const testFile=fileURLToPath(import.meta.url)
const pin={
  instanceId:'22c88d4c-a11e-43c2-9168-86feaddc9f41',
  storeId:'5c1434ad-c3f0-452f-af7c-0ca293ca28c5',
}
async function verifyStockContext(root, bin) {
  const installed=createRequire(pathToFileURL(bin))
  const { version }=installed('../package.json')
  assert.match(version,/^0\.3\.0-rc\.[12]$/, 'This probe targets the audited RC.1 / RC.2 launchers')
  if (process.env.WHALE_EXPECTED_DSH_VERSION) {
    assert.equal(version, process.env.WHALE_EXPECTED_DSH_VERSION, 'wrong DSH binary for this lane')
  }
  const { runProfile }=await import(pathToFileURL(join(dirname(bin),'profile-boot.js')))
  const { createLaunchEnvironmentSnapshot }=await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-launch-environment')))
  const profile='synthetic-attestation'
  const { ctx, shutdown }=await runProfile({
    environment:createLaunchEnvironmentSnapshot([{source:'process',values:{DSH_TELEMETRY_DISABLED:'1'}}]),
    profile,patchFiles:[],args:[],
  })
  try {
    const profileDir=join(process.env.DSH_HOME,'profiles',profile)
    assert.equal(ctx.profileContext.name,profile)
    assert.equal(ctx.profileContext.dir,profileDir)
    const memoryDir=join(root,'memory-must-not-appear')
    assert.deepEqual(admitPinnedMemory({ pin:{instanceId:pin.instanceId}, memoryDir, adapter:ctx.profileContext }),{
      status:'denied',reason:'owner-not-pinned',
    })
    // The host context is real, but it cannot perform the pinned-store contract.
    assert.deepEqual(admitPinnedMemory({ pin, memoryDir, adapter:ctx.profileContext }),{
      status:'denied',reason:'verification-unavailable',
    })
    const file=join(root,'store','memory.db')
    let opened=0
    // A name, real path and link count aren't a physical connection proof.
    const pathFactsOnly={
      probe:()=>({state:'existing',canonical:realpathSync.native(file)===file,links:lstatSync(file).nlink}),
      openGuardedExisting(){opened++;assert.fail('must not open without trusted identity')},
    }
    assert.deepEqual(admitPinnedMemory({ pin, memoryDir, adapter:pathFactsOnly }),{
      status:'denied',reason:'unverified-target',
    })
    const lockDir=join(root,'registry')
    assert.deepEqual(admitLeasedPinnedMemory({ pin, memoryDir, lockDir, adapter:pathFactsOnly }),{
      status:'denied',reason:'unverified-target',
    })
    assert.deepEqual(readdirSync(lockDir),[])
    assert.equal(opened,0)
    assert.equal(existsSync(memoryDir),false)
    console.log('STOCK_DSH_OWNER_DENIED version='+version+' causes=owner-not-pinned,verification-unavailable,unverified-target sqlite_opens='+opened)
  } finally { await shutdown.shutdown(0) }
}

if (process.argv[2]==='--isolated-child') {
  await verifyStockContext(process.argv[3],process.argv[4])
} else {
  assert.ok(process.env.WHALE_DSH_BIN,'Set WHALE_DSH_BIN to official 0.3.0-rc.1 or 0.3.0-rc.2')
  const bin=resolve(process.env.WHALE_DSH_BIN)
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'whale-official-owner-')))
  try {
    const home=join(root,'home'),dshHome=join(root,'dsh'),store=join(root,'store')
    const profileDir=join(dshHome,'profiles','synthetic-attestation')
    mkdirSync(profileDir,{recursive:true})
    mkdirSync(home)
    mkdirSync(store)
    mkdirSync(join(root,'registry'))
    writeFileSync(join(profileDir,'package.json'),JSON.stringify({
      name:'synthetic-attestation',private:true,dsh:{profile:{bundles:[]}},
    }))
    writeFileSync(join(profileDir,'cordis.patch.yml'),'[]\n')
    const file=join(store,'memory.db')
    const fixture=new DatabaseSync(file)
    try {
      fixture.exec('CREATE TABLE whale_store_owner(slot INTEGER, version INTEGER, instanceId TEXT, storeId TEXT); CREATE TABLE fixture(body TEXT);')
      fixture.prepare('INSERT INTO whale_store_owner VALUES (1, 1, ?, ?)').run(pin.instanceId,pin.storeId)
      fixture.prepare('INSERT INTO fixture VALUES (?)').run('synthetic: do not read or write')
    } finally { fixture.close() }
    const bytes=readFileSync(file)
    const files=readdirSync(store)
    const { stdout }=await promisify(execFile)(process.execPath,[testFile,'--isolated-child',root,bin],{
      cwd:root,timeout:35000,encoding:'utf8',env:{
        HOME:home,USERPROFILE:home,DSH_HOME:dshHome,PATH:process.env.PATH,
        DSH_TELEMETRY_DISABLED:'1',DSH_TELEMETRY_MODE:'DISABLED',NO_PROXY:'127.0.0.1,localhost',
        ...(process.env.WHALE_EXPECTED_DSH_VERSION
          ? { WHALE_EXPECTED_DSH_VERSION:process.env.WHALE_EXPECTED_DSH_VERSION } : {}),
        ...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{}),
      },
    })
    assert.match(stdout,/STOCK_DSH_OWNER_DENIED.*sqlite_opens=0/)
    assert.deepEqual(readFileSync(file),bytes)
    assert.deepEqual(readdirSync(store),files)
    assert.deepEqual(files,['memory.db'])
    console.log(stdout.trim())
    console.log('SYNTHETIC_STORE_UNCHANGED: no fallback directory or SQLite sidecars')
  } finally { rmSync(root,{recursive:true,force:true}) }
}
