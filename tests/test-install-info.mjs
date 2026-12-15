import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { createInstallInfo } from '../lib/surface/install-info.mjs'

const packageAt = (profile) => join(profile, 'node_modules', 'dsh-whale-memory')
const directoryUrl = (path) => pathToFileURL(join(path, '.fixture')).href.replace(/\.fixture$/, '')

async function withFixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'synthetic-install-info-'))
  try { await run(root) } finally { rmSync(root, { recursive: true, force: true }) }
}

function makePackage(dir) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-whale-memory', version: '0.29.0' }))
}

function check(info, status, root) {
  assert.equal(info.status, status)
  assert.deepEqual(Object.keys(info), ['running', 'status', 'synced'])
  assert.equal(info.synced, status === 'same-location', 'legacy boolean is only a location hint')
  assert.ok(!JSON.stringify(info).includes(root))
}

test('the default module URL resolves the package root, even with another profile present', async () => {
  await withFixture(async root => {
    const active = join(root, 'profile-active')
    const p = packageAt(active)
    makePackage(p)
    makePackage(packageAt(join(root, 'profile-not-active')))
    const surface = join(p, 'lib', 'surface')
    mkdirSync(surface, { recursive: true })
    copyFileSync(fileURLToPath(new URL('../lib/surface/install-info.mjs', import.meta.url)), join(surface, 'install-info.mjs'))
    writeFileSync(join(p, 'lib', 'constants.mjs'), "export const PLUGIN_VERSION = '0.29.0'\n")
    const module = await import(pathToFileURL(join(surface, 'install-info.mjs')))
    check(module.createInstallInfo({ profileDir: active })(), 'same-location', root)
  })
})

test('uses only the supplied profile, not another equally-versioned bundle or a guessed fallback', async () => {
  await withFixture(async root => {
    const a = join(root, 'left')
    const b = join(root, 'right')
    const missing = join(root, 'empty-profile')
    for (const profile of [a, b]) makePackage(packageAt(profile))
    mkdirSync(missing)
    const runningPackageUrl = directoryUrl(packageAt(a))
    check(createInstallInfo({ profileDir: b, runningPackageUrl })(), 'different-location', root)
    check(createInstallInfo({ profileDir: missing, runningPackageUrl })(), 'no-install', root)
    check(createInstallInfo({ profileDir: 'relative-profile', runningPackageUrl })(), 'profile-unavailable', root)
    check(createInstallInfo({ runningPackageUrl })(), 'profile-unavailable', root)
    check(createInstallInfo({ profileDir: join(root, 'unavailable-root'), runningPackageUrl })(), 'unverified', root)
  })
})

test('a bundle symlink/junction to the running package is the same location', async () => {
  await withFixture(async root => {
    const active = join(root, 'profile-link')
    const source = join(root, 'source')
    makePackage(source)
    mkdirSync(join(active, 'node_modules'), { recursive: true })
    symlinkSync(source, packageAt(active), process.platform === 'win32' ? 'junction' : 'dir')
    check(createInstallInfo({ profileDir: active, runningPackageUrl: directoryUrl(source) })(), 'same-location', root)
  })
})
