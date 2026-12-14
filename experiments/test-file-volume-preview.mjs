import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { previewVolumes } from './file-volume-preview.mjs'

function verify(input, options, expected) {
  const result = previewVolumes(input, options)
  assert.equal(result.status, expected.some(([key]) => key !== 'keep') ? 'preview' : 'no-move')
  assert.equal(result.sourceSha256, createHash('sha256').update(input).digest('hex'))
  assert.equal(result.sourceBytes, input.length)
  let cursor = 0
  const restored = result.segments.map(({ start, end, destination }, i) => {
    assert.equal(start, cursor)
    assert.ok(end > start && end <= input.length)
    cursor = end
    assert.equal(destination, expected[i][0])
    assert.deepEqual(input.subarray(start, end), Buffer.from(expected[i][1]))
    return input.subarray(start, end)
  })
  assert.equal(cursor, input.length)
  assert.equal(result.segments.length, expected.length)
  assert.deepEqual(Buffer.concat(restored), input)
  assert.deepEqual(previewVolumes(input, options), result, 'repeat preview yields identical plan')
  assert.ok(!Object.values(result).some(v => typeof v === 'string' && v.includes('合成')))
  return result
}

test('preserves glyphs, CRLF and EOF byte for byte, including dates inside fences', () => {
  const parts = [
    ['keep', '# 合成🙂账本\r\n'],
    ['2026-10', '## 2026-10-31 条目\r\n```md\r\n## 2026-01-01 示例\r\n```\r\n---\r\n'],
    ['2026-11', '## 2026-11-01 条目\r\n- 未标日期的小记\r\n## 2026-11-30 条目\r\n'],
    ['keep', '## 2026-12-01 条目\r\n收尾没有换行'],
  ]
  const bytes = Buffer.from(parts.map(x => x[1]).join(''))
  verify(bytes, { month: '2026-12', style: 'heading' }, parts)
})

test('supports descending ledger, repeated dates, and current-only input', () => {
  const parts = [
    ['keep', '合成\n- 2026-12-01 开始\n- 2026-12-01 补记\n'],
    ['2026-11', '- 2026-11-30 前一天\n'],
    ['2024-02', '- 2024-02-29 闰日'],
  ]
  const options = { month: '2026-12', style: 'bullet' }
  verify(Buffer.from(parts.map(x => x[1]).join('')), options, parts)
  verify(Buffer.from(parts[0][1]), options, parts.slice(0, 1))
})

test('returns no segments when enough Markdown evidence is unavailable', () => {
  const options = { month: '2026-12', style: 'heading' }
  for (const [input, reason] of [
    ['没有日期', 'no-explicit-dates'],
    ['## 2026-02-29 条目', 'invalid-date'],
    ['## 2026/01/01 条目', 'invalid-date'],
    ['## 2026-11-32 条目', 'invalid-date'],
    ['## 2027-01-01 条目', 'future-dated-entry'],
    ['## 2026-01-01 A\n- 2026-12-01 B', 'mixed-markers'],
    ['## 2026-01-01 A\n## 2026-12-01 B\n## 2026-02-01 C', 'ambiguous-date-order'],
    ['## 2026-01-01 A\n~~~md\n## 2026-12-01 B', 'unclosed-code-block'],
    ['---\ntitle: metadata\n---\n## 2026-01-01 A', 'unsupported-markdown'],
    ['<!--\n## 2026-01-01 A\n-->', 'unsupported-markdown'],
    [Buffer.from([0xff]), 'invalid-utf8'],
    [Buffer.alloc(256 * 1024 + 1), 'input-size'],
    ['## 2026-01-01 A\n'.repeat(2001), 'too-many-entries'],
  ]) {
    assert.deepEqual(previewVolumes(Buffer.from(input), options), { status: 'unavailable', reason })
  }
  assert.deepEqual(previewVolumes(Buffer.from('## 2026-01-01'), { ...options, month: '2026-12\n' }), {
    status: 'unavailable', reason: 'select-month-and-style',
  })
})

test('repeatable partition over long synthetic records in either order', () => {
  for (let sample = 0; sample < 24; sample++) {
    const months = ['2026-10', '2026-11', '2026-12']
    if (sample % 2) months.reverse()
    const parts = months.map(month => {
      const rows = Array.from({ length: 5 + sample }, (_, day) =>
        '## ' + month + '-' + String(day + 1).padStart(2, '0') + ' 合成\n' + '🫧段落\n'.repeat(12))
      if (sample % 2) rows.reverse()
      return [month === '2026-12' ? 'keep' : month, rows.join('')]
    })
    verify(Buffer.from(parts.map(x => x[1]).join('')), { month: '2026-12', style: 'heading' }, parts)
  }
})

test('keeps explicit undated sections between months and at EOF in the main file', () => {
  const parts = [
    ['2026-10', '## 2026-10-31 已完成\r\n### 附注\r\n给十月条目的细节\r\n'],
    ['keep', '## 没有日期的独立小记\r\n保留🫧\r\n'],
    ['2026-11', '## 2026-11-01 已完成\r\n'],
    ['keep', '# 长期留在主卷\r\n末尾没有换行'],
  ]
  verify(Buffer.from(parts.map(x => x[1]).join('')), { month: '2026-12', style: 'heading' }, parts)
})

test('undated sections do not reset date order, and unclear peer bullets yield no plan', () => {
  assert.deepEqual(previewVolumes(Buffer.from('## 2026-10-01 A\n## 2026-11-01 B\n## 小记\n## 2026-09-01 C'), {
    month: '2026-12', style: 'heading',
  }), { status: 'unavailable', reason: 'ambiguous-date-order' })
  for (const marker of ['-', '+', '*']) {
    assert.deepEqual(previewVolumes(Buffer.from('- 2026-10-01 A\n' + marker + ' 无日期\n- 2026-11-01 B'), {
      month: '2026-12', style: 'bullet',
    }), { status: 'unavailable', reason: 'undated-peer-item' })
  }
})

test('preview leaves the copied ledger and existing archive unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-volume-preview-'))
  try {
    const ledger = join(dir, '合成 账本 #100%.md')
    const existing = join(dir, '2026-11.md')
    const parts = [
      ['2026-11', '## 2026-11-30 完成\r\n'],
      ['keep', '## 未注明日期\r\n最后一行🫧'],
    ]
    const source = Buffer.from(parts.map(x => x[1]).join(''))
    const archive = Buffer.from('已经存在的月卷，不能覆盖\r\n')
    writeFileSync(ledger, source)
    writeFileSync(existing, archive)
    const names = readdirSync(dir)
    verify(readFileSync(ledger), { month: '2026-12', style: 'heading' }, parts)
    assert.deepEqual(readdirSync(dir), names)
    assert.deepEqual(readFileSync(ledger), source)
    assert.deepEqual(readFileSync(existing), archive)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
