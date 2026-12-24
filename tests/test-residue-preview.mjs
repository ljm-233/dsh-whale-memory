import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, linkSync, lstatSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname,join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GENERATED_INPUT_PREFIXES } from '../lib/domain/generated-input.mjs'

const tool = fileURLToPath(new URL('../scripts/preview-injection-residue.mjs',import.meta.url))
const run = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' })
const invoke = (p, space = 'default') => run('--snapshot', p, '--space', space)

function fixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'residue-preview-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const dir = join(tmp, '有 空格')
  mkdirSync(dir)
  return { dir, p: join(dir, 'snapshot.db') }
}

function detachedFixture(t) {
  const { dir, p } = fixture(t)
  const db = new DatabaseSync(p)
  try {
    db.exec('CREATE TABLE entries(u TEXT,a TEXT,space TEXT);')
    db.prepare('INSERT INTO entries VALUES (?,?,?)').run(GENERATED_INPUT_PREFIXES[0] + 'fixture', 'reply', 'default')
  } finally { db.close() }
  return { dir, p, before: readFileSync(p) }
}

function assertRefuses(r, reason) {
  assert.ifError(r.error)
  assert.equal(r.status, 1, r.stderr)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, reason)
}

test('preview counts candidates, preserves replies and scopes without exposing bodies', t => {
  const { p } = fixture(t)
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
})

for (const suffix of ['-wal', '-shm', '-journal']) {
  test('preview refuses a snapshot with a ' + suffix + ' sidecar', t => {
    const { dir, p, before } = detachedFixture(t)
    const sidecar = p + suffix
    const marker = Buffer.from('fixture sidecar: ' + suffix)
    writeFileSync(sidecar, marker)
    assertRefuses(invoke(p), /附属文件/)
    assert.deepEqual(readFileSync(p), before)
    assert.deepEqual(readFileSync(sidecar), marker)
    assert.deepEqual(readdirSync(dir).sort(), ['snapshot.db', 'snapshot.db' + suffix])
  })
}

test('preview refuses a final-component file symlink to a detached snapshot', t => {
  const { dir, p, before } = detachedFixture(t)
  const link = join(dir, 'snapshot-link.db')
  try { symlinkSync(p, link, 'file') }
  catch (error) {
    // Windows file symlinks may require Developer Mode or an elevated token.
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
      t.skip('Windows runner cannot create a file symlink: ' + error.code)
      return
    }
    throw error
  }
  assertRefuses(invoke(link), /不能是链接/)
  assert.deepEqual(readFileSync(p), before)
  assert.deepEqual(readdirSync(dir).sort(), ['snapshot-link.db', 'snapshot.db'])
})

test('preview requires both an explicit snapshot and space', t => {
  const { dir, p, before } = detachedFixture(t)
  for (const args of [['--space', 'default'], ['--snapshot', p]]) {
    assertRefuses(run(...args), /用法：/)
    assert.deepEqual(readFileSync(p), before)
    assert.deepEqual(readdirSync(dir), ['snapshot.db'])
  }
})

