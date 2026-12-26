import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('the packaged README links to an included settings guide and screenshots', () => {
  const npmCli = process.env.npm_execpath
  assert.ok(npmCli, 'run this test with npm run test:package')
  const root = new URL('../', import.meta.url)
  const [pack] = JSON.parse(execFileSync(process.execPath, [
    npmCli, 'pack', '--dry-run', '--ignore-scripts', '--offline', '--json',
  ], { cwd: fileURLToPath(root), encoding: 'utf8' }))

  const files = new Set(pack.files.map(file => file.path))

  assert.ok(files.has('INSTALL.md'), 'npm pack is missing INSTALL.md')
  const install = readFileSync(new URL('INSTALL.md', root), 'utf8')
  for (const path of ['corpus/README.md', 'proactive/README.md']) {
    assert.ok(install.includes(`](https://github.com/ljm-233/dsh-whale-memory/blob/main/${path})`),
      `INSTALL.md no longer links to the source guide for ${path}`)
    assert.ok(!install.includes(`](${path})`), `INSTALL.md has an unpackaged relative link to ${path}`)
    assert.ok(!files.has(path), `npm pack unexpectedly vendors ${path}`)
  }
  const expectedLinks = [
    ['README.md', 'docs/settings-page.md', 'docs/settings-page.md'],
    ['docs/settings-page.md', 'settings-page/desktop.png', 'docs/settings-page/desktop.png'],
    ['docs/settings-page.md', 'settings-page/mobile.png', 'docs/settings-page/mobile.png'],
  ]
  for (const [source, link, target] of expectedLinks) {
    assert.ok(files.has(source), `npm pack is missing ${source}`)
    assert.ok(readFileSync(new URL(source, root), 'utf8').includes(`](${link})`),
      `${source} no longer links to ${link}`)
    assert.ok(files.has(target), `npm pack is missing ${target}, linked from ${source}`)
  }
})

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
