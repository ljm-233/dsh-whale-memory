import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { admitLeasedPinnedMemory, admitPinnedMemory, openMemory } from '../lib/core/schema.mjs'
import { admitExistingStore } from '../lib/core/store-startup-admission.mjs'

const pin = Object.freeze({ instanceId: randomUUID(), storeId: randomUUID() })
const marker = Object.freeze({ slot: 1, version: 1, ...pin })
const canonicalTarget = Object.freeze({ state: 'existing', canonical: true, links: 1, physicalIdentity: Symbol() })

function harness({ target = canonicalTarget, markers = [marker], checks = [true, true, true], error } = {}) {
  const calls = []
  const handle = Object.freeze({})
  const adapter = {
    probe: () => { calls.push('probe'); return target },
    openGuardedExisting: observed => {
      calls.push('open')
      assert.equal(observed, target)
      return handle
    },
    isGuardHeld: (connection, observed) => {
      assert.equal(connection, handle)
      assert.equal(observed, target)
      calls.push('guard')
      return checks.shift()
    },
    readMarkers: connection => {
      assert.equal(connection, handle)
      calls.push('marker')
      if (error) throw error
      return markers
    },
    close: connection => { assert.equal(connection, handle); calls.push('close') },
  }
  const initialize = connection => { assert.equal(connection, handle); calls.push('initialize') }
  return { calls, handle, adapter, initialize, run: (expected = pin) => admitExistingStore({ pin: expected, adapter, initialize }) }
}

test('without a durable pin, do not even inspect the target', () => {
  const h = harness()
  assert.deepEqual(h.run({ instanceId: pin.instanceId }), { status: 'denied', reason: 'owner-not-pinned' })
  assert.deepEqual(h.calls, [])
})

test('missing libraries need provisioning; do not open or silently create a fallback', () => {
  const h = harness({ target: { state: 'missing' } })
  assert.deepEqual(h.run(), { status: 'denied', reason: 'provisioning-required' })
  assert.deepEqual(h.calls, ['probe'])
})

test('shared links, noncanonical or unverified physical targets never open SQLite', () => {
  for (const changes of [{ links: 2 }, { links: 0 }, { canonical: false }, { physicalIdentity: undefined }, { state: 'ambiguous' }]) {
    const h = harness({ target: { ...canonicalTarget, ...changes } })
    assert.deepEqual(h.run(), { status: 'denied', reason: 'unverified-target' })
    assert.deepEqual(h.calls, ['probe'])
  }
})

test('unmarked, malformed, future-version and duplicate markers never migrate or register', () => {
  for (const [markers, reason] of [
    [[], 'owner-unrecorded'],
    [[marker, marker], 'invalid-owner-marker'],
    [[{ ...marker, version: 2 }], 'invalid-owner-marker'],
    [[{ ...marker, storeId: 'unknown' }], 'invalid-owner-marker'],
    [null, 'invalid-owner-marker'],
  ]) {
    const h = harness({ markers })
    assert.deepEqual(h.run(), { status: 'denied', reason })
    assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'close'])
  }
})

test('both the stable instance and independent store pin must match', () => {
  for (const changes of [{ instanceId: randomUUID() }, { storeId: randomUUID() }]) {
    const h = harness()
    assert.deepEqual(h.run({ ...pin, ...changes }), { status: 'denied', reason: 'owner-mismatch' })
    assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'close'])
  }
})

test('lost physical guard denies before metadata read or before initialization', () => {
  for (const [checks, calls] of [
    [[false], ['probe', 'open', 'guard', 'close']],
    [[true, false], ['probe', 'open', 'guard', 'marker', 'guard', 'close']],
  ]) {
    const h = harness({ checks })
    assert.deepEqual(h.run(), { status: 'denied', reason: 'unverified-connection' })
    assert.deepEqual(h.calls, calls)
  }
})

