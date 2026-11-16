/**
 * 工作台注入（2026-11-16）。
 * 钉两件事：train/STATE.md 在 → 每轮能读到；不在 → 返回空串，不抛错、不塞半句。
 */
const { DatabaseSync } = await import('node:sqlite')
const { createCardSources } = await import('../lib/domain/recall-assoc.mjs')
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
const { join } = await import('node:path')
const { tmpdir } = await import('node:os')

let pass = 0, fail = 0
const ok = (name, cond) => { if (cond) { pass++; console.log('  OK  ' + name) } else { fail++; console.log('  FAIL ' + name) } }

const mk = (dir) => createCardSources({
  db: new DatabaseSync(':memory:'), memoryDir: dir, space: () => 'default',
  recentPairs: () => [], recallMax: 5, scorer: () => 0,
})

// 真实路径是 <memory根>/train/STATE.md，而 :memory: 库返回 memoryDir 后还要取上一级，
// 所以把 memoryDir 指到 <root>/db，文件放 <root>/train/。
const root = mkdtempSync(join(tmpdir(), 'bench-'))
mkdirSync(join(root, 'train'), { recursive: true })
mkdirSync(join(root, 'db'), { recursive: true })

const empty = mk(join(root, 'db')).readWorkbench()
ok('没有 STATE.md 时返回空串', empty === '')

writeFileSync(join(root, 'train', 'STATE.md'), '# 标题会被剥掉\n**当前任务**：测试\n')
const got = mk(join(root, 'db')).readWorkbench()
ok('有文件时读得到正文', got.includes('当前任务'))
ok('标题行被剥掉', !got.startsWith('#'))
ok('长度受 clamp 限制', got.length <= 700)

rmSync(root, { recursive: true, force: true })
console.log(`\n通过 ${pass}，失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
