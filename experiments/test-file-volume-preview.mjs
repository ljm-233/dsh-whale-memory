import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { previewVolumes } from './file-volume-preview.mjs'
import './test-file-volume-preview-example.mjs'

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
  assert.ok(!JSON.stringify(result).includes('合成'), 'the plan does not expose source text')
  let lastUndatedEnd = 0
  for (const { start, end, kind } of result.undatedRanges) {
    assert.ok(start >= lastUndatedEnd && end > start)
    assert.ok(result.segments.some(part => part.destination === 'keep' && start >= part.start && end <= part.end))
    assert.ok(kind === 'preamble' ? start === 0 : ['section', 'archive-pointer'].includes(kind))
    lastUndatedEnd = end
  }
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

test('reports undated ranges separately from merged keep segments without splitting a cross-midnight section', () => {
  const preamble = '# 合成🫧日记\r\n说明\r\n'
  const november = '## 2026-11-30 夜\r\n到 2026-12-01 凌晨才写完。\r\n### 合成附记\r\n'
  const undated = '## 合成未注明日期\r\n仍留主卷。\r\n'
  const december = '## 2026-12-01 合成条目\r\n今天的正文。\r\n'
  const footer = '# 合成归档指引\r\n末尾没有换行🫧'
  const input = Buffer.from(preamble + november + undated + december + footer)
  const result = verify(input, { month: '2026-12', style: 'heading' }, [
    ['keep', preamble],
    ['2026-11', november],
    ['keep', undated + december + footer],
  ])
  const n = Buffer.byteLength
  assert.deepEqual(result.undatedRanges, [
    { start: 0, end: n(preamble), kind: 'preamble' },
    { start: n(preamble + november), end: n(preamble + november + undated), kind: 'section' },
    { start: n(preamble + november + undated + december), end: input.length, kind: 'section' },
  ])
})

