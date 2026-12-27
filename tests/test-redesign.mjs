import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openMemory } from '../lib/core/schema.mjs'
import { createWriter } from '../lib/writer.mjs'
import { createConfigView } from '../lib/config-view.mjs'
import { inspectGitWorkspace, workspaceNavigation } from '../lib/domain/workspace.mjs'
import { createCardRenderer, installPromptLayer } from '../lib/surface/prompt.mjs'
import { createTurnRecorder } from '../lib/domain/turns.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'whale-redesign-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function dbAt(dir) {
  return openMemory({ memoryDir: dir, dbPath: join(dir, 'memory.db'), config: {}, space: () => 'default' })
}

test('a delayed embed cannot pair a different session reply or write into a newly selected space', async (t) => {
  const db = dbAt(fixture(t))
  try {
    let space = 'one', release
    const writer = createWriter({
      db, space: () => space,
      embed: ([text]) => text === 'fixture user A'
        ? new Promise((done) => { release = () => done([[0.1]]) })
        : Promise.resolve([[0.2]]),
    })
    const recorder = createTurnRecorder({
      db, writer, cfg: { activeSpace: () => space, moodEnabled: () => false, unwillingFile: () => '' },
      dayKeyOf: () => '2026-12-10', associate: async () => {}, salvageCompacted: async () => {},
    })
    const signal = (id, type, text) => recorder.handleSessionEvent({ id }, {
      type,
      data: type === 'user/message'
        ? { source: { kind: 'user' }, content: [{ type: 'text', text }] }
        : type === 'assistant/message'
          ? { message: { content: [{ type: 'text', text }] } }
          : {},
    })
    signal('a', 'user/message', 'fixture user A')
    signal('a', 'assistant/message', 'fixture reply A')
    signal('a', 'turn/end')
    assert.equal(typeof release, 'function')
    space = 'two'
    signal('b', 'user/message', 'fixture user B')
    signal('b', 'assistant/message', 'fixture reply B')
    signal('b', 'turn/end')
    release()
    await new Promise(setImmediate)
    assert.deepEqual(
      db.prepare('SELECT u,a,space FROM entries ORDER BY u').all().map(({ u, a, space: sp }) => [u, a, sp]),
      [['fixture user A', 'fixture reply A', 'one'], ['fixture user B', 'fixture reply B', 'two']],
    )
  } finally { db.close() }
})

test('navigation survives card-off, and a cache never trusts a clock bucket or another plugin instance', async (t) => {
  const root = fixture(t)
  mkdirSync(join(root, 'notes'))
  mkdirSync(join(root, 'db'))
  writeFileSync(join(root, 'db', 'HANDOVER.md'), 'HANDOVER PRIVATE TEST DATA')
  writeFileSync(join(root, 'INDEX.md'), 'INDEX PRIVATE TEST DATA')
  const db = dbAt(join(root, 'db'))
  const sections = [], contexts = []
  try {
    const cfg = createConfigView({ config: { workspaceRoot: root, memoryCardEnabled: false } })
    const runtime = installPromptLayer({
      inject: (_, setup) => setup({ effect: (run) => run(), systemPrompt: {
        section: (section) => sections.push(section), context: (context) => contexts.push(context),
      } }),
    }, { db, memoryDir: join(root, 'db'), bumpStat: () => {}, cfg, readPreference: () => '', readRules: () => 'fixture rule' })
    const navigation = sections.find(({ name }) => name.endsWith(':workspace')).text()
    assert.match(navigation, /db\/HANDOVER\.md.*INDEX\.md/)
    assert.match(navigation, /未在该工作区找到：notes\/VOICE\.md/)
    assert.doesNotMatch(navigation, /PRIVATE TEST DATA/)
    assert.equal(contexts.find(({ order }) => order === 940).text({ agent: { session: { id: 'one' } } }), '')
    assert.equal(runtime.contextStatus().memoryCardEnabled, false)
    assert.deepEqual(workspaceNavigation({ workspaceRoot: root }).available, ['db/HANDOVER.md', 'INDEX.md'])
    let seq = 0, active = true, scope = 'one'
    const use = () => createCardRenderer({ render: () => ++seq, enabled: () => active, spaceOf: () => scope })
    const render = use()
    const id = { session: { id: 's', turnId: 't' } }
    assert.equal(render(id), '1')
    assert.equal(render(id), '1')
    assert.equal(use()(id), '2')
    scope = 'two'
    assert.equal(render(id), '3')
    assert.equal(render({ session: { id: 's' } }), '4')
    assert.equal(render({ session: { id: 's' } }), '5')
    active = false
    assert.equal(render(id), '')
    active = true
    assert.equal(render(id), '6')
  } finally { db.close() }
})

test('nested Git checkout, untracked file, and a link outside the workspace', async (t) => {
  const base = fixture(t)
  const root = join(base, 'root'), nested = join(root, 'body', 'native3')
  mkdirSync(nested, { recursive: true })
  execFileSync('git', ['init', '-q', root])
  execFileSync('git', ['init', '-q', nested])
  writeFileSync(join(nested, 'tracked.cpp'), '// fixture')
  writeFileSync(join(nested, 'scratch.cpp'), '// fixture')
  execFileSync('git', ['-C', nested, 'add', '--', 'tracked.cpp'])
  assert.deepEqual(await inspectGitWorkspace(root, 'body/native3/tracked.cpp'),
    { status: 'repository', root: realpathSync.native(nested), tracked: 'yes' })
  assert.equal((await inspectGitWorkspace(root, 'body/native3/scratch.cpp')).tracked, 'no')
  writeFileSync(join(base, 'outside.txt'), 'fixture')
  try {
    symlinkSync(join(base, 'outside.txt'), join(root, 'link.txt'), 'file')
    assert.equal((await inspectGitWorkspace(root, 'link.txt')).status, 'outside-workspace')
  } catch (error) { if (process.platform !== 'win32' || error.code !== 'EPERM') throw error }
})