test('verifier errors are redacted and a failed guard close is reported separately', () => {
  const h = harness({ error: new Error('private fixture detail') })
  assert.deepEqual(h.run(), { status: 'denied', reason: 'verification-unavailable' })
  assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'close'])
  const failing = harness({ markers: [] })
  failing.adapter.close = () => { throw new Error('private fixture detail') }
  assert.deepEqual(failing.run(), { status: 'denied', reason: 'cleanup-failed' })
})

test('a valid pin initializes only the same guarded handle; initialization errors close it', () => {
  const h = harness()
  assert.deepEqual(h.run(), { status: 'admitted', connection: h.handle })
  assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'guard', 'initialize', 'guard'])
  const failing = harness()
  const error = new Error('initialization failed')
  assert.throws(() => admitExistingStore({ pin, adapter: failing.adapter, initialize() { throw error } }), error)
  assert.deepEqual(failing.calls, ['probe', 'open', 'guard', 'marker', 'guard', 'close'])
})

test('existing synthetic SQLite data without an owner remains byte-identical', t => {
  const root = mkdtempSync(join(tmpdir(), 'whale-store-startup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'memory.db')
  const db = new DatabaseSync(file)
  db.exec("CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('synthetic legacy')")
  db.close()
  const sha = () => createHash('sha256').update(readFileSync(file)).digest('hex')
  const before = sha()
  const stat = lstatSync(file)
  const target = { state: 'existing', links: stat.nlink, canonical: true, physicalIdentity: Symbol() }
  const read = []
  const adapter = {
    probe: () => target,
    // The test owns a stopped temp fixture; this is NOT a live host adapter.
    openGuardedExisting: () => new DatabaseSync(file, { readOnly: true }),
    isGuardHeld: () => true,
    readMarkers(conn) {
      read.push('owner marker only')
      assert.equal(conn.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get('whale_store_owner'), undefined)
      return []
    },
    close: conn => conn.close(),
  }
  for (const instanceId of [pin.instanceId, randomUUID()]) {
    assert.deepEqual(admitExistingStore({
      pin: { ...pin, instanceId }, adapter, initialize: () => assert.fail('must not start'),
    }), { status: 'denied', reason: 'owner-unrecorded' })
  }
  assert.deepEqual(read, ['owner marker only', 'owner marker only'])
  assert.equal(sha(), before)
  assert.deepEqual(readdirSync(root), ['memory.db'])
})

test('a guard lost during initialization never transfers the connection', () => {
  const h = harness({ checks: [true, true, false] })
  assert.deepEqual(h.run(), { status: 'denied', reason: 'unverified-connection' })
  assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'guard', 'initialize', 'guard', 'close'])
})

test('a failing post-initialization check is redacted, then closes the connection', () => {
  const h = harness()
  const guard = h.adapter.isGuardHeld
  h.adapter.isGuardHeld = (...args) => {
    if (h.calls.includes('initialize')) throw new Error('private test detail')
    return guard(...args)
  }
  assert.deepEqual(h.run(), { status: 'denied', reason: 'verification-unavailable' })
  assert.equal(h.calls.at(-1), 'close')
})

function sqliteFixture(dir, owner) {
  mkdirSync(dir)
  const file = join(dir, 'memory.db')
  const seed = new DatabaseSync(file)
  try {
    seed.exec('CREATE TABLE whale_store_owner(slot INTEGER, version INTEGER, instanceId TEXT, storeId TEXT)')
    seed.prepare('INSERT INTO whale_store_owner VALUES (?, ?, ?, ?)').run(1, 1, owner.instanceId, owner.storeId)
  } finally { seed.close() }
  const st = statSync(file,{bigint:true})
  const target = {state:'existing',canonical:true,links:1,physicalIdentity:Symbol(),
    writerIdentity:{deviceId:String(st.dev),fileId:String(st.ino)}}
  let opened
  let verified
  let opens = 0
  let closes = 0
  const adapter = {
    // This owns a stopped synthetic fixture, not a physical guard.
    probe: () => target,
    openGuardedExisting(t) { assert.equal(t,target); opens++; return opened = new DatabaseSync(file) },
    isGuardHeld: (db, t) => db === opened && t === target && db.isOpen,
    readMarkers(db) {
      assert.equal(db,opened)
      verified=db
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='entries'").get(), undefined)
      return db.prepare('SELECT slot, version, instanceId, storeId FROM whale_store_owner LIMIT 2').all()
    },
    close(db) { assert.equal(db,opened); closes++; db.close() },
  }
  return {file,adapter,getOpened:()=>opened,getVerified:()=>verified,counts:()=>[opens,closes]}
}

