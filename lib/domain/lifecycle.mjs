/** Disposal only. Optional integrations never patch other plugins on startup. */
export function registerLifecycle(ctx, { dispose }) {
  ctx.effect(() => dispose, 'dsh-whale-memory: db close')
}
