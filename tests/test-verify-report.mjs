import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import test from 'node:test'

const script = new URL('../scripts/verify-endpoints.mjs', import.meta.url)
function run(file, args, env = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, WHALE_VERIFY_COOKIE: '', WHALE_DSH_BIN: '', npm_execpath: '', ...env }
    delete childEnv.NODE_TEST_CONTEXT
    const p = spawn(file, args, { env: childEnv })
    let text = ''
    p.stdout.on('data', b => { text += b })
    p.stderr.on('data', b => { text += b })
    p.once('error', reject)
    p.once('close', code => resolve({ code, text }))
  })
}

const success = {
  status: { pluginVersion: '0.29.0', dbPath: 'private-path-canary' },
  selfcheck: { ok: true }, mood: { days: [], recent: [] },
}
async function withServer(handler, check) {
  const server = createServer(handler)
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try { await check(String(server.address().port)) }
  finally { await new Promise(resolve => server.close(resolve)) }
}
function reply(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
}

test('help and invalid arguments do not read configuration or contact endpoints', async () => {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  const execute = new AsyncFunction('process', 'fetch', 'AbortSignal', 'console', readFileSync(script, 'utf8'))
  const unknown = 'fixture-argument-do-not-echo'
  for (const [args, expected] of [[[], 0], [['--help'], 0], [['-h'], 0], [[unknown], 1], [['--help', unknown], 1]]) {
    const reads = []
    const requests = []
    const output = []
    const env = new Proxy({}, { get: (_, key) => { reads.push(key); return undefined } })
    const process = { argv: ['node', fileURLToPath(script), ...args], env, exitCode: 0 }
    const fetch = async url => {
      const endpoint = new URL(url).pathname.split('/').at(-1)
      requests.push(endpoint)
      return { status: 200, headers: { get: () => 'application/json' }, json: async () => success[endpoint] }
    }
    const capture = line => output.push(line)
    await execute(process, fetch, { timeout: () => ({}) }, { log: capture, error: capture })
    const text = output.join('\n')
    if (args.length === 0) {
      assert.deepEqual(reads, ['WHALE_VERIFY_PORT', 'WHALE_VERIFY_COOKIE'])
      assert.deepEqual(requests, ['status', 'selfcheck', 'mood'])
      assert.match(text, /运行中的插件已响应/)
    } else {
      assert.deepEqual(reads, [], args.join(' '))
      assert.deepEqual(requests, [], args.join(' '))
      assert.match(text, /用法：node scripts\/verify-endpoints\.mjs/)
      assert.equal(text.includes('不支持的参数'), expected === 1)
      assert.ok(!text.includes(unknown))
    }
    assert.equal(process.exitCode, expected)
  }
})

test('probes distinguish anonymous from authenticated 401 and keep secrets out of output', async () => {
  await withServer((req, res) => {
    if (req.headers.cookie !== 'session=private-cookie-canary') return reply(res, 401, { error: 'private-body-canary' })
    reply(res, 200, success[req.url.split('/').at(-1)])
  }, async port => {
    const env = { WHALE_VERIFY_PORT: port }
    const blocked = await run(process.execPath, [fileURLToPath(script)], env)
    assert.equal(blocked.code, 2, blocked.text)
    assert.equal((blocked.text.match(/端点功能未验证/g) ?? []).length, 3)
    assert.match(blocked.text, /未由 selfcheck 确认/)
    const wrong = await run(process.execPath, [fileURLToPath(script)], { ...env, WHALE_VERIFY_COOKIE: 'session=wrong' })
    assert.equal(wrong.code, 1, wrong.text)
    assert.match(wrong.text, /已提供凭证，仍未通过鉴权/)
    const allowed = await run(process.execPath, [fileURLToPath(script)], {
      ...env, WHALE_VERIFY_COOKIE: 'session=private-cookie-canary',
    })
    assert.equal(allowed.code, 0, allowed.text)
    assert.match(allowed.text, /运行中的插件已响应/)
    for (const { text } of [blocked, wrong, allowed]) assert.doesNotMatch(text, /private-.*-canary|session=wrong/)
  })
})

test('404, 500, bad payloads and connection errors are real failures', async () => {
  await withServer((req, res) => {
    if (req.url.endsWith('/status')) return reply(res, 404, {})
    if (req.url.endsWith('/mood')) return reply(res, 500, {})
    reply(res, 200, { ok: false })
  }, async port => {
    const r = await run(process.execPath, [fileURLToPath(script)], { WHALE_VERIFY_PORT: port })
    assert.equal(r.code, 1, r.text)
    assert.match(r.text, /404，端点未找到/)
    assert.match(r.text, /500，非预期/)
    assert.match(r.text, /200，但响应不符合预期/)
  })
  let port
  await withServer((_req, _res) => {}, n => { port = n })
  const down = await run(process.execPath, [fileURLToPath(script)], { WHALE_VERIFY_PORT: port })
  assert.equal(down.code, 1, down.text)
  assert.match(down.text, /连接或读取失败/)
})