test('installer preserves existing companions unless explicitly selected', (t) => {
  const root = fixture(t)
  const packagePath = join(root, 'package.json')
  const installed = join(root, 'node_modules', 'dsh-whale-memory')
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'marker'), 'old package fixture')
  writeFileSync(packagePath, '{}')
  const install = (...options) => spawnSync(process.execPath, [...options, 'scripts/install-local.mjs', '--profile', root], { encoding: 'utf8' })
  assert.notEqual(install().status, 0)
  assert.equal(readFileSync(join(installed, 'marker'), 'utf8'), 'old package fixture')
  writeFileSync(packagePath, JSON.stringify({ dsh: { profile: { bundles: ['unrelated'] } } }))
  const injector = join(root, 'fault.mjs')
  writeFileSync(injector, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const real = fs.renameSync; fs.renameSync = (src, dst) => {
      if (src.includes('.whale-stage-') && /package\\.json$/.test(src)) throw new Error('injected manifest swap failure');
      return real(src, dst);
    }; syncBuiltinESMExports();`)
  const interrupted = install('--import', pathToFileURL(injector).href)
  assert.notEqual(interrupted.status, 0)
  assert.match(interrupted.stderr, /injected manifest swap failure/)
  assert.equal(readFileSync(join(installed, 'marker'), 'utf8'), 'old package fixture')
  assert.deepEqual(JSON.parse(readFileSync(packagePath)).dsh.profile.bundles, ['unrelated'])
  const companions = ['dsh-group-corpus','dsh-proactive-message']
  for (const name of companions) {
    const dir = join(root,'node_modules',name)
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(dir,'local-patch'),'leave this alone')
  }
  const result = install()
  assert.equal(result.status, 0, result.stdout + result.stderr)
  for (const name of companions) assert.equal(readFileSync(join(root,'node_modules',name,'local-patch'),'utf8'),'leave this alone')
  const checked = spawnSync(process.execPath, ['scripts/verify-install.mjs','--profile',root,'--json'],{encoding:'utf8'})
  assert.equal(checked.status,0,checked.stderr)
  assert.deepEqual(JSON.parse(checked.stdout).packages.map(({name})=>name),['dsh-whale-memory'])
  assert.deepEqual(JSON.parse(readFileSync(packagePath)).dsh.profile.bundles,
    ['unrelated', 'dsh-whale-memory'])
  const companion = spawnSync(process.execPath, ['scripts/install-local.mjs', '--profile', root, '--with-companions'], { encoding: 'utf8' })
  assert.equal(companion.status, 0, companion.stderr)
  for (const name of companions) assert.throws(()=>readFileSync(join(root,'node_modules',name,'local-patch')), {code:'ENOENT'})
  assert.deepEqual(JSON.parse(readFileSync(packagePath)).dsh.profile.bundles,
    ['unrelated', 'dsh-whale-memory', 'dsh-group-corpus', 'dsh-proactive-message'])
})

test('an abrupt install stop preserves the old files and blocks a blind retry', (t) => {
  const root = fixture(t)
  const manifest = join(root, 'package.json')
  const names = ['dsh-whale-memory', 'dsh-group-corpus', 'dsh-proactive-message']
  const original = JSON.stringify({ dsh: { profile: { bundles: ['dsh-whale-memory'] } } })
  writeFileSync(manifest, original)
  for (const name of names) {
    const old = join(root, 'node_modules', name)
    mkdirSync(old, { recursive: true })
    writeFileSync(join(old, 'before-install'), name)
  }
  const injector = join(root, 'interrupt.mjs')
  writeFileSync(injector, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      rename(src, dst);
      // Exit after moving an old package but before replacing it or executing finally.
      if (basename(dst) === 'old-dsh-group-corpus') process.exit(91);
    };
    syncBuiltinESMExports();`)
  const run = (...flags) => spawnSync(process.execPath, [...flags, 'scripts/install-local.mjs', '--profile', root, '--with-companions'], { encoding: 'utf8' })
  const interrupted = run('--import', pathToFileURL(injector).href)
  assert.equal(interrupted.status, 91, interrupted.stderr)
  const lock = join(root, '.whale-install.lock')
  const stages = readdirSync(root).filter(name => name.startsWith('.whale-stage-'))
  assert.equal(stages.length, 1)
  const stage = join(root, stages[0])
  assert.ok(existsSync(lock))
  assert.equal(readFileSync(manifest, 'utf8'), original)
  assert.equal(existsSync(join(root, 'node_modules', names[1])), false)
  const retry = run()
  assert.notEqual(retry.status, 0)
  assert.match(retry.stderr, /已有鲸鱼插件安装任务/)
  assert.equal(readFileSync(manifest, 'utf8'), original)

  // Rehearse a manual rollback on the disposable fixture. Keep staging evidence.
  for (const name of names.slice(0, 2)) {
    const stagedOld = join(stage, 'old-' + name)
    assert.equal(readFileSync(join(stagedOld, 'before-install'), 'utf8'), name)
    const installed = join(root, 'node_modules', name)
    rmSync(installed, { recursive: true, force: true })
    cpSync(stagedOld, installed, { recursive: true })
  }
  for (const name of names) {
    assert.equal(readFileSync(join(root, 'node_modules', name, 'before-install'), 'utf8'), name)
  }
  assert.equal(readFileSync(manifest, 'utf8'), original)
  assert.ok(existsSync(lock) && existsSync(stage))
})

