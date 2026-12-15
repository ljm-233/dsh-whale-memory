import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

test('check-all distinguishes missing, matching and mismatched local installations', () => {
  const root = mkdtempSync(join(tmpdir(), 'whale-check-all-'))
  try {
    const file = (path, content) => {
      const full = join(root, path)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
    }
    const tests = ['selfcheck', 'routes', 'client', 'graph-layout', 'layer-config',
      'mood', 'axes', 'brain', 'speaker', 'people', 'new-modules']
    for (const path of [
      ...tests.map(name => 'tests/test-' + name + '.mjs'),
      'lib/index.mjs', 'scripts/lint-undefined.mjs', 'scripts/sync-shared.mjs',
      'corpus/test-selfcheck.mjs', 'corpus/test-tool.mjs', 'proactive/test-selfcheck.mjs',
    ]) file(path, '')
    for (const path of ['scripts/check-all.mjs', 'scripts/verify-install.mjs']) {
      copyFileSync(new URL('../' + path, import.meta.url), join(root, path))
    }
    const home = join(root, 'synthetic-home')
    const run = () => spawnSync(process.execPath, [join(root, 'scripts/check-all.mjs')], {
      env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8',
    })
    const without = run()
    assert.equal(without.status, 0, without.stderr)
    assert.match(without.stdout, /SKIP 安装副本一致/)
    assert.match(without.stdout, /1 项未验证/)
    assert.doesNotMatch(without.stdout, /全部通过/)

    const prefix = 'synthetic-home/.dsh/profiles/web/'
    file(prefix + 'package.json', '{}')
    const missing = run()
    assert.equal(missing.status, 1)
    assert.match(missing.stdout, /FAIL 安装副本一致/)

    for (const path of ['lib/index.mjs', 'scripts/check-all.mjs', 'scripts/verify-install.mjs',
      'scripts/lint-undefined.mjs', 'scripts/sync-shared.mjs']) {
      const full = join(root, prefix, 'node_modules/dsh-whale-memory', path)
      mkdirSync(dirname(full), { recursive: true })
      copyFileSync(join(root, path), full)
    }
    const match = run()
    assert.equal(match.status, 0, match.stdout + match.stderr)
    assert.match(match.stdout, /OK +安装副本一致/)
    assert.match(match.stdout, /全部通过/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
