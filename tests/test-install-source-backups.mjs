import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), '鲸鱼 安装备份-'))
try {
  const source = join(tmp, '源码')
  const profile = join(tmp, '本地 配置')
  mkdirSync(source)
  mkdirSync(profile)
  for (const dir of ['lib', 'scripts']) cpSync(join(repo, dir), join(source, dir), { recursive: true })
  for (const name of ['package.json', 'client.js', 'cordis.patch.yml']) cpSync(join(repo, name), join(source, name))
  writeFileSync(join(profile, 'package.json'), '{"dsh":{"profile":{"bundles":[]}}}\n')
  const omitted = ['lib/root.mjs.bak', 'lib/core/nested.mjs.bak-1', 'lib/core/other.mjs.bak.1', 'lib/core/snapshot.bak-1/data.txt']
  const kept = 'lib/core/backup-utils.mjs'
  for (const name of [...omitted, kept]) {
    const dest = join(source, name)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, name + '\n')
  }
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, DSH_HOME: tmp }
  delete env.NODE_OPTIONS
  const run = script => {
    const args = [join(source, 'scripts', script), '--profile', profile]
    const result = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 60_000 })
    if (result.error) throw result.error
    assert.equal(result.status, 0, result.stdout + result.stderr)
  }
  run('install-local.mjs')
  const installed = join(profile, 'node_modules', 'dsh-whale-memory')
  for (const name of omitted) {
    assert.ok(existsSync(join(source, name)), `installer changed source: ${name}`)
    assert.ok(!existsSync(join(installed, name)), `backup copied: ${name}`)
  }
  assert.equal(readFileSync(join(installed, kept), 'utf8'), kept + '\n')
  run('verify-install.mjs')
  console.log('INSTALL_SOURCE_BACKUPS_OK: backups ignored, normal files installed and verified')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