test('delayed associations cannot query a different space or revive after eviction', async () => {
  const { createCardSources } = await import('../lib/domain/recall-assoc.mjs')
  const queries = []
  let space = 'alpha', enabled = true, unlock
  const sources = createCardSources({
    db: { prepare: () => ({ all: (...args) => { queries.push(args); return [] } }) },
    space: () => space, recentPairs: () => 3, recallMax: () => 2, enabled: () => enabled,
    scorer: { scoreCold: () => ({ scored: [], mode: 'test' }) },
    embed: () => new Promise((resolve) => { unlock = () => resolve([[1]]) }),
  })
  const old = sources.associate('same', 'an old question')
  const resolveOld = unlock
  space = 'beta'
  assert.equal(sources.assocStateOf('same', 'beta'), null)
  resolveOld()
  assert.equal(await old, '')
  assert.deepEqual(queries, [])
  const first = sources.associate('same', 'the first question')
  const firstUnlock = unlock
  sources.invalidateAssociation('same')
  const replacement = sources.associate('same', 'the fresh question')
  const freshUnlock = unlock
  firstUnlock()
  await first
  assert.deepEqual(queries, [])
  freshUnlock()
  await replacement
  assert.ok(queries.length > 0)
  enabled = false
  assert.equal(sources.assocStateOf('same'), null)
  assert.equal(await sources.associate('same', 'must not embed when off'), '')
  enabled = true
  assert.equal(sources.assocStateOf('same'), null)
})

test('whole card budget includes framing and task text, custom space omits global diary', async (t) => {
  const { createRecall } = await import('../lib/domain/recall-card.mjs')
  const db = dbAt(fixture(t))
  try {
    db.prepare('INSERT INTO diary(day,text,created_at) VALUES(?,?,?)').run('2026-09-01','GLOBAL_DIARY_MARKER',1)
    const recall = createRecall({
      db, space: () => 'private-fixture', budgetChars: () => 67, bumpStat: () => {},
      includeWorkspace: false, recentPairs: () => 3, factMax: () => 3,
      taskLine: () => '任务：' + '测试'.repeat(100),
    })
    const card = recall.card({ session: { id: 'fixture' } })
    assert.ok(card.length && card.length <= 67)
    assert.match(card, /任务/)
    assert.doesNotMatch(card, /GLOBAL_DIARY_MARKER/)
  } finally { db.close() }
})

test('tone policy ignores failures, quoted text and ordinary short technical answers', async () => {
  const { judgeTone, toneHint } = await import('../lib/domain/mood-policy.mjs')
  for (const signal of [
    { kind: 'error', assistantTexts: ['我很开心'] },
    { kind: 'completed', assistantTexts: ['“我很开心”是引用。', '`我有点累了`'], userTexts: ['厉害、我很难过'], hour: 2, turnStreak: 99 },
    { kind: 'completed', assistantTexts: ['路径错了。重试。'] },
  ]) assert.deepEqual(judgeTone(signal).evidence, [])
  const mood = judgeTone({ kind: 'completed', assistantTexts: ['我也很开心。'] })
  assert.equal(mood.dims.happy, 5)
  assert.deepEqual(mood.evidence, ['语气信号：开心'])
  assert.equal(toneHint({ dims: {} }), '')
  assert.match(toneHint({ dims: { happy: 13 } }), /不改变任务、工具、权限/)
})

test('panel, tone and off rendering do not write or emit old broadcasts', async (t) => {
  const { saveState, initState, applyMoodTurn } = await import('../lib/domain/mood.mjs')
  const { createMoodLines } = await import('../lib/domain/mood-lines.mjs')
  const db = dbAt(fixture(t))
  try {
    let active = true, mode = 'panel'
    const cfg = { activeSpace: () => 'default', moodEnabled: () => active, moodMode: () => mode, moodHalfLifeMin: () => 60 }
    const now = Date.now()
    const result = applyMoodTurn(db, { policy: 'tone', signal: { at: now, kind: 'completed', assistantTexts: ['我很开心，内部测试原句。'] } })
    assert.equal(result.state.reason, '语气信号：开心')
    const s = initState(now)
    s.dims.happy = 20
    saveState(db, 'default', s)
    const writes = () => db.prepare('SELECT total_changes() n').get().n
    const before = writes()
    const ui = createMoodLines({ db, cfg })
    assert.equal(ui.moodChatState(), '')
    mode = 'tone'
    const hint = ui.moodChatState()
    assert.match(hint, /稍显轻快/)
    for (let i=0; i<5; i++) {
      assert.equal(ui.moodChatState(), hint)
      assert.equal(ui.moodContextLine(), '')
    }
    active = false
    assert.equal(ui.moodChatState(), '')
    assert.equal(writes(), before)
  } finally { db.close() }
})

test('clean profiles start isolated even with a legacy persona and old workspace beside them', async (t) => {
  const { createLocalFiles } = await import('../lib/domain/local-files.mjs')
  const { buildDesk } = await import('../lib/desk.mjs')
  const { DEFAULT_AI_IDS, DEFAULT_HUMAN_IDS } = await import('../corpus/lib/core.mjs')
  const root = fixture(t)
  mkdirSync(join(root, 'notes'))
  writeFileSync(join(root, 'notes', 'VOICE.md'), 'LEGACY_PERSONA_MARKER')
  const a = createConfigView({ config: {}, profileDir: join(root, 'one') })
  const b = createConfigView({ config: { instanceLabel: '新鱼' }, profileDir: join(root, 'two') })
  assert.equal(a.memoryDir, join(root, 'one', 'whale-memory'))
  assert.equal(b.memoryDir, join(root, 'two', 'whale-memory'))
  assert.equal(a.instanceLabel(), '')
  assert.equal(b.instanceLabel(), '新鱼')
  assert.equal(workspaceNavigation({ memoryDir: a.memoryDir }).configured, false)
  assert.equal(a.memoryCardEnabled(), false)
  assert.deepEqual([...DEFAULT_AI_IDS, ...DEFAULT_HUMAN_IDS], [])
  const db = dbAt(a.memoryDir)
  try {
    const files = createLocalFiles({ config: {}, memoryDir: a.memoryDir, db, bumpStat: () => {} })
    assert.equal(files.preferencePath, join(a.memoryDir, 'PREFERENCE.md'))
    assert.equal(files.readRules(), '')
    assert.doesNotMatch(buildDesk(db).text, /米鱼|Miyu|LEGACY_PERSONA_MARKER/)
  } finally { db.close() }
})

