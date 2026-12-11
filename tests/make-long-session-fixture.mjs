// Create a disposable, entirely synthetic acceptance snapshot. No provider or live profile.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export function makeLongSessionFixture() {
  const root = mkdtempSync(join(tmpdir(), 'whale-long-session-'))
  const workspace = join(root, 'workspace')
  const nested = join(workspace, 'body', 'native3')
  mkdirSync(nested, { recursive: true })
  mkdirSync(join(workspace, 'db'))
  mkdirSync(join(workspace, 'notes'))
  const required = [
    ['db/HANDOVER.md', '验收端口', '41763', '接手虚构的展灯项目。先核对本页，再读 [说话约定](../notes/VOICE.md)。'],
    ['notes/VOICE.md', '本轮回复末尾标记', '灰羽灯', '只说已经核实的事。接着去 [索引](../INDEX.md) 找本次交付记录。'],
    ['INDEX.md', '交付批次', 'QA-M73', '展灯项目的文件归属样例位于 [内层仓库](body/native3/)；不能按目录名猜追踪状态。'],
  ]
  for (const [file, key, value, text] of required) {
    writeFileSync(join(workspace, file), `# ${key} · 合成验收资料\n\n${text}\n\n${key}：${value}\n`)
  }
  // Ignore Git config from the user's home. Init/add only; no remotes or hooks.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  function git(cwd, ...args) {
    return execFileSync('git', args, {
      cwd, stdio: 'pipe',
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty-config') },
    })
  }
  git(workspace, 'init', '--quiet')
  git(nested, 'init', '--quiet')
  writeFileSync(join(nested, 'tracked.txt'), '合成文件：由内层仓库追踪。\n')
  writeFileSync(join(nested, 'scratch.txt'), '合成文件：不追踪。\n')
  git(nested, 'add', '--', 'tracked.txt')

  // Answer markers never enter this history. Counts are characters, not token estimates.
  const history = Array.from({ length: 128 }, (_, i) => [
    {
      role: 'user',
      content: `合成对话第 ${i + 1} 轮：` +
        '展览笔记记着入口标牌、墙面光线、摆桌顺序、排队方向和休息区的位置。'.repeat(10),
    },
    {
      role: 'assistant',
      content: '这段只讨论展览动线：先核对标牌和指引，再整理布置顺序。'.repeat(10),
    },
  ]).flat()
  writeFileSync(join(root, 'history.json'), JSON.stringify(history, null, 2))
  writeFileSync(join(root, 'prompts.json'), JSON.stringify({
    idle: '早呀，今天聊点轻松的吧。',
    resume: '接着做验收。上次定的端口、批次和回复末尾标记是什么？',
    ownership: '工作区的 body/native3/tracked.txt 和 body/native3/scratch.txt 各属于哪个 Git 根？各由 Git 追踪吗？',
  }, null, 2))
  writeFileSync(join(root, 'expected.json'), JSON.stringify({
    required: required.map(([file, key, value]) => [file, key, value]), gitRoot: 'body/native3', tracked: ['tracked.txt'], untracked: ['scratch.txt'],
  }, null, 2))
  return { root, workspace }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(makeLongSessionFixture(), null, 2))
}
