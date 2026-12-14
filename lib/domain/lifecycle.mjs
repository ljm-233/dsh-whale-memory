/** Disposal only. Optional integrations never patch other plugins on startup. */
const shutdownCodes = new Set([
  'WHALE_WRITER_DRAIN_FAILED',
  'WHALE_WRITER_CLOSE_FAILED',
  'WHALE_WRITER_LEASE_CLEANUP_FAILED',
])

export function registerLifecycle(ctx, { dispose }) {
  ctx.effect(() => () => {
    try { dispose() } catch (error) {
      const failures = error instanceof AggregateError ? error.errors : [error]
      const codes = [...new Set(failures.map(item =>
        shutdownCodes.has(item?.code) ? item.code : 'WHALE_MEMORY_SHUTDOWN_FAILED'))]
      // Cordis can absorb disposer exceptions without emitting a CLI error.
      // Report stable codes, not raw SQLite errors, content, or file paths.
      const message = '[whale-memory] 停机清理未完成：' + codes.join(', ')
      console.error(message)
      throw Object.assign(new Error(message), { code: codes[0] })
    }
  }, 'dsh-whale-memory: db close')
}
