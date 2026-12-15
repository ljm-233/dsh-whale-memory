/** Standalone RC.2 Web experiment. No host data, transport, storage, or model hooks. */
window.__ModuleLoader__.load({
  id: 'dsh-whale-web-presend-preview-experiment',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const name = 'dsh-whale-web-presend-preview-experiment'
    const heading = '仅预览 · 未发送'
    const maxDraftLength = 1100

    function parsePreviewDraft(value) {
      if (typeof value !== 'string' || value.length > maxDraftLength) return { error: '草稿过长' }
      const text = value.replace(/\r\n/gu, '\n')
      if (/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(text)) return { error: '草稿包含不支持的控制字符' }
      const parts = text.split(/(?:^|\n)[ \t]*‹分条›[ \t]*(?=\n|$)/gu).map(part => part.trim())
      if (![2, 3].includes(parts.length) || parts.some(part => !part))
        return { error: '请把 ‹分条› 单独放在一行，分成两条或三条非空文字' }
      if (parts.some(part => part.length > 500) || parts.join('').length > 900)
        return { error: '每条至多 500 字符，合计至多 900 字符' }
      return { parts }
    }

    function Preview() {
      const [open, setOpen] = React.useState(false)
      const [text, setText] = React.useState('')
      const [result, setResult] = React.useState(null)
      const close = () => { setOpen(false); setText(''); setResult(null) }

      if (!open) return h('button', { type: 'button', onClick: () => setOpen(true) }, '分条预览')

      return h('section', {
        'aria-label': '发送前分条预览',
        style: { border: '1px solid currentColor', borderRadius: 8, padding: 8, margin: '4px 0' },
        onKeyDown: event => {
          // Keep Enter and host composer shortcuts out of the real send path.
          event.stopPropagation()
          if (event.key === 'Escape') { event.preventDefault(); close() }
        },
        // Native textarea editing still applies; do not read the clipboard or intake files.
        onPaste: event => event.stopPropagation(),
        onDrop: event => { event.preventDefault(); event.stopPropagation() },
      },
      h('strong', null, heading),
      h('p', null, '只预览你在这里输入或粘贴的文字。把 ‹分条› 单独放一行。'),
      h('textarea', {
        'aria-label': '分条预览草稿',
        rows: 3, maxLength: maxDraftLength, value: text,
        autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'none', spellCheck: false,
        style: { width: '100%', display: 'block' },
        onChange: event => { setText(event.target.value); setResult(null) },
      }),
      h('button', { type: 'button', onClick: () => setResult(parsePreviewDraft(text)) }, '查看预览'),
      h('button', { type: 'button', onClick: close }, '取消预览'),
      result?.error ? h('p', { role: 'status' }, result.error) : null,
      result?.parts ? h('ol', { 'aria-label': '未发送条目' },
        ...result.parts.map((part, i) => h('li', { key: i, style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, part))) : null)
    }

    function apply(ctx) {
      const slots = ctx?.slots
      if (typeof slots?.inject !== 'function' || typeof slots.register !== 'function') return
      // A host without this public dock never activates the contribution.
      slots.inject('conversation.input.dock', () => slots.register({
        name: 'conversation.input.dock', id: name, order: 40,
        inject: sessionId => ({ sessionId }),
      }, ({ sessionId }) => typeof sessionId === 'string' && sessionId
        ? h(Preview, { key: sessionId })
        : null))
    }
    return { name, inject: ['slots'], apply, __test: { parsePreviewDraft } }
  },
})
