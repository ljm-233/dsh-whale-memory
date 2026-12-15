/** Use only DSH's admitted peer, never HTTP headers or bodies, to establish ownership. */
export function admitWebOwner(ctx, request, suppliedPeer) {
  try {
    let peer = suppliedPeer
    if (peer === undefined) {
      const admission = ctx.get?.('connection')?.admit?.(request)
      if (admission?.rejection === 401) return { code: 401 }
      if (!admission || 'rejection' in admission) return { code: 403 }
      peer = admission.peer
    }
    return peer?.principal?.kind === 'owner' && !peer.signal?.aborted
      ? { code: 200, peer } : { code: 403 }
  } catch {
    return { code: 403 }
  }
}

/** Recheck the admitted owner's lifetime before committing diagnostics. */
export function sendOwnerDiagnostics(ctx, request, response, peer, details) {
  const { code } = admitWebOwner(ctx, request, peer)
  if (code !== 200) return response.writeHead(code, { 'cache-control': 'no-store' }).end()
  const body = JSON.stringify(details)
  return response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  }).end(body)
}

export function registerOwnerRoute(ctx, route) {
  return ctx.webServer.register({
    ...route,
    auth: 'required',
    handler(request, response, suppliedPeer) {
      const { code, peer } = admitWebOwner(ctx, request, suppliedPeer)
      if (code !== 200) return response.writeHead(code, { 'cache-control': 'no-store' }).end()
      return route.handler(request, response, peer)
    },
  })
}
