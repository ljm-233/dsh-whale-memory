#!/usr/bin/env node
/**
 * 默认只安装鲸鱼记忆主插件。目标默认是 DSH_HOME 下的 profiles/web，未设置或为空白时用 ~/.dsh/profiles/web。
 *
 * dsh 更新或 pnpm 重装时，手工复制进去的包会被清掉——
 * 这个脚本用来一条命令恢复，顺便把 bundles 名单补全。
 *
 * 这也是「改完代码之后那条命令」：复制完立刻逐文件比对 repo 与副本
 * （client.js / lib/* / package.json），不一致就非零退出。0.28.7 那次事故
 * 就是改了 client.js 没同步——设置页永远看不到新东西，而且重启也没用，
 * 因为重启读的还是 node_modules 里那份旧文件。
 *
 *   node scripts/install-local.mjs            # 同步进默认 profile 并自校验
 *   node scripts/install-local.mjs --profile /path/to/web
 *   node scripts/install-local.mjs --with-group-dump
 *        # 额外的第二层落盘：把 scripts/systemd/*.tpl 渲染进
 *        # ~/.config/systemd/user/ 再 `systemctl --user enable --now dsh-group-dump.timer`
 *        # 不加这个开关，行为与以前完全一样（不碰 systemd）
 *   node scripts/install-local.mjs --render-units /tmp/x
 *        # 只渲染 unit 模板到给定目录，不装包、不碰 systemd（测试用）
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultInstallProfileDir, isSourceBackup, PACKAGES, parseProfileArg, verifyInstall } from './verify-install.mjs'
import { loadLayerConfig } from '../lib/dump-config.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const flagValue = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`)
  if (i === -1) return fallback
  return argv[i + 1] ?? fallback
}

if (flag('help') || argv.includes('-h')) {
  console.log(`用法: node scripts/install-local.mjs [选项]

  --profile <dir>        目标 profile（默认 DSH_HOME 下的 profiles/web；未设置或为空白时用 ~/.dsh/profiles/web）
  --with-companions     额外安装并启用群聊语料和主动消息（默认不碰现有副本）
  --with-group-dump      顺带装第二层落盘定时器（写 ~/.config/systemd/user/ 并 enable --now）
  --render-units <dir>   只把 unit 模板渲染到 <dir>，不装包、不动 systemd
  --config <file.json>   换一份配置来渲染（默认读设置页那份）
  --help, -h             看这段
`)
  process.exit(0)
}

const profileArg = parseProfileArg(argv)
if (profileArg.invalid) {
  console.error('用法错误：请用 --profile <dir> 指定非空目录。')
  process.exit(1)
}

const GROUP_DUMP_UNITS = ['dsh-group-dump.service', 'dsh-group-dump.timer']
const TEMPLATE_DIR = join(root, 'scripts', 'systemd')
const CANONICAL_ROOT = join(homedir(), '.dsh', 'im', 'whale-memory')

/**
 * 渲染 scripts/systemd/*.tpl 到 outDir。
 * 占位符：`__HOME__` → 家目录，`__NODE__` → 当前 node 可执行文件，
 *         `__INTERVAL_MIN__` → 设置页里的落盘间隔分钟数。
 */
function renderGroupDumpUnits(outDir) {
  const home = homedir()
  const nodePath = process.execPath
  const layerCfg = loadLayerConfig({ configFile: flagValue('config') })
  const interval = layerCfg.groupDump.intervalMinutes
  mkdirSync(outDir, { recursive: true })
  const written = []
  for (const name of GROUP_DUMP_UNITS) {
    const tpl = readFileSync(join(TEMPLATE_DIR, `${name}.tpl`), 'utf8')
    let body = tpl
      .replaceAll('__HOME__', home)
      .replaceAll('__NODE__', nodePath)
      .replaceAll('__INTERVAL_MIN__', String(interval))
    if (root !== CANONICAL_ROOT) {
      body = body.split(CANONICAL_ROOT).join(root)
    }
    const target = join(outDir, name)
    writeFileSync(target, body, 'utf8')
    written.push(target)
  }
  return written
}

const renderDir = flagValue('render-units')
if (renderDir) {
  for (const f of renderGroupDumpUnits(renderDir)) console.log(`渲染 ${f}`)
  console.log('只渲染，没装包、没碰 systemd。')
  process.exit(0)
}

if (flag('with-group-dump') && process.platform !== 'linux') {
  console.error('systemd 组聊落盘仅支持 Linux；其它系统请只安装核心插件。')
  process.exit(2)
}

const profile = profileArg.profile ?? defaultInstallProfileDir()