test('preview counts stored bytes after an embedded NUL without disclosing content', t => {
  const { dir, p } = fixture(t)
  const db = new DatabaseSync(p)
  const replies = [null, '', ' \t\r\n ', '\0REPLY_FIXTURE', ' \t\0REPLY_FIXTURE ', '\0', 'VISIBLE\0TAIL_FIXTURE']
  try {
    db.exec('CREATE TABLE entries(u TEXT,a TEXT,space TEXT);')
    const insert = db.prepare('INSERT INTO entries VALUES (?,?,?)')
    for (const [i, reply] of replies.entries())
      insert.run(GENERATED_INPUT_PREFIXES[0]+'USER_FIXTURE'+i, reply, 'default')
    insert.run(GENERATED_INPUT_PREFIXES[0]+'OTHER_SPACE_FIXTURE', '\0SECRET_FIXTURE', 'alt')
    insert.run('ordinary message', '\0SECRET_FIXTURE', 'default')
  } finally { db.close() }
  const before = readFileSync(p)
  const r = invoke(p)
  assert.equal(r.status, 0, r.stderr)
  const result = JSON.parse(r.stdout)
  assert.equal(result.scopedEntries, 8)
  assert.equal(result.matchedRows, 7)
  assert.equal(result.distinctUserTexts, 7)
  assert.equal(result.withAssistant, 4)
  assert.deepEqual(result.prefixes[0], {
    prefix:GENERATED_INPUT_PREFIXES[0],matches:7,distinctUserTexts:7,withAssistant:4,withoutAssistant:3,
  })
  assert.ok(result.prefixes.slice(1).every(row=>row.matches===0&&row.withAssistant===0))
  assert.deepEqual(result.provenance,{authority:'unavailable',unknownRows:7,verifiedGeneratedRows:null})
  assert.equal(result.classification,'prefix-candidates-not-deletion-approval')
  assert.doesNotMatch(r.stdout,/REPLY_FIXTURE|USER_FIXTURE|TAIL_FIXTURE|SECRET_FIXTURE|snapshot\.db/)
  assert.deepEqual(readFileSync(p),before)
  assert.deepEqual(readdirSync(dir),['snapshot.db'])
})

// A hard link has its own pathname but no independent SQLite bytes. In WAL
// mode the alternate pathname can have no sidecars while the original does.
test('preview refuses both names of a multiply linked detached snapshot', t => {
  const { dir, p, before } = detachedFixture(t)
  const alias = join(dir, 'snapshot-hardlink.db')
  linkSync(p, alias)
  assert.equal(lstatSync(p).nlink, 2)
  assertRefuses(invoke(alias), /不能是链接/)
  assertRefuses(invoke(p), /不能是链接/)
  assert.deepEqual(readFileSync(alias), before)
  assert.deepEqual(readFileSync(p), before)
  assert.deepEqual(readdirSync(dir).sort(), ['snapshot-hardlink.db', 'snapshot.db'])
})

test('preview refuses a WAL source under a detached-looking hardlink pathname', t => {
  const { dir, p } = fixture(t)
  const alias = join(dir, 'snapshot-hardlink.db')
  const db = new DatabaseSync(p)
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE entries(u TEXT,a TEXT,space TEXT);')
    const insert = db.prepare('INSERT INTO entries VALUES (?,?,?)')
    insert.run(GENERATED_INPUT_PREFIXES[0]+'FIRST_FIXTURE','reply','default')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0;')
    linkSync(p, alias)
    insert.run(GENERATED_INPUT_PREFIXES[0]+'SECOND_FIXTURE','reply','default')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entries').get().n, 2)
    assert.equal(lstatSync(alias).nlink, 2)
    assert.ok(readdirSync(dir).includes('snapshot.db-wal'))
    assert.ok(!readdirSync(dir).some(name => name.startsWith('snapshot-hardlink.db-')))
    const names = readdirSync(dir).sort()
    const before = names.map(name => readFileSync(join(dir, name)))
    assertRefuses(invoke(alias), /不能是链接/)
    assert.deepEqual(readdirSync(dir).sort(), names)
    assert.deepEqual(names.map(name => readFileSync(join(dir, name))), before)
  } finally { db.close() }
})

