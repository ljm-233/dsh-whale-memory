/** Stable workspace navigation. No historical conversations or generated summaries enter this layer. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

const execGit = promisify(execFile)
// Win32 native realpath expands 8.3 names, matching the directory spelling Git returns.
const canonical = (path) => realpathSync.native(path)

export const START_FILES = Object.freeze(['db/HANDOVER.md', 'notes/VOICE.md', 'INDEX.md'])

export function workspaceNavigation({ workspaceRoot = '' }) {
  if (!workspaceRoot) return { root: '', available: [], missing: [...START_FILES], configured: false }
  let root
  try {
    root = canonical(workspaceRoot)
  } catch {
    return { root: '', available: [], missing: [...START_FILES], configured: true }
  }
  // Only report the three known entry points, never read them or follow a symlink out of the root.
  const available = START_FILES.filter((name) => {
    try {
      const path = canonical(resolve(root, name))
      const rel = relative(root, path)
      return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && statSync(path).isFile()
    } catch { return false }
  })
  return { root, available, configured: true, missing: START_FILES.filter((name) => !available.includes(name)) }
}

export function renderNavigation({ root, available, missing, configured = true }) {
  const lines = [
    '## 工作文件导航（不是记忆）',
    '只在项目问题里做准备：首次处理该工作区任务时，依次核对 HANDOVER、VOICE、INDEX；已有读取结果则不重复。普通聊天不查。',
  ]
  if (available.length) lines.push(`根目录：${JSON.stringify(root)}；可读入口：${available.join(' → ')}。`)
  if (!configured) lines.push('未配置工作区资料。不猜文件位置；只在明确给出路径时检查。')
  else if (missing.length) lines.push(`未在该工作区找到：${missing.join('、')}。不要凭记忆假装读过。`)
  lines.push('判断文件所属仓库时，在文件所在目录用宿主允许的只读工具实际查 Git 根；必要时再确认 Git 是否追踪该文件及 remote。路径前缀、记忆或会话目录都不是证据。')
  return lines.join('\n')
}

/** Probe one path. No directory crawl, no remote credentials, no shell. */
export async function inspectGitWorkspace(root, input) {
  const within = (base, item) => {
    const r = relative(base, item)
    return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r)
  }
  const invalid = (reason) => ({ status: reason, root: '', tracked: 'unknown' })
  if (!root || typeof input !== 'string' || !input.trim()) return invalid('missing-path')
  let base, file, dir, isFile
  try {
    base = canonical(root)
    const logical = resolve(base, input)
    if (!within(base, logical)) return invalid('outside-workspace')
    file = canonical(logical)
    if (!within(base, file)) return invalid('outside-workspace')
    const stat = statSync(file)
    if (!stat.isFile() && !stat.isDirectory()) return invalid('unsupported-path')
    isFile = stat.isFile()
    dir = isFile ? dirname(file) : file
  } catch { return invalid('not-found') }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  const run = (cwd, args) => execGit('git', [
    '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', cwd, ...args,
  ], { env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', LC_ALL: 'C' }, timeout: 2500, maxBuffer: 32768 })
  let repo
  try {
    const { stdout } = await run(dir, ['rev-parse', '--show-toplevel'])
    repo = canonical(stdout.replace(/\r?\n$/, ''))
  } catch (error) {
    return invalid(/not a git repository/.test(String(error.stderr)) ? 'not-a-repository' : 'git-unavailable')
  }
  if (!within(base, repo)) return invalid('repository-outside-workspace')
  if (!isFile) return { status: 'repository', root: repo, tracked: 'not-applicable' }
  try {
    const { stdout } = await run(repo, ['ls-files', '-z', '--', relative(repo, file)])
    return { status: 'repository', root: repo, tracked: stdout.length ? 'yes' : 'no' }
  } catch { return { status: 'repository', root: repo, tracked: 'unknown' } }
}