if (!existsSync(join(profile, 'package.json'))) {
  console.error(`不是 profile 目录：${profile}`)
  process.exit(1)
}

// Validate before touching installed packages. Keep stage/rollback on the same filesystem.
const manifestPath = join(profile, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const bundles = manifest?.dsh?.profile?.bundles
if (!Array.isArray(bundles)) {
  console.error('package.json 里没有 dsh.profile.bundles，先确认这是 DSH profile')
  process.exit(1)
}
const withCompanions = flag('with-companions')
const enabled = withCompanions ? PACKAGES : PACKAGES.slice(0,1)
if (enabled.some(({dir,name}) => {
  try { return JSON.parse(readFileSync(join(dir,'package.json'),'utf8')).name !== name }
  catch { return true }
})) {
  console.error('所选插件源文件不完整；安装伴随插件需要完整源码仓库。')
  process.exit(1)
}

for (const pkg of enabled) if (!bundles.includes(pkg.name)) bundles.push(pkg.name)

const lock = join(profile, '.whale-install.lock')
try { mkdirSync(lock) } catch (error) {
  if (error.code === 'EEXIST') console.error('该 profile 已有鲸鱼插件安装任务；确认没有任务运行后再处理安装锁。')
  throw error
}
let stage
try { stage = mkdtempSync(join(profile, '.whale-stage-')) } catch (error) {
  rmSync(lock, { recursive: true })
  throw error
}
const stageModules = join(stage, 'node_modules')
const nodeModules = join(profile, 'node_modules')
const swaps = []
let keepRecovery = false
try {
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  for (const pkg of enabled) {
    const target = join(stageModules, pkg.name)
    mkdirSync(target, { recursive: true })
    for (const entry of ['lib', 'client.js', 'cordis.patch.yml', 'package.json', 'README.md', 'LICENSE', 'NOTICE']) {
      const source = join(pkg.dir, entry)
      if (existsSync(source)) cpSync(source, join(target, entry), { recursive: true, filter: path => !isSourceBackup(basename(path)) })
    }
  }
  const staged = verifyInstall(stage, {withCompanions})
  if (!staged.ok || staged.skipped) throw new Error('临时副本校验失败，当前安装未改动')
  mkdirSync(nodeModules, { recursive: true })
  for (const { name } of enabled) {
    const target = join(nodeModules, name)
    const old = join(stage, `old-${name}`)
    let hadOld = false
    try { renameSync(target, old); hadOld = true } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const swap = { target, old, hadOld, replaced: false }
    swaps.push(swap)
    renameSync(join(stageModules, name), target)
    swap.replaced = true
  }
  const report = verifyInstall(profile, {withCompanions})
  if (!report.ok || report.skipped) throw new Error('安装副本校验失败')
  renameSync(join(stage, 'package.json'), manifestPath)
  const total = report.packages.reduce((n, p) => n + p.files, 0)
  console.log(`校验通过：${report.packages.length} 个包 / ${total} 个文件与仓库一致`)
} catch (error) {
  for (const { target, old, hadOld, replaced } of swaps.reverse()) {
    try {
      if (replaced) rmSync(target, { recursive: true, force: true })
      if (hadOld) renameSync(old, target)
    } catch (rollbackError) {
      keepRecovery = true
      console.error(`回滚失败：${target}：${rollbackError.message}`)
    }
  }
  if (keepRecovery) console.error(`已保留恢复副本：${stage}`)
  throw error
} finally {
  try {
    if (!keepRecovery) rmSync(stage, { recursive: true, force: true })
  } finally {
    rmSync(lock, { recursive: true })
  }
}

// 可选：第二层自动落盘的 systemd 单元（不给 --with-group-dump 就一个字都不动）
if (flag('with-group-dump')) {
  const unitDir = join(homedir(), '.config', 'systemd', 'user')
  const files = renderGroupDumpUnits(unitDir)
  for (const f of files) console.log(`渲染 ${f}`)
  try {
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' })
    execFileSync('systemctl', ['--user', 'enable', '--now', 'dsh-group-dump.timer'], { stdio: 'inherit' })
    console.log('group-dump 定时器已启用（systemctl --user list-timers dsh-group-dump.timer 可查）')
  } catch (err) {
    console.error(`systemd 操作失败，unit 已渲染但没启用：${err?.message ?? err}`)
    console.error('手动：systemctl --user daemon-reload && systemctl --user enable --now dsh-group-dump.timer')
  }
}

console.log('\n装好了，重启 dsh 生效（改完代码先跑这条，光重启没用）。')
console.log('验证：登录同一 profile 的 DSH Web，在设置里打开「鲸娘记忆」。')
