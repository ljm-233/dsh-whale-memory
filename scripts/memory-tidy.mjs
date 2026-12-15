#!/usr/bin/env node
/**
 * 库务整理：补向量、抬热区、压热区。幂等，随时可重跑。
 *
 * 用法：
 *   node scripts/memory-tidy.mjs --db <.db 文件或含 memory.db 的目录> [--dry-run] [--min-w 3] [--hot-max 30] [--config <cordis.patch.yml>]
 *
 * --db 必填，预览也不猜库。阈值：命令行参数 > profile patch 里的插件配置 > 常量。
 *
 * 只补不删：vec 空着的补上，最近 7 天权重够高的抬进热区，
 * 热区超上限时按权重从低往下降（降级，不是删）。
 * 嵌入服务不在时补向量那步记失败就继续，剩下的步骤照跑。
 * 真跑之前先强制备份一份（<记忆库>/backups/memory-pre-tidy-<时间戳>.db），备不成就不动库。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
const args = process.argv.slice(2)
const valueOptions = new Set(['--db', '--config', '--min-w', '--hot-max'])
const numberOptions = new Set(['--min-w', '--hot-max'])
const options = new Map()
const usage = () => {
  console.error('必须显式指定 --db <.db 文件或含 memory.db 的目录>。参数必须有效且不能重复，阈值必须是有限数字；--dry-run 也需要 --db。')
  process.exit(2)
}
for (let i = 0; i < args.length; i++) {
  const name = args[i]
  if (options.has(name)) usage()
  if (name === '--dry-run') options.set(name, true)
  else if (valueOptions.has(name)) {
    const arg = args[++i]
    if (!arg?.trim()) usage()
    if (numberOptions.has(name) ? !Number.isFinite(Number(arg)) : arg.startsWith('-')) usage()
    options.set(name, arg)
  } else usage()
}
if (!options.has('--db')) usage()

// Validate the entire command before loading maintenance modules or reading profile configuration.
const { openDb } = await import('../lib/core/db-open.mjs')
const { createBackup } = await import('../lib/core/backup.mjs')
const { tidyMemory } = await import('../lib/tidy.mjs')
const { embedTexts } = await import('../lib/vector.mjs')
const { DB_FILE, HOT_ZONE_MAX, HOT_PROMOTE_WEIGHT } = await import('../lib/constants.mjs')
const { cfgVal, dayKeyOf, numCfg } = await import('../lib/shared.mjs')
const value = (name, fallback) => options.get(name) ?? fallback

/**
 * 从活动 profile 的 cordis patch 里读本插件那段配置。
 *
 * 只认 `- id: dsh-whale-memory` 之后、下一个顶层条目之前的几行，
 * 不引 YAML 库（零依赖是这仓库的底线）。加别的 profile 再传 --config。
 */
const readProfileConfig = (file) => {
  try {
    const lines = readFileSync(file, 'utf8').split('\n')
    const from = lines.findIndex((l) => /^-\s*id:\s*dsh-whale-memory\s*$/.test(l))
    if (from < 0) return {}
    const block = []
    for (const l of lines.slice(from + 1)) {
      if (/^-\s/.test(l)) break
      block.push(l)
    }
    const pick = (key) => {
      const hit = block.find((l) => new RegExp(`^\\s+${key}:\\s*\\S`).test(l))
      return hit === undefined ? undefined : Number(hit.split(':').slice(1).join(':').trim())
    }
    return { hotZoneMax: pick('hotZoneMax'), hotPromoteWeight: pick('hotPromoteWeight') }
  } catch { return {} }
}

const raw = resolve(options.get('--db'))
const dbPath = raw.endsWith('.db') ? raw : join(raw, DB_FILE)
if (!existsSync(dbPath)) {
  console.error(`找不到记忆库：${dbPath}`)
  process.exit(2)
}

const profileCfg = readProfileConfig(value('--config', join(homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml')))

const dryRun = options.has('--dry-run')
const db = openDb(dbPath, { timeout: 5000, readOnly: dryRun })

// 真跑之前先强制留一份（带时间戳，不覆盖当天那份）：
// 补向量本身不算写条目，但热区会动，出事故得能回滚。
if (!dryRun) {
  const { backupNow } = createBackup({
    db, memoryDir: dirname(dbPath), cfgVal, config: {}, bumpStat: () => undefined, dayKeyOf,
  })
  const b = backupNow({ force: true, label: 'pre-tidy' })
  if (b.ok !== true) {
    console.error(`备份失败（${b.reason}${b.detail ? `：${b.detail}` : ''}），这次不动库`)
    process.exit(3)
  }
  console.log(`[backup] ${b.path}（${b.entries} 条）`)
}

const result = await tidyMemory(db, {
  embedTexts,
  dryRun,
  now: Date.now(),
  hotMax: numCfg(value('--hot-max', profileCfg.hotZoneMax), HOT_ZONE_MAX, 1, 200, true),
  minW: numCfg(value('--min-w', profileCfg.hotPromoteWeight), HOT_PROMOTE_WEIGHT, 0, 20),
})

console.log(
  `${dryRun ? '[dry-run] ' : ''}补向量 ${result.filled}/${result.missing} 条，失败 ${result.failed} 条；` +
  `热区 ${result.hotBefore} → ${result.hotAfter} 条（升 ${result.promoted}，降 ${result.demoted}）`,
)

db.close()
