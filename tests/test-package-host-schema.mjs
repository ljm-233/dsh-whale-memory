import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('linked installs declare the host schema peer and standalone imports tolerate its absence', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const peer = '@deepseek-ai/schemastery'
  assert.equal(pkg.peerDependencies?.[peer], '*')
  assert.equal(pkg.peerDependenciesMeta?.[peer]?.optional, true)
  assert.equal(pkg.dependencies?.[peer], undefined)
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { registerHooks } from 'node:module'
    registerHooks({ resolve(name, context, next) {
      if (name === '${peer}') throw new Error('missing optional peer')
      return next(name, context)
    } })
    const plugin = await import('./lib/index.mjs')
    assert.equal(typeof plugin.apply, 'function')
    assert.equal(plugin.Config, undefined)
  `], { cwd: fileURLToPath(new URL('../', import.meta.url)) })
})
