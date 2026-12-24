// Isolated #35 prototype. No filesystem I/O, text excerpts, writes, or runtime registration.
import { createHash } from 'node:crypto'

const MAX_BYTES = 256 * 1024
const MAX_ENTRIES = 2000
const KEEP_ARCHIVE_POINTER = '<!-- whale-file-volume:keep-pointer -->'
const DATE = /^([1-9][0-9]{3})-([0-9]{2})-([0-9]{2})(?=$|[ \t])/
const dateLike = /^[0-9]{4}[-/.]/
const MONTH = /^[1-9][0-9]{3}-(?:0[1-9]|1[0-2])$/
const markers = { heading: /^##[ \t]+/, bullet: /^-[ \t]+/ }
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const invalid = reason => ({ status: 'unavailable', reason })

// This marker defines only a one-line EOF footer, never an arbitrary keep block.
function hasPlainFinalPointer(input, start) {
  const lf = input.indexOf(10, start)
  if (lf >= 0 && lf !== input.length - 1) return false
  const end = lf < 0 ? input.length : lf - Number(input[lf - 1] === 13)
  const line = input.toString('utf8', start, end)
  const bareListMarker = /^(?:[-+*]|[0-9]{1,9}[.)])$/.test(line)
  return line.length > 0 && !bareListMarker && !/^[\s<#>~\x60]|[\r\0]|^(?:[-+*]|[0-9]+[.)])[ \t]|^(?:[-*_][ \t]*){3,}$/.test(line)
}

export function previewVolumes(input, { month, style, keepArchivePointer = false } = {}) {
  if (!Buffer.isBuffer(input) || input.length === 0 || input.length > MAX_BYTES) return invalid('input-size')
  if (typeof month !== 'string' || month.length !== 7 || !MONTH.test(month) ||
      typeof style !== 'string' || !Object.hasOwn(markers, style)) return invalid('select-month-and-style')
  if (typeof keepArchivePointer !== 'boolean') return invalid('select-keep-archive-pointer')
  try { decoder.decode(input) } catch { return invalid('invalid-utf8') }
  const entries = []
  let fence
  let direction = 0
  let previousDate
  let previousPlainLine = false
  for (let start = 0; start < input.length;) {
    const lineStart = start
    const afterPlainLine = previousPlainLine
    previousPlainLine = false
    const lf = input.indexOf(10, start)
    const end = lf < 0 ? input.length : lf
    start = lf < 0 ? input.length : lf + 1
    const raw = input.toString('utf8', lineStart, end)
    const line = raw.endsWith('\r') && lf >= 0 ? raw.slice(0, -1) : raw
    if (line.includes('\r') || line.includes('\0') || (lineStart === 0 && line.startsWith('\ufeff'))) return invalid('unsupported-text')
    const code = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (code && code[1][0] === fence[0] && code[1].length >= fence.length && !code[2].trim()) fence = null
      continue
    }
    if (code) {
      if (code[1][0] === '`' && code[2].includes('`')) return invalid('unsupported-markdown')
      fence = code[1]
      continue
    }
    if (line === KEEP_ARCHIVE_POINTER && keepArchivePointer) {
      if (!previousDate || !hasPlainFinalPointer(input, start)) return invalid('invalid-archive-pointer')
      if (entries.length >= MAX_ENTRIES) return invalid('too-many-entries')
      entries.push({ start: lineStart, date: null, kind: 'archive-pointer' })
      break
    }
    if (/^ {0,3}</.test(line) || (lineStart === 0 && line.trim() === '---')) return invalid('unsupported-markdown')
    // A Setext underline can start a peer section at the preceding line.
    // Its range is ambiguous in this deliberately restricted preview format.
    if (previousDate && afterPlainLine && /^ {0,3}(?:-+|=+)[ \t]*$/.test(line)) return invalid('unsupported-markdown')
    // An indented peer heading could be independent or nested in a list.
    if (previousDate && style === 'heading' && /^ {1,3}#{1,2}(?:[ \t]|$)/.test(line)) return invalid('unsupported-markdown')
    // A one-space indent cannot reach the content column of a top-level "- " item.
    // Do not silently treat a possible independent heading or peer list marker as its body.
    if (previousDate && style === 'bullet' && /^ (?:#{1,6}|[-+*]|[0-9]{1,9}[.)])(?:[ \t]|$)/.test(line)) return invalid('unsupported-markdown')
    const selected = markers[style].exec(line)
    const alternate = markers[style === 'heading' ? 'bullet' : 'heading'].exec(line)
    if (alternate && dateLike.test(line.slice(alternate[0].length))) return invalid('mixed-markers')
    const rest = selected ? line.slice(selected[0].length) : ''
    if (!selected || !dateLike.test(rest)) {
      // An explicit peer section with no date starts material kept in the main file.
      // A peer list item is indistinguishable from part of the preceding item;
      // do not offer a partial plan for that ambiguous format.
      if (previousDate && style === 'bullet' && /^(?:[-+*]|[0-9]{1,9}[.)])(?:[ \t]|$)/.test(line)) return invalid('undated-peer-item')
      if (previousDate && (style === 'heading' ? /^#{1,2}(?:[ \t]|$)/ : /^#{1,6}(?:[ \t]|$)/).test(line)) {
        if (entries.length >= MAX_ENTRIES) return invalid('too-many-entries')
        entries.push({ start: lineStart, date: null })
      } else if (/^ {0,3}\S/.test(line) &&
                 !/^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|(?:[-+*]|[0-9]{1,9}[.)])(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$)/.test(line)) {
        previousPlainLine = true
      }
      continue
    }
    const match = DATE.exec(rest)
    if (!match) return invalid('invalid-date')
    const year = Number(match[1]), mon = Number(match[2]), day = Number(match[3])
    if (!mon || mon > 12 || !day || new Date(Date.UTC(year, mon - 1, day)).getUTCMonth() !== mon - 1) return invalid('invalid-date')
    const date = match[0]
    if (date.slice(0, 7) > month) return invalid('future-dated-entry')
    if (entries.length >= MAX_ENTRIES) return invalid('too-many-entries')
    if (previousDate && date !== previousDate) {
      const step = date < previousDate ? -1 : 1
      if (direction && step !== direction) return invalid('ambiguous-date-order')
      direction = step
    }
    previousDate = date
    entries.push({ start: lineStart, date })
  }
  if (fence) return invalid('unclosed-code-block')
  if (!entries.length) return invalid('no-explicit-dates')
  // Cover the entire source with disjoint, contiguous byte ranges in original order.
  const segments = []
  const undatedRanges = []
  if (entries[0].start) {
    const preamble = { start: 0, end: entries[0].start }
    segments.push({ ...preamble, destination: 'keep' })
    undatedRanges.push({ ...preamble, kind: 'preamble' })
  }
  for (let i = 0; i < entries.length; i++) {
    const { start, date, kind = 'section' } = entries[i]
    const end = entries[i + 1]?.start ?? input.length
    if (date === null) undatedRanges.push({ start, end, kind })
    const destination = date === null || date.slice(0, 7) === month ? 'keep' : date.slice(0, 7)
    const prev = segments.at(-1)
    if (prev?.destination === destination) prev.end = end
    else segments.push({ start, end, destination })
  }
  return {
    status: segments.some(r => r.destination !== 'keep') ? 'preview' : 'no-move',
    sourceBytes: input.length,
    sourceSha256: createHash('sha256').update(input).digest('hex'),
    segments,
    undatedRanges,
  }
}