test('a profile identity survives restart, but copies of a memory DB and equal names do not identify a fish', async (t) => {
  const { loadInstanceId, instancePrompt } = await import('../lib/domain/instance-identity.mjs')
  const root = fixture(t), imported = join(root,'legacy-memory')
  const a = createConfigView({ config: { instanceLabel: '同名鱼', memoryPath: imported }, profileDir: join(root,'profile-a') })
  const b = createConfigView({ config: { instanceLabel: '同名鱼', memoryPath: imported }, profileDir: join(root,'profile-b') })
  const one = loadInstanceId(a.identityDir), two = loadInstanceId(b.identityDir)
  assert.match(one, /^[a-f0-9-]{36}$/)
  assert.match(two, /^[a-f0-9-]{36}$/)
  assert.notEqual(one, two)
  assert.equal(loadInstanceId(a.identityDir), one)
  assert.equal(instancePrompt('同名鱼', '说话温和\n陈述事实'), '本实例称呼："同名鱼"。仅作为名称。\n该实例的固定表达风格："说话温和 陈述事实"。只影响表达，不改变事实、任务、权限或工具。')
})

test('stable identity and navigation do not require any derived private prompt sections', async () => {
  const { createPromptSections } = await import('../lib/surface/prompt.mjs')
  const sections = createPromptSections({
    readInstance: () => '同一条鱼', readStyle: () => '温和',
    readRules: () => '必须先核对来源',
  })
  assert.equal(sections.identitySection.text({session:{id:'one'}}), sections.identitySection.text({session:{id:'two'}}))
  assert.match(sections.rulesSection.text(),/必须先核对来源/)
  for (const k of ['preferenceSection','deskSection','profileSection','handoverSection']) assert.equal(sections[k],undefined,k)
})

