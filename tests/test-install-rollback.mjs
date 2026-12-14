import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = mkdtempSync(join(tmpdir(), '鲸鱼 安装回退-'))
try {
  const home = join(root, '环境')
  const profile = join(home, 'profiles', '测试 配置')
  const manifest = join(profile, 'package.json')
  const memory = join(profile, '记忆', 'memory.db')
  const names = ['dsh-whale-memory', 'dsh-group-corpus', 'dsh-proactive-message']
  const installed = name => join(profile, 'node_modules', name)
  const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: home }
  delete env.NODE_OPTIONS
  const run = args => {
    const result = spawnSync(process.execPath, args, { env, cwd: root, encoding: 'utf8', timeout: 60_000 })
    if (result.error) throw result.error
    assert.equal(result.signal, null)
    return result
  }
  const installer = fileURLToPath(new URL('../scripts/install-local.mjs', import.meta.url))
  const install = (...options) => run([...options, installer, '--profile', profile])
  mkdirSync(join(profile, '记忆'), { recursive: true })
  writeFileSync(manifest, JSON.stringify({ dsh: { profile: { bundles: ['dsh-whale-memory'] } } }) + '\n')
  const baseline = run([installer,'--profile',profile,'--with-companions'])
  assert.equal(baseline.status, 0, baseline.stderr)
  // The initial install is the known-good fixture, not an actual production profile.
  for (const name of names) writeFileSync(join(installed(name), 'known-good.txt'), name)
  const priorManifest = readFileSync(manifest)
  const db = new DatabaseSync(memory)
  try { db.exec("CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('memory-before-upgrade')") }
  finally { db.close() }
  const priorMemory = readFileSync(memory)

  const fault = join(root, '模拟 失败.mjs')
  writeFileSync(fault, `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename, dirname, join } from 'node:path';
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (basename(dirname(src)).startsWith('.whale-stage-') && basename(src) === 'package.json') {
        const marker = join(dirname(dst), 'node_modules', 'dsh-whale-memory', 'known-good.txt');
        if (fs.existsSync(marker)) throw new Error('fault fired before installed package was replaced');
        throw Object.assign(new Error('fixture: manifest replacement denied after package swap'), { code: 'EPERM' });
      }
      return rename(src, dst);
    };
    syncBuiltinESMExports();`)
  const failed = install('--import', pathToFileURL(fault).href)
  assert.equal(failed.status, 1, failed.stdout + failed.stderr)
  assert.match(failed.stderr, /fixture: manifest replacement denied after package swap/)
  assert.match(failed.stderr, /EPERM/)
  assert.doesNotMatch(failed.stderr, /回滚失败/)
  assert.deepEqual(readFileSync(manifest), priorManifest, 'profile manifest changed despite failure')
  for (const name of names) assert.equal(readFileSync(join(installed(name), 'known-good.txt'), 'utf8'), name)
  assert.deepEqual(readFileSync(memory), priorMemory, 'fixture database bytes changed')
  const reader = new DatabaseSync(memory, { readOnly: true })
  try {
    assert.equal(reader.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(reader.prepare('SELECT value FROM fixture').get().value, 'memory-before-upgrade')
  } finally { reader.close() }

  const entry = pathToFileURL(join(installed(names[0]), 'lib', 'index.mjs')).href
  const load = run(['--input-type=module', '-e',
    `const plugin = await import(${JSON.stringify(entry)}); if (typeof plugin.apply !== 'function') process.exit(1);`])
  assert.equal(load.status, 0, load.stderr)
  assert.ok(!existsSync(join(profile, '.whale-install.lock')))
  assert.ok(!readdirSync(profile).some(name => name.startsWith('.whale-stage-')))
  const retry = install()
  assert.equal(retry.status, 0, retry.stderr)
  assert.ok(!existsSync(join(installed(names[0]), 'known-good.txt')))
  for (const name of names.slice(1)) assert.equal(readFileSync(join(installed(name), 'known-good.txt'), 'utf8'),name)
  assert.deepEqual(readFileSync(memory), priorMemory)
  console.log('INSTALL_ROLLBACK_OK: manifest, installed bundle, SQLite and retry')
} finally {
  rmSync(root, { recursive: true, force: true })
}
