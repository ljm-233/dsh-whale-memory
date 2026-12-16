import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

function fixtureEnv(home, dshHome) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (['HOME', 'USERPROFILE', 'DSH_HOME', 'NODE_OPTIONS'].includes(key.toUpperCase())) delete env[key]
  }
  env.HOME = home
  env.USERPROFILE = home
  if (dshHome !== undefined) env.DSH_HOME = dshHome
  return env
}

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
      env: fixtureEnv(home), encoding: 'utf8',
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

test('local installer and standalone verifier select the same profile', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'whale-profile-selection-'))
  try {
    const manifest = '{"dsh":{"profile":{"bundles":[]}}}\n'
    const home = join(root, 'home')
    const dshHome = join(root, 'alternate DSH home')
    const homeProfile = join(home, '.dsh', 'profiles', 'web')
    const overrideProfile = join(dshHome, 'profiles', 'web')
    const bundleName = 'dsh-whale-memory'

    for (const dir of ['scripts', 'lib']) mkdirSync(join(root, dir))
    for (const path of ['scripts/install-local.mjs', 'scripts/verify-install.mjs', 'lib/dump-config.mjs']) {
      copyFileSync(new URL('../' + path, import.meta.url), join(root, path))
    }
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: bundleName }))
    for (const profile of [homeProfile, overrideProfile]) {
      const bundle = join(profile, 'node_modules', bundleName)
      mkdirSync(bundle, { recursive: true })
      writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: bundleName, version: '0.0.0' }))
      writeFileSync(join(profile, 'package.json'), manifest)
    }

    const run = (script, dsh, ...args) => {
      const result = spawnSync(process.execPath, [join(root, 'scripts', script), ...args], {
        cwd: root, env: fixtureEnv(home, dsh), encoding: 'utf8', timeout: 30_000,
      })
      if (result.error) throw result.error
      return result
    }
    const install = (dsh, ...args) => {
      const result = run('install-local.mjs', dsh, ...args)
      assert.equal(result.status, 0, result.stdout + result.stderr)
    }
    const verify = (dsh, profile, status, skipped, ...args) => {
      const result = run('verify-install.mjs', dsh, '--json', ...args)
      assert.equal(result.status, status, result.stdout + result.stderr)
      const report = JSON.parse(result.stdout)
      assert.equal(report.profile, profile)
      assert.equal(report.skipped, skipped)
      assert.equal(report.ok, status === 0)
    }

    await t.test('trimmed DSH_HOME selects the installed copy, not a stale HOME copy', () => {
      const override = `  ${dshHome} \t`
      install(override)
      verify(override, overrideProfile, 0, false)
    })
    await t.test('an explicit profile takes precedence over DSH_HOME for both commands', () => {
      verify(dshHome, homeProfile, 1, false, '--profile', homeProfile)
      install(dshHome, '--profile', homeProfile)
      verify(dshHome, homeProfile, 0, false, '--profile', homeProfile)
    })
    await t.test('unset or whitespace DSH_HOME falls back to the temporary HOME', () => {
      for (const dsh of [undefined, '  \t ']) {
        const bundleManifest = join(homeProfile, 'node_modules', bundleName, 'package.json')
        writeFileSync(bundleManifest, JSON.stringify({ name: bundleName, version: '0.0.0' }))
        install(dsh)
        verify(dsh, homeProfile, 0, false)
      }
    })
    await t.test('a missing selected profile still reports SKIP without using another copy', () => {
      const missingDshHome = join(root, 'missing')
      verify(missingDshHome, join(missingDshHome, 'profiles', 'web'), 0, true)
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('standalone verifier runs through a directory alias but stays inert on import', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'whale-verify-entry-'))
  try {
    const real = join(root, 'source')
    const alias = join(root, 'source alias')
    const profile = join(root, 'selected profile')
    const entry = join(alias, 'scripts', 'verify-install.mjs')
    mkdirSync(join(real, 'scripts'), { recursive: true })
    copyFileSync(new URL('../scripts/verify-install.mjs', import.meta.url),
      join(real, 'scripts', 'verify-install.mjs'))
    try {
      symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP'].includes(error?.code)) throw error
      t.skip(`Directory aliases unavailable: ${error.code}`)
      return
    }

    const run = (...args) => {
      const result = spawnSync(process.execPath, args, {
        cwd: real, env: fixtureEnv(join(root, 'home')), encoding: 'utf8', timeout: 30_000,
      })
      if (result.error) throw result.error
      assert.equal(result.signal, null)
      return result
    }
    const verify = (status, skipped) => {
      const result = run(entry, '--profile', profile, '--json')
      assert.equal(result.status, status, result.stdout + result.stderr)
      const report = JSON.parse(result.stdout)
      assert.equal(report.profile, profile)
      assert.equal(report.skipped, skipped)
      assert.equal(report.ok, status === 0)
    }

    verify(0, true)
    mkdirSync(profile)
    writeFileSync(join(profile, 'package.json'), '{}')
    verify(1, false)

    const moduleURL = JSON.stringify(pathToFileURL(entry).href)
    const driverCode = `await import(${moduleURL}); console.log('IMPORT_ONLY')`
    const driver = join(real, 'driver.mjs')
    writeFileSync(driver, driverCode)
    for (const args of [[driver], ['--input-type=module', '-e', driverCode, entry]]) {
      const imported = run(...args, '--profile', profile, '--json')
      assert.equal(imported.status, 0, imported.stdout + imported.stderr)
      assert.equal(imported.stdout.trim(), 'IMPORT_ONLY')
      assert.equal(imported.stderr, '')
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