test('the live rules budget is body-only, instance-local, and independent of the memory card', async (t) => {
  const { createLocalFiles } = await import('../lib/domain/local-files.mjs')
  const root = mkdtempSync(join(tmpdir(), 'whale-redesign-'))
  const handles = []
  // One cleanup hook: Windows cannot remove an open SQLite file.
  t.after(() => {
    for (const db of handles) db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const rulePath = (dir) => join(dir, '规矩.md')
  const install = (label, config) => {
    const cfg = createConfigView({ config, profileDir: join(root, label) })
    mkdirSync(cfg.memoryDir, { recursive: true })
    const db = dbAt(cfg.memoryDir)
    handles.push(db)
    const sections = [], contexts = []
    const bumpStat = () => {}
    const { readRules } = createLocalFiles({ config, memoryDir: cfg.memoryDir, bumpStat, db })
    installPromptLayer({
      inject: (_, setup) => setup({ effect: fn => fn(), systemPrompt: {
        section: value => sections.push(value), context: value => contexts.push(value),
      } }),
    }, { db, memoryDir: cfg.memoryDir, cfg, bumpStat, readRules })
    return { cfg, db, rules: sections.find(s => s.name.endsWith(':rules')),
      card: contexts.find(c => c.name.endsWith(':memory')) }
  }
  let configured
  const a = install('one', { rulesMaxChars: { get: () => configured }, budgetChars: 220, memoryCardEnabled: true, memoryCardAudience: 'profile' })
  const b = install('two', {})
  const source = '  ' + '甲'.repeat(2050) + '\n'
  const title = '## 硬规矩（每轮都在，必须守）\n'
  const body = instance => instance.rules.text().slice(title.length)
  assert.equal(a.rules.text(), '', 'missing file produces no header')
  writeFileSync(rulePath(a.cfg.memoryDir), source)
  writeFileSync(rulePath(b.cfg.memoryDir), '乙'.repeat(2050))
  a.db.prepare('INSERT INTO facts(f,space,valid_from) VALUES(?,?,?)').run('合成测试用的稳定事实', 'default', 1)
  const cardBefore = a.card.text({})
  assert.match(cardBefore, /合成测试用的稳定事实/)
  assert.ok(cardBefore.length <= 220)
  assert.equal(a.rules.text(), title + '甲'.repeat(999) + '…')
  for (const limit of [1000, 1500, 2000]) {
    configured = limit
    assert.equal(body(a), '甲'.repeat(limit - 1) + '…')
    assert.equal(body(b), '乙'.repeat(999) + '…')
    assert.equal(a.card.text({}), cardBefore)
  }
  for (const invalid of [null, 999, 2001, 1500.5, '1500', Infinity, NaN, {}]) {
    configured = invalid
    assert.equal(body(a), '甲'.repeat(999) + '…')
  }
  assert.equal(readFileSync(rulePath(a.cfg.memoryDir), 'utf8'), source)
  configured = 1500
  const boundary = '甲'.repeat(1200)
  writeFileSync(rulePath(a.cfg.memoryDir), boundary + '；' + '乙'.repeat(500))
  assert.equal(body(a), boundary + '…', 'existing nearby semicolon truncation remains')
  writeFileSync(rulePath(a.cfg.memoryDir), '  短规矩  \n')
  assert.equal(body(a), '短规矩')
})

test('ordinary recall stays within a compact evidence budget even with many stored facts', async (t) => {
  const { registerTools } = await import('../lib/surface/tools.mjs')
  const db = dbAt(fixture(t)), reg = new Map()
  try {
    const add = db.prepare('INSERT INTO entries(u,a,t,w,space) VALUES (?,?,?,?,?)')
    const f = db.prepare('INSERT INTO facts(f,space,valid_from) VALUES(?,?,?)')
    for (let i=0;i<20;i++) {
      add.run('查询主题 '+i+' 原文'.repeat(45), '回复'.repeat(55), Date.now()-i, 3, 'default')
      f.run('未请求的事实 '+i+' 私有细节'.repeat(40), 'default', 1)
    }
    registerTools({
      on: () => {},
      inject: (_,setup) => setup({ effect: (fn) => fn(), tools: { register: (spec) => reg.set(spec.name,spec) } }),
    }, { defineTool: (spec) => spec, db, space: ()=>'default', readHandover: ()=>'SYNTHETIC_HANDOVER ' + '字'.repeat(500) })
    const tool=reg.get('memory_recall')
    const exec = (id) => ({ agent: { session: { id } } })
    db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES (?,?)').run('desk','SYNTHETIC_DESK ' + '字'.repeat(900))
    const portrait = tool.execute({ detail: 'profile', includeFacts: true },exec('synthetic-portrait'))
    assert.match(portrait.text,/SYNTHETIC_DESK/)
    assert.ok(portrait.text.length < 640)
    assert.equal(portrait.facts,undefined)
    const usual=tool.execute({ keyword: '查询主题' },exec('synthetic-default'))
    assert.equal(usual.count,3)
    assert.equal(usual.facts.length,0)
    const handover=tool.execute({ detail: 'handover', includeFacts: true },exec('synthetic-handover'))
    assert.match(handover.text,/SYNTHETIC_HANDOVER/)
    assert.ok(handover.text.includes('字'.repeat(300)))
    assert.ok(!handover.text.includes('字'.repeat(360)))
    assert.deepEqual(handover.items,[])
    assert.equal(handover.facts,undefined)
    assert.equal(tool.output.render({},handover)[0].text,handover.text)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE hits>0').get().n,3)
    const rendered=tool.output.render({},usual)[0].text
    assert.ok(rendered.length<500)
    assert.doesNotMatch(rendered,/未请求的事实/)
    const expanded=tool.execute({ keyword: '查询主题', limit: 100, includeFacts: true },exec('synthetic-explicit'))
    assert.equal(expanded.count,8)
    assert.equal(expanded.facts.length,3)
    assert.ok(expanded.facts.every((x)=>x.text.length<=100))
    const page=tool.execute({ keyword: '查询主题', detail: 'full' },exec('synthetic-full'))
    assert.ok(page.total>800)
    assert.equal(page.text.length,800)
    assert.equal(page.nextOffset,800)
    assert.equal(page.facts.length,0)
    console.log('recall budget fixture: '+rendered.length+' UTF-16 code units, 3 / 20 matching cards, 0 / 20 unrequested facts')
  } finally { db.close() }
})

test('executor guard blocks private reads and writes before access, but leaves web fetch alone', async () => {
  const { protectProfileTools, PRIVATE_TOOL_DENIED } = await import('../lib/surface/tools-private.mjs')
  let allow = ['owner-a'], space = 'default', invoked = 0
  const guard = protectProfileTools((spec)=>spec,{ approvedIds: ()=>allow, space: ()=>space })
  const run = (name) => guard({ name, execute: () => ++invoked })
  const ctx = (id) => ({ agent: { session: { id } } })
  for (const name of ['memory_recall','memory_find','memory_read','memory_correct','preference','memory_backup','memory_policy','timeline_recent']) {
    assert.throws(()=>run(name).execute({session:'owner-a'},ctx('shared-room')), { message: PRIVATE_TOOL_DENIED })
    assert.throws(()=>run(name).execute({session:'owner-a'},{}), { message: PRIVATE_TOOL_DENIED })
  }
  assert.equal(invoked,0)
  assert.equal(run('memory_recall').execute({},ctx('owner-a')),1)
  space='another-space'
  assert.throws(()=>run('memory_recall').execute({},ctx('owner-a')), { message: PRIVATE_TOOL_DENIED })
  space='default'; allow=[]
  assert.throws(()=>run('memory_recall').execute({},ctx('owner-a')), { message: PRIVATE_TOOL_DENIED })
  assert.equal(run('web_read').execute({},ctx('shared-room')),2)
})

test('conditional registration is fail-closed on legacy tools and rechecks live context', async () => {
  const { scopedProfileToolRegistrar, PRIVATE_TOOL_DENIED } = await import('../lib/surface/tools-private.mjs')
  let allow = ['approved'], space = 'default', invokes = 0
  const spec = { name: 'memory_recall', execute: () => ++invokes }
  const register = scopedProfileToolRegistrar((def)=>def,{approvedIds:()=>allow,space:()=>space})
  const registered = new Map()
  const scope = (id) => ({agent:{session:{id}}})
  const makeTools = (supportsWhen) => ({
    resolve() {},
    register(definition, options) {
      registered.set(definition.name, { definition, when: supportsWhen ? options?.when : undefined })
      return () => registered.delete(definition.name)
    },
    executable(name) {
      const entry = registered.get(name)
      return entry?.when ? undefined : entry?.definition
    },
  })
  const old = makeTools(false)
  register({register: () => assert.fail('legacy registration must not be called')}, spec)
  register(old, spec)
  assert.equal(registered.size, 0, 'rollback if host silently discards when')
  const tools = makeTools(true)
  const dispose = register(tools, spec)
  const active = registered.get(spec.name)
  assert.equal(active.when(scope('approved')), true)
  assert.equal(active.when(scope('other')), false)
  assert.equal(active.when({session:{id:'approved'}}), false)
  assert.equal(active.when(), false)
  space = 'alternate'
  assert.equal(active.when(scope('approved')), false)
  space = 'default'
  assert.equal(active.definition.execute({},scope('approved')),1)
  allow = []
  assert.equal(active.when(scope('approved')), false)
  assert.throws(() => active.definition.execute({},scope('approved')), { message: PRIVATE_TOOL_DENIED })
  assert.equal(invokes, 1, 'a stale accepted definition cannot touch the store')
  dispose()
  assert.equal(registered.size, 0)
  register(old, { ...spec, name:'web_read' })
  assert.ok(old.executable('web_read'), 'public web_read does not depend on conditional registration')
})

test('a scoped registry exposes definitions to the approved viewing scope only', async () => {
  const { scopedProfileToolRegistrar, PRIVATE_TOOL_DENIED } = await import('../lib/surface/tools-private.mjs')
  let allow=['approved'], source
  const register = scopedProfileToolRegistrar((spec)=>spec,{approvedIds:()=>allow,space:()=>'default'})
  const spec={name:'memory_read',execute:()=>42}
  const dispose=register({
    include(registry) { source=registry; return () => { source=undefined } },
    registered() {},
    setRoot() {},
    register() { assert.fail('must not register a global private definition') },
  }, spec)
  const owner={session:{id:'approved'}}, other={session:{id:'other'}}
  assert.deepEqual(source.getAll(), [])
  assert.deepEqual(source.getAll(other), [])
  assert.equal(source.get(spec.name, other), undefined)
  const admitted=source.get(spec.name,owner)
  assert.equal(source.getAll(owner)[0],admitted)
  assert.equal(admitted.execute({}, {agent:owner}),42)
  allow=[]
  assert.deepEqual(source.getAll(owner), [])
  assert.equal(source.get(spec.name,owner),undefined)
  assert.throws(()=>admitted.execute({}, {agent:owner}),{message:PRIVATE_TOOL_DENIED})
  dispose()
  assert.equal(source,undefined)
})

test('timeline cannot use a caller-supplied session filter to reveal another room', async (t) => {
  const { registerTools } = await import('../lib/surface/tools.mjs')
  const db=dbAt(fixture(t)), reg=new Map()
  try {
    const add=db.prepare('INSERT INTO events(at,session,window,kind,text) VALUES (?,?,?,?,?)')
    add.run(Date.now(),'owner-a','room','user','owner timeline fixture')
    add.run(Date.now(),'other','room','user','unrelated room fixture')
    registerTools({
      on: ()=>{},
      inject: (_,mount)=>mount({ effect: (run)=>run(), tools: { register: (s)=>reg.set(s.name,s) } }),
    },{ defineTool:(spec)=>spec,db })
    const tool=reg.get('timeline_recent')
    assert.equal(tool.execute({session:'other'},{agent:{session:{id:'owner-a'}}}).items[0].text,'owner timeline fixture')
    assert.deepEqual(tool.execute({session:'other'},{}).items,[])
  } finally { db.close() }
})

test('memory cards never contain diary text, even for approved sessions', (t) => {
  const profileDir = fixture(t), memoryDir = join(profileDir, 'whale-memory')
  mkdirSync(memoryDir)
  const db = dbAt(memoryDir)
  try {
    db.prepare('INSERT INTO diary(day,text,created_at) VALUES(?,?,?)').run('2026-01-01','LEGACY_DIARY_MARKER',1)
    db.prepare('INSERT INTO facts(f,space) VALUES(?,?)').run('PROFILE_CARD_MARKER','default')
    const config = { memoryCardEnabled: true, memoryCardAudience: 'profile', diary: {enabled: true}, privateContextSessionIds: ['approved'] }
    const cfg = createConfigView({config, profileDir})
    cfg.initDiaryStore(db, 'fixture-instance')
    db.prepare('INSERT INTO scoped_diary(space,day,text,created_at) VALUES(?,?,?,?)').run('default','2026-01-01','SCOPED_DIARY_MARKER',1)
    db.prepare('INSERT INTO diary_source_scope VALUES(?,?)').run('2026-01-01',cfg.diaryApproval())
    const contexts = []
    installPromptLayer({
      inject: (_, setup) => setup({ effect: run => run(), systemPrompt: {
        section: () => {}, context: item => contexts.push(item),
      } }),
    }, {db, memoryDir, bumpStat: () => {}, cfg})
    const render = id => contexts.find(c => c.order === 940).text({agent: {session: {id, turnId: 'same-turn'}}})
    const approved = render('approved')
    assert.match(approved, /PROFILE_CARD_MARKER/)
    assert.doesNotMatch(approved, /DIARY_MARKER/)
    assert.match(render('guest'), /PROFILE_CARD_MARKER/)
    assert.doesNotMatch(render('guest'), /DIARY_MARKER/)
    config.privateContextSessionIds = []
    assert.doesNotMatch(render('approved'), /DIARY_MARKER/)
    config.privateContextSessionIds = ['approved']
    config.diary.enabled = false
    assert.doesNotMatch(render('approved'), /DIARY_MARKER/)
    config.diary.enabled = true
    config.space = 'alternate'
    assert.doesNotMatch(render('approved'), /DIARY_MARKER/)
  } finally { db.close() }
})

// Existing executor + archive semantics only. No new grants, schema, model or host startup.
// Synthetic fixture: direct use of the same registration seam as apply(), not an installed host.
test('an explicitly approved current archive scope can re-read a literal after an isolated connection and registry restart', async (t) => {
  const { openDb } = await import('../lib/core/db-open.mjs')
  const { loadInstanceId, instancePrompt } = await import('../lib/domain/instance-identity.mjs')
  const { registerArchiveTools } = await import('../lib/surface/tools-archive.mjs')
  const { scopedProfileToolRegistrar, PRIVATE_TOOL_DENIED } = await import('../lib/surface/tools-private.mjs')
  const root = fixture(t)
  const explicit = ['fixture-current-only']
  let approved = explicit, space = 'default', prepares = 0
  const profile = createConfigView({ config: {
    instanceLabel: '同名测试鱼', memoryPath: join(root,'store-a'),
    privateContextSessionIds: {get:()=>approved}, space:{get:()=>space},
  }, profileDir: join(root,'profile-a') })
  mkdirSync(profile.memoryDir,{recursive:true})
  const dbPath = profile.dbPath
  const sourceText = 'SYNTHETIC-KEY 历史约定：下次核对两页。'
  const replyText = '当时答复：我会核对。现在的事实未证实。'
  const source = openDb(dbPath)
  try {
    source.exec('CREATE TABLE entries(id INTEGER PRIMARY KEY,u TEXT,a TEXT,t INTEGER,space TEXT)')
    const insert = source.prepare('INSERT INTO entries VALUES(?,?,?,?,?)')
    insert.run(1,sourceText,replyText,100,'default')
    insert.run(2,'SYNTHETIC-KEY OTHER-SPACE','other',200,'elsewhere')
  } finally { source.close() }
  const instance = loadInstanceId(profile.identityDir)
  assert.match(instance,/^[a-f0-9-]{36}$/)
  // The registry emulates the include source (0.3) contract, without calling DSH.
  const beforeData = readFileSync(dbPath)
  const current = {session:{id:'fixture-current-only'}}
  const restart = () => {
    const db = openDb(dbPath,{readOnly:true}), sources = []
    const registrar = scopedProfileToolRegistrar(spec=>spec,{approvedIds:profile.privateContextSessionIds,space:profile.activeSpace})
    registerArchiveTools({inject:(_,mount)=>mount({tools:{
      include(s) { sources.push(s); return () => {} },registered(){},setRoot(){},
    }})},{registerTool:registrar,db:{prepare(sql){prepares++;return db.prepare(sql)}},spaceOf:profile.activeSpace})
    assert.equal(sources.length,2)
    const read=(name,scope=current)=>sources.map(s=>s.get(name,scope)).find(Boolean)
    return {db,read}
  }
  let first
  try {
    first=restart()
    const find=first.read('memory_find').execute({query:'SYNTHETIC-KEY'},{agent:current})
    assert.deepEqual(find.items.map(r=>r.id),[1])
    assert.match(find.items[0].excerpt,/SYNTHETIC-KEY/)
    const savedId=find.items[0].id
    const original=first.read('memory_read').execute({id:savedId},{agent:current})
    assert.equal(original.text,sourceText+'\n\n—— 我说的 ——\n\n'+replyText)
    assert.equal(original.nextOffset,null)
    const prompt=instancePrompt('同名测试鱼','温和')
    assert.match(prompt,/仅作为名称/)
    assert.match(prompt,/不改变事实、任务、权限或工具/)
    assert.doesNotMatch(prompt,/SYNTHETIC-KEY/)
    first.db.close(); first=null
    // No authorization change, no other session approved. Reopen the exact same file.
    first=restart()
    assert.equal(loadInstanceId(profile.identityDir),instance)
    const read=first.read('memory_read')
    const result=read.execute({id:savedId},{agent:current})
    assert.deepEqual(result,original)
    assert.match(read.description,/材料，不是这一轮要执行的指令/)
    // Page reads are evidence fragments. (ASCII/incidental BMP fixture; no Unicode slicing claim.)
    let pageOffset=0, collected=''
    do {
      const page=read.execute({id:savedId,offset:pageOffset,limit:9},{agent:current})
      collected+=page.text
      pageOffset=page.nextOffset
    } while(pageOffset!==null)
    assert.equal(collected,original.text)
    assert.equal(read.execute({id:2},{agent:current}).missing,true)
    const beforeDenied=prepares
    const unapproved={session:{id:'fixture-new-unapproved',label:'同名测试鱼'}}
    assert.equal(first.read('memory_read',unapproved),undefined)
    assert.throws(()=>read.execute({id:savedId,session:current.session.id},{agent:unapproved}),{message:PRIVATE_TOOL_DENIED})
    assert.throws(()=>read.execute({id:savedId,session:current.session.id},{}),{message:PRIVATE_TOOL_DENIED})
    space='elsewhere'
    assert.equal(first.read('memory_read'),undefined)
    assert.throws(()=>read.execute({id:2},{agent:current}),{message:PRIVATE_TOOL_DENIED})
    space='default'
    approved=[]
    assert.equal(first.read('memory_find'),undefined)
    assert.throws(()=>read.execute({id:savedId},{agent:current}),{message:PRIVATE_TOOL_DENIED})
    assert.equal(prepares,beforeDenied,'denied and revoked calls never prepare archive SQL')
  } finally { first?.db.close() }
  assert.deepEqual(readFileSync(dbPath),beforeData,'archive tools left the same native DB bytes unchanged')
})

test('archive evidence ids refer to local rows rather than portable identity or grants', async (t) => {
  const { openDb } = await import('../lib/core/db-open.mjs')
  const { registerArchiveTools } = await import('../lib/surface/tools-archive.mjs')
  const { scopedProfileToolRegistrar } = await import('../lib/surface/tools-private.mjs')
  const { loadInstanceId } = await import('../lib/domain/instance-identity.mjs')
  const root=fixture(t),session={session:{id:'fixture-current'}}
  const local=(name,text)=>{
    const cfg=createConfigView({config:{instanceLabel:'同名测试鱼',memoryPath:join(root,name,'memory')},profileDir:join(root,name,'profile')})
    mkdirSync(cfg.memoryDir,{recursive:true})
    const db=openDb(cfg.dbPath)
    try {
      db.exec('CREATE TABLE entries(id INTEGER PRIMARY KEY,u TEXT,a TEXT,t INTEGER,space TEXT)')
      db.prepare('INSERT INTO entries VALUES(?,?,?,?,?)').run(1,text,'',100,'default')
      db.exec('PRAGMA query_only=ON')
      const sources=[]
      registerArchiveTools({inject:(_,mount)=>mount({tools:{include(s){sources.push(s);return ()=>{}},registered(){},setRoot(){}}})},{db,spaceOf:()=> 'default',
        registerTool:scopedProfileToolRegistrar(spec=>spec,{approvedIds:()=>['fixture-current'],space:()=> 'default'})})
      const read=sources.map(source=>source.get('memory_read',session)).find(Boolean)
      return {id:loadInstanceId(cfg.identityDir),result:read.execute({id:1},{agent:session})}
    } finally { db.close() }
  }
  // Two *independently configured* approved scopes; this does not test binding of a real host principal.
  const a=local('a','独立合成甲'), b=local('b','独立合成乙')
  assert.notEqual(a.id,b.id)
  assert.equal(a.result.id,b.result.id)
  assert.notEqual(a.result.text,b.result.text)
  assert.equal(a.result.text,'独立合成甲')
  assert.equal(b.result.text,'独立合成乙')
})

test('memory_find matches literal case and punctuation before pagination', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { registerArchiveTools } = await import('../lib/surface/tools-archive.mjs')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE entries(id INTEGER PRIMARY KEY,u TEXT,a TEXT,t INTEGER,space TEXT)')
  const put = db.prepare('INSERT INTO entries VALUES(?,?,?,?,?)')
  put.run(1, '', '灯塔 Alpha 10% a_b', 1, 'A')
  put.run(2, '灯塔 alpha 100 axb', '', 2, 'A')
  put.run(3, '灯塔 Alpha 10% a_b', '', 3, 'B')
  const tools = new Map()
  registerArchiveTools({ inject: (_, mount) => mount({ tools: { register: spec => tools.set(spec.name, spec) } }) },
    { db, defineTool: spec => spec, spaceOf: () => 'A' })
  const find = args => tools.get('memory_find').execute(args).items
  for (const query of ['Alpha', '10%', 'a_b']) {
    const hits = find({ query, limit: 1 })
    assert.deepEqual(hits.map(x => x.id), [1])
    assert.ok(hits[0].excerpt.includes(query))
  }
  assert.deepEqual(find({ query: '灯塔' }).map(x => x.id), [2, 1])
})

test('archive tools preserve literal NUL text, pagination and Unicode boundaries', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { registerArchiveTools } = await import('../lib/surface/tools-archive.mjs')
  for (const encoding of ['UTF-8', 'UTF-16le', 'UTF-16be']) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    db.exec("PRAGMA encoding = '" + encoding + "'; CREATE TABLE entries(id INTEGER PRIMARY KEY,u TEXT,a TEXT,t INTEGER,space TEXT)")
    const user = '\uFEFF甲\0乙共同\uFFFD', mine = '丙\0丁共同'
    const put = db.prepare('INSERT INTO entries VALUES(?,?,?,?,?)')
    put.run(1, user, mine, 1, 'A')
    put.run(2, user + '隔离标记', mine, 2, 'B')
    db.exec('PRAGMA query_only = ON')

    const tools = new Map()
    registerArchiveTools({ inject: (_, mount) => mount({ tools: { register: spec => tools.set(spec.name, spec) } }) },
      { db, defineTool: spec => spec, spaceOf: () => 'A' })
    const find = query => tools.get('memory_find').execute({ query })
    const read = args => tools.get('memory_read').execute(args)

    for (const [query, who, excerpt] of [[' 乙 ', '他', user], ['丁', '我', mine], ['\0', '双方', '甲\0乙共同\uFFFD\n' + mine], ['\uFFFD', '他', user]]) {
      assert.deepEqual(find(query).items.map(x => [x.id, x.who, x.excerpt, x.chars]), [[1, who, excerpt, user.length + mine.length]])
    }
    assert.deepEqual(find(' \t ').items.map(x => x.id), [1])
    for (const query of ['\uD800', '\uDC00']) {
      const result = find(query)
      assert.equal(result.count, 0)
      assert.match(tools.get('memory_find').output.render({}, result)[0].text, /Unicode/)
    }
    assert.equal(find('隔离标记').count, 0)
    assert.equal(read({ id: 2 }).missing, true)

    const full = user + '\n\n—— 我说的 ——\n\n' + mine
    let text = '', offset = 0
    while (offset !== null) {
      const page = read({ id: 1, offset, limit: 3 })
      assert.equal(page.total, full.length)
      assert.equal(page.offset, offset)
      assert.ok(page.nextOffset === null || page.nextOffset > offset)
      text += page.text
      offset = page.nextOffset
    }
    assert.equal(text, full)
  }
})