test('guarded startup runs real schema initialization only on the verified SQLite handle', t => {
  const root = mkdtempSync(join(tmpdir(),'whale-store-schema-guarded-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const altPin = {instanceId:randomUUID(),storeId:randomUUID()}
  for (const [dir, expected] of [['first',pin],['second',altPin]]) {
    const profile = join(root,dir)
    const {adapter,getOpened,getVerified,counts} = sqliteFixture(profile,expected)
    const result = admitPinnedMemory({pin:expected,adapter,memoryDir:profile})
    assert.equal(result.status,'admitted')
    try {
      assert.equal(result.connection,getOpened())
      assert.equal(result.connection,getVerified())
      assert.deepEqual(counts(),[1,0])
      assert.equal(result.connection.prepare('SELECT COUNT(*) AS n FROM entries').get().n,0)
      assert.equal(result.connection.prepare('PRAGMA journal_mode').get().journal_mode,'wal')
    } finally { result.connection.close() }
  }
})

test('wrong owner or missing guard does not migrate, create sidecars, create a directory or fall back', t => {
  const root = mkdtempSync(join(tmpdir(),'whale-store-schema-denied-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const profile = join(root,'confirmed')
  const {file,adapter,counts,getOpened} = sqliteFixture(profile,pin)
  const absent = join(root, 'no-fallback')
  const before = readFileSync(file)
  assert.deepEqual(admitPinnedMemory({pin:{...pin,storeId:randomUUID()},adapter,memoryDir:absent}),
    {status:'denied',reason:'owner-mismatch'})
  assert.deepEqual(counts(),[1,1])
  assert.equal(getOpened().isOpen,false)
  assert.deepEqual(readFileSync(file),before)
  assert.deepEqual(readdirSync(profile),['memory.db'])
  assert.equal(existsSync(absent),false)
  assert.deepEqual(admitPinnedMemory({pin,memoryDir:absent}),{status:'denied',reason:'verification-unavailable'})
  assert.equal(existsSync(absent),false)
})

const startupModule = new URL('../lib/core/schema.mjs', import.meta.url).href
const secondWriter = ({ file, lockDir, expected, crash = false }) => JSON.parse(execFileSync(process.execPath, [
  '--input-type=module', '-e', `
  import { DatabaseSync } from 'node:sqlite'
  import { statSync } from 'node:fs'
  import { dirname } from 'node:path'
  import { admitLeasedPinnedMemory } from ${JSON.stringify(startupModule)}
  const [file,lockDir,pinJson,crash] = process.argv.slice(1)
  const st = statSync(file,{bigint:true})
  const target = { state:'existing', canonical:true, links:Number(st.nlink), physicalIdentity:Symbol(),
    writerIdentity:{deviceId:String(st.dev),fileId:String(st.ino)} }
  let opens=0, handle
  const result=admitLeasedPinnedMemory({
    pin:JSON.parse(pinJson), lockDir, memoryDir:dirname(file),
    adapter: {
      probe:()=>target,
      openGuardedExisting(t) { if(t!==target) throw new Error('wrong test target'); opens++; return handle=new DatabaseSync(file) },
      isGuardHeld:(db,t)=>db===handle && t===target && db.isOpen,
      readMarkers:db=>db.prepare('SELECT slot,version,instanceId,storeId FROM whale_store_owner LIMIT 2').all(),
      close:db=>db.close(),
    },
  })
  if (result.status==='admitted' && crash!=='true') result.close()
  process.stdout.write(JSON.stringify({status:result.status,reason:result.reason,opens}))
  `, file, lockDir, JSON.stringify(expected), String(crash),
], { encoding:'utf8', timeout:8000 }))

test('cooperating processes cannot both acquire the same file, but different files remain independent', t => {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'whale-shared-writer-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const lockDir=join(root,'leases')
  mkdirSync(lockDir)
  const first=sqliteFixture(join(root,'fish-a'),pin)
  const otherPin={instanceId:randomUUID(),storeId:randomUUID()}
  const other=sqliteFixture(join(root,'fish-b'),otherPin)
  const a=admitLeasedPinnedMemory({adapter:first.adapter,pin,lockDir,memoryDir:join(root,'fish-a')})
  assert.equal(a.status,'admitted')
  try {
    assert.deepEqual(secondWriter({file:first.file,lockDir,expected:pin}),
      {status:'denied',reason:'writer-already-active',opens:0})
    assert.deepEqual(secondWriter({file:other.file,lockDir,expected:otherPin}),
      {status:'admitted',opens:1})
    assert.ok(a.connection.isOpen)
    assert.equal(readdirSync(lockDir).length,1)
  } finally { a.close() }
  assert.deepEqual(readdirSync(lockDir),[])
  assert.deepEqual(secondWriter({file:first.file,lockDir,expected:pin}),{status:'admitted',opens:1})
  assert.deepEqual(readdirSync(lockDir),[])
})

test('a process that exits without cleanup leaves a claim; nothing automatically steals it', t => {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'whale-abandoned-writer-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const lockDir=join(root,'leases')
  mkdirSync(lockDir)
  const {file}=sqliteFixture(join(root,'fish'),pin)
  assert.deepEqual(secondWriter({file,lockDir,expected:pin,crash:true}),{status:'admitted',opens:1})
  assert.equal(readdirSync(lockDir).length,1)
  assert.deepEqual(secondWriter({file,lockDir,expected:pin}),
    {status:'denied',reason:'writer-already-active',opens:0})
})

test('a failed database close keeps the claim; missing lease directory does not open SQLite', t => {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'whale-uncertain-writer-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const memoryDir=join(root,'fish')
  const {file,adapter,getOpened,counts}=sqliteFixture(memoryDir,pin)
  const lockDir=join(root,'leases')
  const options={adapter,pin,lockDir,memoryDir}
  assert.deepEqual(admitLeasedPinnedMemory(options),{status:'denied',reason:'writer-lease-unavailable'})
  assert.deepEqual(counts(),[0,0])
  mkdirSync(lockDir)
  adapter.close=()=>{throw new Error('synthetic close error')}
  const handle=admitLeasedPinnedMemory(options)
  assert.equal(handle.status,'admitted')
  try {
    assert.throws(()=>handle.close(),/synthetic close error/)
    assert.deepEqual(secondWriter({file,lockDir,expected:pin}),
      {status:'denied',reason:'writer-already-active',opens:0})
  } finally { getOpened().close() }
})

test('a lease alone cannot pass the real guard; rejection releases only after closing', t => {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'whale-lease-not-attestation-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const memoryDir=join(root,'fish'), lockDir=join(root,'leases')
  const {file,adapter,counts}=sqliteFixture(memoryDir,pin)
  mkdirSync(lockDir)
  const before=readFileSync(file)
  adapter.isGuardHeld=()=>false
  adapter.readMarkers=()=>assert.fail('must not read owner before the host guard is proven')
  assert.deepEqual(admitLeasedPinnedMemory({adapter,pin,lockDir,memoryDir}),
    {status:'denied',reason:'unverified-connection'})
  assert.deepEqual(counts(),[1,1])
  assert.deepEqual(readFileSync(file),before)
  assert.deepEqual(readdirSync(lockDir),[])
})

test('coordination is opt-in per writer, and an invalid configured registry does not fall back', t => {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'whale-opt-in-writer-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const memoryDir=join(root,'store')
  const dbPath=join(memoryDir,'memory.db')
  const lockDir=join(root,'registry')
  const name='WHALE_MEMORY_WRITER_LEASE_DIR'
  const previous=process.env[name]
  t.after(()=>{
    if(previous===undefined) delete process.env[name]
    else process.env[name]=previous
  })
  delete process.env[name]
  const options={memoryDir,dbPath}
  openMemory(options).close()
  const original=readFileSync(dbPath)
  assert.equal(existsSync(lockDir),false)

  for (const invalid of ['',lockDir]) {
    process.env[name]=invalid
    assert.throws(()=>openMemory(options),{code:'WHALE_WRITER_LEASE_UNAVAILABLE'})
    assert.deepEqual(readFileSync(dbPath),original)
    assert.equal(existsSync(lockDir),false)
  }

  mkdirSync(lockDir)
  process.env[name]=lockDir
  const coordinated=openMemory(options)
  try {
    assert.throws(()=>openMemory(options),{code:'WHALE_WRITER_BUSY'})
    // An older writer or a process that does not opt in is outside the lease
    // contract. Never mistake the shared registry for SQLite file protection.
    delete process.env[name]
    const legacy=openMemory(options)
    try { legacy.exec('CREATE TABLE synthetic_legacy_probe (n INTEGER)') }
    finally { legacy.close() }
    assert.equal(coordinated.prepare('SELECT COUNT(*) AS n FROM synthetic_legacy_probe').get().n,0)
    assert.equal(readdirSync(lockDir).length,1)
  } finally { coordinated.close() }
  assert.deepEqual(readdirSync(lockDir),[])
})

test('startup and all maintenance entries coordinate on paths with spaces, Unicode and URI metacharacters', t => {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'鲸鱼 支持 #% ')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const memoryDir=join(root,'鱼 1 #%'), dbPath=join(memoryDir,'记忆 #% .db')
  const lockDir=join(root,'写入登记 #%')
  mkdirSync(lockDir)
  const seed=openMemory({memoryDir,dbPath})
  seed.close()
  const previous=process.env.WHALE_MEMORY_WRITER_LEASE_DIR
  process.env.WHALE_MEMORY_WRITER_LEASE_DIR=lockDir
  t.after(()=>{
    if(previous===undefined) delete process.env.WHALE_MEMORY_WRITER_LEASE_DIR
    else process.env.WHALE_MEMORY_WRITER_LEASE_DIR=previous
  })
  const owner=openMemory({memoryDir,dbPath})
  try {
    const next=join(root,'任务清单 #% .md')
    writeFileSync(next,'- [ ] Verify separate process\n')
    const group=join(root,'群档 #% .db')
    const gdb=new DatabaseSync(group)
    try { gdb.exec('CREATE TABLE messages(sender_id TEXT, text TEXT, sent_at INTEGER)') } finally {gdb.close()}
    const invoke = (name, extra=[]) => spawnSync(process.execPath,[
      fileURLToPath(new URL('../scripts/'+name,import.meta.url)), '--db',dbPath,...extra,
    ],{encoding:'utf8',timeout:15000,windowsHide:true})
    const maintenance=[
      ['task-sync.mjs',['--next',next]],
      ['memory-tidy.mjs',['--config',join(root,'isolated-missing-config.yml')]],
      ['backfill-speakers.mjs',['--group-db',group,'--migrate']],
      ['backfill-person-openid.mjs',['--group-db',group,'--migrate']],
    ]
    for(const [name,args] of maintenance){
      const refused=invoke(name,args)
      assert.notEqual(refused.status,0,name)
      assert.match(refused.stderr,/WHALE_WRITER_BUSY/,name)
      assert.equal(readdirSync(lockDir).length,1)
    }
    const previews=[
      ['task-sync.mjs',['--next',next,'--dry-run']],
      ['memory-tidy.mjs',['--dry-run','--config',join(root,'isolated-missing-config.yml')]],
      ['backfill-speakers.mjs',['--group-db',group,'--dry-run']],
      ['backfill-person-openid.mjs',['--group-db',group,'--dry-run']],
    ]
    for(const [name,args] of previews){
      const preview=invoke(name,args)
      assert.equal(preview.status,0,name+' '+preview.stderr)
      assert.equal(readdirSync(lockDir).length,1)
    }
    assert.equal(existsSync(join(memoryDir,'backups')),false)
    assert.equal(owner.prepare('SELECT COUNT(*) AS n FROM task').get().n,0)
    const missing=join(root,'absent')
    assert.throws(()=>openMemory({memoryDir:missing,dbPath:join(missing,'memory.db')}), {code:'WHALE_WRITER_TARGET_UNAVAILABLE'})
    assert.equal(existsSync(missing),false)

    owner[Symbol.dispose]()
    owner.close()
    for(const [name,args] of maintenance){
      const successful=invoke(name,args)
      assert.equal(successful.status,0,name+' '+successful.stderr)
      assert.deepEqual(readdirSync(lockDir),[],name)
    }
    assert.ok(existsSync(dbPath))
    const verify=new DatabaseSync(dbPath,{readOnly:true})
    try { assert.equal(verify.prepare("SELECT COUNT(*) AS c FROM task WHERE title='Verify separate process'").get().c,1) }
    finally {verify.close()}
  } finally { owner.close() }
})


test('the packaged ruminate command cooperates with an active writer; previews and cleanup are separate', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'whale-ruminate-writer-')))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  const lockDir = join(root, 'lease'), memoryDir = join(root, 'fish'), dbPath = join(memoryDir, 'memory.db')
  const brokenPath = join(memoryDir, 'uninitialized.db')
  mkdirSync(lockDir)
  const seed = openMemory({ memoryDir, dbPath })
  try {
    const insert = seed.prepare('INSERT INTO entries(u,a,t,hot) VALUES (?, ?, ?, 0)')
    insert.run('窗边看白鸟', '', 1)
    insert.run('桥边看晚霞', '', 2)
  } finally { seed.close() }
  new DatabaseSync(brokenPath).close()

  const envName = 'WHALE_MEMORY_WRITER_LEASE_DIR'
  const previous = process.env[envName]
  process.env[envName] = lockDir
  t.after(() => {
    if (previous === undefined) delete process.env[envName]
    else process.env[envName] = previous
  })

  const cli = fileURLToPath(new URL('../ruminate.js', import.meta.url))
  const invoke = (args = [], file = dbPath) => spawnSync(process.execPath, [cli, '--count', '1', ...args], {
    env: { ...process.env, WHALE_DB:file, EMBED_URL:'http://127.0.0.1:0', NO_PROXY:'127.0.0.1,localhost' },
    encoding:'utf8', timeout:10000, windowsHide:true,
  })
  const owner = openMemory({ memoryDir, dbPath })
  try {
    const busy = invoke()
    assert.equal(busy.status, 1, busy.stderr)
    assert.match(busy.stderr, /WHALE_WRITER_BUSY/u)
    const preview = invoke(['--dry'])
    assert.equal(preview.status, 0, preview.stderr)
    assert.match(preview.stdout, /DRY RUN/u)
    assert.equal(owner.prepare('SELECT COUNT(*) AS n FROM entries').get().n, 2)
    assert.equal(readdirSync(lockDir).length, 1)
  } finally { owner.close() }

  const written = invoke()
  assert.equal(written.status, 0, written.stderr)
  assert.deepEqual(readdirSync(lockDir), [])
  const verify = new DatabaseSync(dbPath, { readOnly:true })
  try {
    assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM entries WHERE u LIKE '（联想）%'").get().n, 1)
    assert.equal(verify.prepare("SELECT v FROM stats WHERE k='ruminated'").get().v, 1)
  } finally { verify.close() }

  const failed = invoke([], brokenPath)
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /no such table: entries/u)
  assert.deepEqual(readdirSync(lockDir), [], 'a failed query must also close SQLite and return the lease')
})
