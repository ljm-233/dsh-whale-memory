/** Main-package truncation: preserve a nearby paragraph or semicolon boundary. */
export function clamp(text, n) {
  const t = String(text ?? '')
  if (t.length <= n) return t
  // 2026-11-11 审计修：原来是按字符硬切，实测切出过 `（`~ 这种半个反引号、
  // 还有 `## 思考` 这种半个标题 —— 模型每轮读到的最后一句都是半截语法。
  // 现在往回退到最近的换行或分号，退得太远（<60%）才接受硬切。
  const cut = t.slice(0, n - 1)
  const k = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('；'))
  return `${(k > n * 0.6 ? cut.slice(0, k) : cut)}…`
}
