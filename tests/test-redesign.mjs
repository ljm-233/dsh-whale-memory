import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    { status: 'repository', root: nested, tracked: 'yes' })
  assert.equal((await inspectGitWorkspace(root, 'body/native3/scratch.cpp')).tracked, 'no')
  writeFileSync(join(base, 'outside.txt'), 'fixture')
  symlinkSync(join(base, 'outside.txt'), join(root, 'link.txt'))
  assert.equal((await inspectGitWorkspace(root, 'link.txt')).status, 'outside-workspace')
})

test('installer leaves invalid profiles intact and stages all three packages in a valid fixture', (t) => {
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
  const interrupted = install('--import', injector)
  assert.notEqual(interrupted.status, 0)
  assert.match(interrupted.stderr, /injected manifest swap failure/)
  assert.equal(readFileSync(join(installed, 'marker'), 'utf8'), 'old package fixture')
  assert.deepEqual(JSON.parse(readFileSync(packagePath)).dsh.profile.bundles, ['unrelated'])
  const result = install()
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(JSON.parse(readFileSync(packagePath)).dsh.profile.bundles,
    ['unrelated', 'dsh-whale-memory', 'dsh-group-corpus', 'dsh-proactive-message'])
})