test('preview preserves exact scope and distinct user texts despite snapshot collations', t => {
  const prefix = GENERATED_INPUT_PREFIXES[0]
  const otherPrefix = GENERATED_INPUT_PREFIXES[1]
  for (const scopeCollation of ['BINARY', 'NOCASE', 'RTRIM']) {
    for (const textCollation of ['BINARY', 'NOCASE', 'RTRIM']) {
      const { dir, p } = fixture(t)
      const db = new DatabaseSync(p)
      try {
        db.exec(`CREATE TABLE entries(u TEXT COLLATE ${textCollation},a TEXT,space TEXT COLLATE ${scopeCollation});`)
        const insert = db.prepare('INSERT INTO entries VALUES (?,?,?)')
        for (const [u,a,space] of [
          [prefix+'Case_FIXTURE','reply','default'],
          [prefix+'case_FIXTURE','reply','default'],
          [prefix+'Case_FIXTURE ','','default'],
          [prefix+'Case_FIXTURE','reply','default'],
          ['ordinary message','reply','default'],
          [otherPrefix+'PRIVATE_FIXTURE','reply','DEFAULT'],
          [otherPrefix+'PRIVATE_FIXTURE','reply','default '],
        ]) insert.run(u,a,space)
      } finally { db.close() }
      const before = readFileSync(p)
      const r = invoke(p)
      const label = scopeCollation + '/' + textCollation
      assert.equal(r.status, 0, label + ': ' + r.stderr)
      const result = JSON.parse(r.stdout)
      assert.equal(result.scopedEntries, 5, label)
      assert.equal(result.matchedRows, 4, label)
      assert.equal(result.distinctUserTexts, 3, label)
      assert.equal(result.withAssistant, 3, label)
      assert.deepEqual(result.prefixes[0], {
        prefix, matches:4, distinctUserTexts:3, withAssistant:3, withoutAssistant:1,
      },label)
      assert.ok(result.prefixes.slice(1).every(row=>row.matches===0),label)
      assert.deepEqual(result.provenance,{authority:'unavailable',unknownRows:4,verifiedGeneratedRows:null},label)
      assert.doesNotMatch(r.stdout,/Case_FIXTURE|case_FIXTURE|PRIVATE_FIXTURE|snapshot\.db/)
      assert.deepEqual(readFileSync(p),before,label)
      assert.deepEqual(readdirSync(dir),['snapshot.db'],label)
    }
  }
})

test('preview does not normalize nonblank space arguments', t => {
  const {dir, p} = fixture(t)
  const spaces = ['default', ' default', 'default ', '\tdefault\t', 'DEFAULT', ' default ']
  const db = new DatabaseSync(p)
  try {
    db.exec('CREATE TABLE entries(u TEXT COLLATE RTRIM,a TEXT,space TEXT COLLATE NOCASE);')
    const insert = db.prepare('INSERT INTO entries VALUES (?,?,?)')
    for (const [i, space] of spaces.entries()) {
      for (const prefix of GENERATED_INPUT_PREFIXES) {
        for (let j=0;j<=i;j++) insert.run(prefix+'SPACE_FIXTURE_'+j, j%2 ? '\t' : 'REPLY_FIXTURE', space)
      }
      insert.run('NONCANDIDATE_FIXTURE','',space)
    }
  } finally { db.close() }
  const before = readFileSync(p)
  for (const [i,space] of spaces.entries()) {
    const r = invoke(p,space)
    assert.equal(r.status,0,r.stderr)
    const result = JSON.parse(r.stdout)
    const expected = (i+1)*GENERATED_INPUT_PREFIXES.length
    assert.equal(result.scopedEntries,expected+1,JSON.stringify(space))
    assert.equal(result.matchedRows,expected)
    assert.equal(result.distinctUserTexts,expected)
    const answered = Math.ceil((i+1)/2)
    assert.equal(result.withAssistant,answered*GENERATED_INPUT_PREFIXES.length)
    assert.deepEqual(result.prefixes,GENERATED_INPUT_PREFIXES.map(prefix=>({prefix,matches:i+1,distinctUserTexts:i+1,withAssistant:answered,withoutAssistant:i+1-answered})))
    assert.equal(result.classification,'prefix-candidates-not-deletion-approval')
    assert.deepEqual(result.provenance,{authority:'unavailable',unknownRows:expected,verifiedGeneratedRows:null})
    assert.doesNotMatch(r.stdout,/SPACE_FIXTURE|REPLY_FIXTURE|NONCANDIDATE_FIXTURE|snapshot\.db/)
    assert.deepEqual(readFileSync(p),before)
    assert.deepEqual(readdirSync(dir),['snapshot.db'])
  }
  for (const invalid of ['', ' ', '\t\n', '--foo']) assertRefuses(invoke(p,invalid), /用法：/)
  assert.deepEqual(readFileSync(p),before)
  assert.deepEqual(readdirSync(dir),['snapshot.db'])
})
