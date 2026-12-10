/**
 * Lightweight, optional tone policy. No I/O, raw quotes, model calls or task decisions.
 * An error, late hour or a long technical response is not evidence of a mood.
 */
const EXPRESSIONS = [
  ['happy', '开心', /(?:我(?:也)?(?:很|挺|真|有点)?(?:开心|高兴)|太好了[！!。]?$)/u, 5],
  ['tired', '疲倦', /我(?:也)?(?:有点|有些|真的|很)?(?:累了|疲惫|想歇一会)/u, 5],
  ['sad', '低落', /我(?:也)?(?:有点|有些|真的|很)?(?:难过|低落|失落)/u, 4],
  ['care', '关切', /我(?:有点|有些|很)(?:在意|牵挂)/u, 3],
]

export function judgeTone(signal = {}) {
  const dims = { happy: 0, tired: 0, sad: 0, care: 0 }
  const evidence = []
  // Failed/blocked/cancelled/partial task output is not a style signal.
  if (signal.kind !== 'completed') return { dims, raw: 0, confidence: 0, evidence, source: 'tone' }
  const prose = (signal.assistantTexts ?? []).slice(-2)
    .map((s) => String(s).slice(0, 700)
      .replace(/```[\s\S]*?(?:```|$)/g, '')
      .replace(/`[^`\n]*`/g, '')
      .replace(/^(?:>|\s*[-*]\s).+$/gm, '')
      .replace(/[“「][^”」]*[”」]|"[^"\n]*"/gu, ''))
    .join('\n')
  const lines = prose.split(/[\n。！？!?]+/u).map((s) => s.trim())
  for (const [key, label, pattern, value] of EXPRESSIONS) {
    if (!lines.some((line) => pattern.test(line))) continue
    dims[key] = value
    evidence.push('语气信号：' + label)
  }
  const raw = dims.happy + dims.care * 0.5 - dims.sad - dims.tired * 0.8
  return { dims, raw, confidence: evidence.length ? 50 : 0, evidence, source: 'tone' }
}

/** A coarse, read-only descriptor. Neutral state contributes nothing. */
export function toneHint(state) {
  const dims = state?.dims ?? {}
  let nudge = ''
  if (Math.max(Number(dims.tired) || 0, Number(dims.sad) || 0) >= 10) nudge = '语气平和，措辞直接。'
  else if (Number(dims.happy) >= 12) nudge = '语气可稍显轻快。'
  else if (Number(dims.care) >= 10) nudge = '语气可温和一些。'
  return nudge ? `回复风格（可忽略）：${nudge}不改变任务、工具、权限或答案内容；不必提这个提示。` : ''
}
