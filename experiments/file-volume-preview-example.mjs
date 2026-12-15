// A standalone example for #35. The CLI selects embedded synthetic bytes only.
import { previewVolumes } from './file-volume-preview.mjs'

const samples = Object.freeze({
  'cross-month': '合成前言\r\n## 2026-11-30 合成旧条目\r\n连续内容跨午夜\r\n## 无日期小节\r\n保留示例\r\n## 2026-12-01 合成当前条目',
  'bullet-ledger': '- 2026-11-30 合成旧事项\n  一条附注\n- 2026-12-01 合成当前事项',
  'terminal-pointer': '## 2026-11-30 合成旧条目\n<!-- whale-file-volume:keep-pointer -->\n更早的合成记录见 [示例](synthetic.md)',
  'mixed-markers': '## 2026-11-30 合成标题\n- 2026-12-01 合成列表',
})

function parseSelection(args) {
  if (args.length < 6 || args.length > 7) return null
  const selection = Object.create(null)
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (Object.hasOwn(selection, arg)) return null
    if (arg === '--keep-archive-pointer') {
      selection[arg] = true
    } else if (arg === '--fixture' || arg === '--month' || arg === '--style') {
      const value = args[++i]
      if (!value || value.startsWith('-')) return null
      selection[arg] = value
    } else {
      return null
    }
  }
  const fixture = selection['--fixture']
  const month = selection['--month']
  const style = selection['--style']
  if (!Object.hasOwn(samples, fixture) || typeof month !== 'string' ||
      month.length !== 7 || !/^[1-9][0-9]{3}-(?:0[1-9]|1[0-2])$/.test(month) ||
      (style !== 'heading' && style !== 'bullet')) return null
  return { fixture, month, style, keepArchivePointer: selection['--keep-archive-pointer'] === true }
}

const selection = parseSelection(process.argv.slice(2))
if (!selection) {
  // Never echo an unknown argument (which might be a private filename or pasted text).
  process.stderr.write('Invalid synthetic preview selection.\n')
  process.exitCode = 2
} else {
  const { fixture, ...options } = selection
  const plan = previewVolumes(Buffer.from(samples[fixture], 'utf8'), options)
  if (plan.status === 'unavailable') {
    process.stderr.write('No plan for the selected synthetic fixture and format.\n')
    process.exitCode = 3
  } else {
    const archived = plan.segments.filter(range => range.destination !== 'keep')
    const archiveBytes = archived.reduce((total, range) => total + range.end - range.start, 0)
    const counts = {
      sourceBytes: plan.sourceBytes,
      keepBytes: plan.sourceBytes - archiveBytes,
      archiveBytes,
      archiveMonths: new Set(archived.map(range => range.destination)).size,
    }
    // Project only the range fields even if the parser gains other metadata later.
    const segments = plan.segments.map(({ start, end, destination }) => ({ start, end, destination }))
    const undatedRanges = plan.undatedRanges.map(({ start, end, kind }) => ({ start, end, kind }))
    process.stdout.write(JSON.stringify({ counts, segments, undatedRanges }) + '\n')
  }
}