test('bullet-ledger preview separates only the explicit undated footer and returns no guessed ranges for ambiguity', () => {
  const november = '- 2026-11-30 合成条目\n  备注提到 2026-12-01\n'
  const december = '- 2026-12-01 合成结果\n'
  const footer = '# 合成归档指引\n早期记录另卷保存'
  const options = { month: '2026-12', style: 'bullet' }
  const input = Buffer.from(november + december + footer)
  const result = verify(input, options, [['2026-11', november], ['keep', december + footer]])
  assert.deepEqual(result.undatedRanges, [
    { start: Buffer.byteLength(november + december), end: input.length, kind: 'section' },
  ])
  assert.deepEqual(verify(Buffer.from(december), options, [['keep', december]]).undatedRanges, [])
  assert.deepEqual(previewVolumes(Buffer.from(november + '- 未标日期的合成条目\n' + december), options), {
    status: 'unavailable', reason: 'undated-peer-item',
  })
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

const POINTER_MARKER = '<!-- whale-file-volume:keep-pointer -->'
const pointerOptions = { month: '2026-12', style: 'heading', keepArchivePointer: true }

test('opted-in archive pointer keeps only its exact terminal footer, preserving every byte', () => {
  for (const [style, marker] of [['heading', '##'], ['bullet', '-']]) {
    for (const eol of ['\n', '\r\n']) {
      for (const trailingEol of ['', eol]) {
        const old = [marker + ' 2026-11-30 合成🫧', '  正文写到 2026-12-01', ''].join(eol)
        const pointer = POINTER_MARKER + eol + '更早的合成记录见 [合成月卷](synthetic.md) 🫧' + trailingEol
        const input = Buffer.from(old + pointer)
        assert.deepEqual(previewVolumes(input, {month: '2026-12', style}), {
          status: 'unavailable', reason: 'unsupported-markdown',
        })
        const result = verify(input, { ...pointerOptions, style }, [['2026-11', old], ['keep', pointer]])
        assert.deepEqual(result.undatedRanges, [{
          start: Buffer.byteLength(old), end: input.length, kind: 'archive-pointer',
        }])
      }
    }
  }
})

test('rejects numbered or undated top-level peers in a bullet preview', () => {
  const options = { ...pointerOptions, style: 'bullet' }
  const old = '- 2026-11-30 合成旧条目\n'
  const current = '- 2026-12-01 合成当月条目\n'
  const pointer = POINTER_MARKER + '\n更早的合成记录见 [示例](synthetic.md)'
  const unavailable = { status: 'unavailable', reason: 'undated-peer-item' }
  for (const marker of ['1.', '1)', '-', '+', '*']) {
    const peer = marker + ' 合成无日期顶格条目\n'
    const input = Buffer.from(old + '\n' + peer + '\n' + current + pointer)
    assert.deepEqual(previewVolumes(input, options), unavailable, marker)
  }

  const datedPeer = '1. 2026-11-30 合成顶格编号事项\n'
  assert.deepEqual(previewVolumes(Buffer.from(old + '\n' + datedPeer + '\n' + current + pointer), options),
    unavailable, 'a date does not turn a numbered peer into a supported date format')

  const oldWithNested = old + '  1. 合成附注\n'
  const input = Buffer.from(oldWithNested + current + pointer)
  const result = verify(input, options, [['2026-11', oldWithNested], ['keep', current + pointer]])
  assert.deepEqual(result.undatedRanges, [{
    start: Buffer.byteLength(oldWithNested + current), end: input.length, kind: 'archive-pointer',
  }])
})

test('keeps every byte when LF and CRLF share a document with a terminal archive pointer', () => {
  const preamble = '# 合成🫧账本\r\n'
  const old = '## 2026-11-30 合成旧事项\n这条写到 2026-12-01 凌晨\r\n'
  const current = '## 2026-12-01 合成当月事项\r\n当天正文\n'
  const pointer = POINTER_MARKER + '\r\n更早的合成记录见 [样例](synthetic.md) 🫧'
  const input = Buffer.from(preamble + old + current + pointer)
  const before = Buffer.from(input)
  const result = verify(input, pointerOptions, [
    ['keep', preamble], ['2026-11', old], ['keep', current + pointer],
  ])
  assert.deepEqual(input, before)
  assert.deepEqual(result.undatedRanges, [
    { start: 0, end: Buffer.byteLength(preamble), kind: 'preamble' },
    { start: Buffer.byteLength(preamble + old + current), end: input.length, kind: 'archive-pointer' },
  ])
})

test('archive pointer remains visible when adjacent keep ranges coalesce', () => {
  const current = '## 2026-12-01 合成🫧\r\n'
  const pointer = POINTER_MARKER + '\r\n合成归档入口'
  const input = Buffer.from(current + pointer)
  const result = verify(input, pointerOptions, [['keep', current + pointer]])
  assert.deepEqual(result.undatedRanges, [{
    start: Buffer.byteLength(current), end: input.length, kind: 'archive-pointer',
  }])
})

test('marker is not inferred from bare prose or recognized inside fenced examples', () => {
  const old = '## 2026-11-30 合成\r\n'
  const bare = '更早的合成记录见 [合成月卷](synthetic.md)🫧'
  const unmarked = Buffer.from(old + bare)
  assert.deepEqual(verify(unmarked, pointerOptions, [['2026-11', old + bare]]).undatedRanges, [])
  const example = old + '~~~markdown\r\n' + POINTER_MARKER + '\r\n' + bare + '\r\n~~~\r\n'
  const current = '## 2026-12-01 合成\r\n新一条'
  assert.deepEqual(verify(Buffer.from(example + current), pointerOptions, [
    ['2026-11', example], ['keep', current],
  ]).undatedRanges, [])
})

test('archive pointer rejects empty list items without rejecting plain text', () => {
  const prior = '## 2026-11-30 合成旧条目\n\n'
  const marker = POINTER_MARKER + '\n'
  const unavailable = { status: 'unavailable', reason: 'invalid-archive-pointer' }
  for (const eol of ['', '\n', '\r\n']) {
    for (const footer of ['-', '+', '*', '1.', '1)']) {
      assert.deepEqual(previewVolumes(Buffer.from(prior + marker + footer + eol), pointerOptions), unavailable)
    }
    for (const footer of ['-foo', '1.foo']) {
      const pointer = marker + footer + eol
      verify(Buffer.from(prior + pointer), pointerOptions, [['2026-11', prior], ['keep', pointer]])
    }
  }
})

test('invalid explicit archive-pointer layouts return no partial plan', () => {
  const prefix = '## 2026-11-30 合成\r\n' + POINTER_MARKER + '\r\n'
  const unavailable = { status: 'unavailable', reason: 'invalid-archive-pointer' }
  for (const footer of [
    '', ' ', ' 是缩进', '\t制表符', '指针\r坏换行', '指针\0零字节',
    '指针\r\n又一行', '指针\r\n\r\n', '指针\r\n' + POINTER_MARKER,
    '## 2026-12-01 新段', '- 2026-12-01 新条', '1. 列表', '---', '~~~md', '<div>',
  ]) {
    assert.deepEqual(previewVolumes(Buffer.from(prefix + footer), pointerOptions), unavailable)
  }
  assert.deepEqual(previewVolumes(Buffer.from(POINTER_MARKER + '\n合成无日期'), pointerOptions), unavailable)
  assert.deepEqual(previewVolumes(Buffer.from(prefix + '合成'), { ...pointerOptions, keepArchivePointer: 'true' }), {
    status: 'unavailable', reason: 'select-keep-archive-pointer',
  })
})


test('does not archive an unrecognized Setext peer heading with a dated entry', () => {
  const options = { month: '2026-12', style: 'heading' }
  for (const underline of ['---', '===']) {
    for (const eol of ['\n', '\r\n']) {
      const old = ['## 2026-11-30 旧事项', '旧事项正文', ''].join(eol)
      const undated = ['不能并入旧卷的小节', underline, '独立正文'].join(eol)
      const input = Buffer.from(old + undated + eol + '## 2026-12-01 新事项')
      assert.deepEqual(previewVolumes(input, options),
        { status: 'unavailable', reason: 'unsupported-markdown' })
    }
  }
  const separator = Buffer.from('## 2026-11-30 旧事项\n旧事项正文\n\n---\n## 2026-12-01 新事项')
  assert.equal(previewVolumes(separator, options).status, 'preview')
  const fenced = Buffer.from('## 2026-11-30 旧事项\n~~~md\n合成标题\n---\n~~~\n## 2026-12-01 新事项')
  assert.equal(previewVolumes(fenced, options).status, 'preview')
})

test('rejects ambiguous indented peer headings in heading previews', () => {
  const options = { month: '2026-12', style: 'heading' }
  const unavailable = { status: 'unavailable', reason: 'unsupported-markdown' }
  for (const eol of ['\n', '\r\n']) {
    const old = ['## 2026-11-30 合成旧条目', '旧条目正文', '', ''].join(eol)
    const current = '## 2026-12-01 合成新条目'
    for (const indent of [' ', '  ', '   ']) {
      for (const heading of ['# 合成无日期小节', '## 合成无日期小节', '## 2026-12-01 合成日期段']) {
        const peer = [indent + heading, '应留在主卷的正文', '', ''].join(eol)
        assert.deepEqual(previewVolumes(Buffer.from(old + peer + current), options), unavailable)
      }
    }
    const nested = ['- 合成列表', '', '  ## 合成列表内标题', '  列表正文', '', ''].join(eol)
    assert.deepEqual(previewVolumes(Buffer.from(old + nested + current), options), unavailable)
  }
})

test('keeps flush peer headings and does not mistake literal or deeper headings for peers', () => {
  const options = { month: '2026-12', style: 'heading' }
  for (const eol of ['\n', '\r\n']) {
    const old = ['## 2026-11-30 合成旧条目', '', ''].join(eol)
    const undated = ['## 合成无日期小节', '保留在主卷', '', ''].join(eol)
    const current = '## 2026-12-01 合成新条目'
    for (const lines of [
      ['~~~markdown', '  ## 合成围栏内容', '~~~'],
      ['    ## 合成缩进代码', '      ## 合成更深的缩进代码'],
      ['>   ## 合成引用内标题', '> 引用正文'],
      ['  ### 合成附属标题', '附属正文'],
    ]) {
      const prior = old + [...lines, '', ''].join(eol)
      const result = verify(Buffer.from(prior + undated + current), options, [
        ['2026-11', prior], ['keep', undated + current],
      ])
      assert.deepEqual(result.undatedRanges, [{
        start: Buffer.byteLength(prior), end: Buffer.byteLength(prior + undated), kind: 'section',
      }])
    }
    const bullet = ['- 2026-11-30 合成旧条目', '  ## 合成列表内标题', '', ''].join(eol)
    const currentBullet = '- 2026-12-01 合成新条目'
    verify(Buffer.from(bullet + currentBullet), { ...options, style: 'bullet' }, [
      ['2026-11', bullet], ['keep', currentBullet],
    ])
  }
})

test('rejects one-space ambiguous peers in bullet previews without misclassifying nested content', () => {
  const options = { month: '2026-12', style: 'bullet' }
  const unavailable = { status: 'unavailable', reason: 'unsupported-markdown' }
  for (const eol of ['\n', '\r\n']) {
    const old = ['- 2026-11-30 合成旧条目', '', ''].join(eol)
    const current = '- 2026-12-01 合成新条目'
    for (const gap of [' ', '  ', '\t']) {
      const prior = ['-' + gap + '2026-11-30 合成旧条目', '', ''].join(eol)
      for (const marker of ['# 合成独立小节', '###### 合成独立小节', '## 2026-12-01 合成日期段',
        '- 2026-12-01 合成新条目', '+ 合成独立项', '* 合成独立项', '1. 合成独立项', '123456789) 合成独立项',
        '-\t2026-12-01 合成新条目', '#\t合成独立小节', '-', '#']) {
        const peer = [' ' + marker, '独立正文', '', ''].join(eol)
        assert.deepEqual(previewVolumes(Buffer.from(prior + peer + current), options), unavailable, JSON.stringify({ gap, marker }))
      }
    }
    for (const lines of [
      ['  ## 合成列表内标题', '  列表正文'],
      ['  - 合成列表内条目'],
      ['  1. 合成列表内条目'],
      ['~~~markdown', ' ## 合成代码示例', ' - 合成代码示例', '~~~'],
      ['    # 合成缩进代码'],
      ['> # 合成引用内标题'],
    ]) {
      const prior = old + [...lines, '', ''].join(eol)
      verify(Buffer.from(prior + current), options, [['2026-11', prior], ['keep', current]])
    }
    const preamble = ' # 合成前言' + eol + eol
    verify(Buffer.from(preamble + old + current), options, [['keep', preamble], ['2026-11', old], ['keep', current]])
  }
})


test('rejects bare top-level undated list markers after a dated ledger item', () => {
  const options = { month: '2026-12', style: 'bullet' }
  const unavailable = { status: 'unavailable', reason: 'undated-peer-item' }
  for (const eol of ['\n', '\r\n']) {
    const old = ['- 2026-11-30 合成旧条目', '', ''].join(eol)
    const current = '- 2026-12-01 合成新条目'
    for (const marker of ['-', '+', '*', '1.', '1)', '123456789)']) {
      for (const suffix of ['', eol + eol + current, eol + '  合成无日期正文' + eol + eol + current]) {
        assert.deepEqual(previewVolumes(Buffer.from(old + marker + suffix), options), unavailable,
          JSON.stringify({ marker, eol, suffix }))
      }
    }
    for (const lines of [
      ['  -', '    合成嵌套正文'], ['  1.', '    合成嵌套正文'],
      ['~~~markdown', '-', '1)', '~~~'], ['> -', '> 合成引用正文'], ['    -', '    合成代码正文'],
    ]) {
      const prior = old + [...lines, '', ''].join(eol)
      verify(Buffer.from(prior + current), options, [['2026-11', prior], ['keep', current]])
    }
    const preamble = '+' + eol + '  合成前言' + eol + eol
    verify(Buffer.from(preamble + old + current), options, [['keep', preamble], ['2026-11', old], ['keep', current]])
  }
})