test('verify.sh reports missing DSH explicitly and still fails when configured tests fail',
  { skip: process.platform === 'win32' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'whale-verify-report-'))
    try {
      for (const dir of ['scripts', 'lib', 'tests']) mkdirSync(join(root, dir))
      const verify = join(root, 'scripts', 'verify.sh')
      copyFileSync(new URL('../scripts/verify.sh', import.meta.url), verify)
      copyFileSync(script, join(root, 'scripts', 'verify-endpoints.mjs'))
      writeFileSync(join(root, 'lib', 'index.mjs'), 'export {}\n')
      writeFileSync(join(root, 'tests', 'test-unit.mjs'), '')
      for (const name of ['host', 'turn-durability', 'web-compaction-handover', 'web-diary-revocation']) {
        writeFileSync(join(root, 'tests', 'test-dsh-' + name + '.mjs'), "console.error('private-test-stderr-canary'); process.exit(1)\n")
      }
      await withServer((req, res) => reply(res, 200, success[req.url.split('/').at(-1)]), async port => {
        const env = { WHALE_VERIFY_PORT: port }
        const missing = await run('bash', [verify], env)
        assert.equal(missing.code, 2, missing.text)
        assert.match(missing.text, /1 通过 \/ 0 失败 \/ 4 未运行/)
        assert.match(missing.text, /SKIP test-dsh-web-diary-revocation\.mjs/)
        assert.doesNotMatch(missing.text, /所有检查通过|Playwright/)
        const configured = await run('bash', [verify], { ...env, WHALE_DSH_BIN: '/synthetic' })
        assert.equal(configured.code, 1, configured.text)
        assert.match(configured.text, /1 通过 \/ 4 失败 \/ 0 未运行/)
        assert.match(configured.text, /FAIL test-dsh-web-diary-revocation\.mjs/)
        assert.equal((configured.text.match(/Playwright、Chromium 和 NODE_PATH/g) ?? []).length, 2)
        assert.doesNotMatch(configured.text, /private-test-stderr-canary/)
        writeFileSync(join(root, 'tests', 'test-unit.mjs'), 'process.exit(1)\n')
        const mixed = await run('bash', [verify], env)
        assert.equal(mixed.code, 1, mixed.text)
        assert.match(mixed.text, /0 通过 \/ 1 失败 \/ 4 未运行/)
      })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

test('verify.sh starts the package check with npm and does not mask a missing packaged asset',
  { skip: process.platform === 'win32' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'whale-verify-npm-'))
    try {
      for (const dir of ['scripts', 'lib', 'tests', 'docs/settings-page']) mkdirSync(join(root, dir), { recursive: true })
      const verify = join(root, 'scripts', 'verify.sh')
      copyFileSync(new URL('../scripts/verify.sh', import.meta.url), verify)
      copyFileSync(script, join(root, 'scripts', 'verify-endpoints.mjs'))
      copyFileSync(new URL('./test-package-settings-guide.mjs', import.meta.url),
        join(root, 'tests', 'test-package-settings-guide.mjs'))
      writeFileSync(join(root, 'lib', 'index.mjs'), 'export {}\n')
      writeFileSync(join(root, 'package.json'), JSON.stringify({
        name: 'synthetic-whale-verify', version: '1.0.0',
        files: ['INSTALL.md', 'docs/settings-page.md', 'docs/settings-page/desktop.png', 'docs/settings-page/mobile.png'],
        scripts: { 'test:package': 'node --test tests/test-package-settings-guide.mjs' },
      }))
      writeFileSync(join(root, 'README.md'), '[设置](docs/settings-page.md)\n')
      writeFileSync(join(root, 'INSTALL.md'),
        '[群语料](https://github.com/ljm-233/dsh-whale-memory/blob/main/corpus/README.md)\n' +
        '[主动消息](https://github.com/ljm-233/dsh-whale-memory/blob/main/proactive/README.md)\n')
      writeFileSync(join(root, 'docs/settings-page.md'), '![桌面](settings-page/desktop.png)\n![手机](settings-page/mobile.png)\n')
      for (const filename of ['desktop.png', 'mobile.png']) writeFileSync(join(root, 'docs/settings-page', filename), 'synthetic')
      await withServer((req, res) => reply(res, 200, success[req.url.split('/').at(-1)]), async port => {
        const env = { WHALE_VERIFY_PORT: port, npm_config_cache: join(root, '.npm-cache') }
        const good = await run('bash', [verify], env)
        assert.equal(good.code, 0, good.text)
        assert.match(good.text, /1 通过 \/ 0 失败 \/ 0 未运行/)
        rmSync(join(root, 'docs/settings-page/mobile.png'))
        const broken = await run('bash', [verify], env)
        assert.equal(broken.code, 1, broken.text)
        assert.match(broken.text, /FAIL test-package-settings-guide\.mjs/)
      })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
