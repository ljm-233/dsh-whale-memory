/**
 * Draft startup contract. Not wired into plugin startup.
 *
 * The trusted host adapter must keep its file identity/writer exclusion in force
 * for the lifetime of the admitted connection. This module cannot derive that
 * proof from a filename or from node:sqlite alone.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const isId = value => typeof value === 'string' && UUID.test(value)
const deny = reason => ({ status: 'denied', reason })

/**
 * Assess a previously provisioned, pinned instance/store pair.
 *
 * Defaults still bypass this draft entirely. This function has no create,
 * adopt, restore, or fallback path. It calls `initialize` only with the same
 * guarded connection from which the adapter read the marker. All callbacks
 * are synchronous; an admitted handle transfers to the caller. A denied or
 * failed handle is closed. Diagnostics expose no paths, IDs, or SQLite text.
 */
export function admitExistingStore({ pin, adapter, initialize }) {
  if (!isId(pin?.instanceId) || !isId(pin?.storeId)) return deny('owner-not-pinned')
  const instanceId = pin.instanceId, storeId = pin.storeId

  let connection, target
  function denied(reason) {
    try { if (connection) adapter.close(connection) }
    catch { return deny('cleanup-failed') }
    return deny(reason)
  }
  try {
    target = adapter.probe()
    if (target?.state === 'missing') return deny('provisioning-required')
    if (target?.state !== 'existing' || target?.canonical !== true ||
        target?.links !== 1 || !target?.physicalIdentity) return deny('unverified-target')

    // Must fail instead of opening when the physical identity cannot be pinned.
    // Opening must neither create the main file/sidecars nor run migrations.
    connection = adapter.openGuardedExisting(target)
    if (!connection || adapter.isGuardHeld(connection, target) !== true) return denied('unverified-connection')
    const markers = adapter.readMarkers(connection)
    if (Array.isArray(markers) && markers.length === 0) return denied('owner-unrecorded')
    const row = Array.isArray(markers) && markers.length === 1 ? markers[0] : null
    if (row?.slot !== 1 || row?.version !== 1 || !isId(row?.instanceId) || !isId(row?.storeId)) {
      return denied('invalid-owner-marker')
    }
    if (row.instanceId !== instanceId || row.storeId !== storeId) return denied('owner-mismatch')
    if (adapter.isGuardHeld(connection, target) !== true) return denied('unverified-connection')
  } catch {
    return denied('verification-unavailable')
  }

  // Keep startup errors distinct from proof denial. The initialization callback
  // owns any rollback required before it throws.
  try {
    initialize(connection)
  } catch (error) {
    try { adapter.close(connection) }
    catch { throw new Error('store startup failed and guard cleanup failed', { cause: error }) }
    throw error
  }
  // Do not hand off the connection if protection ended during initialization.
  // This does not roll back any writes already performed by initialize.
  try {
    if (adapter.isGuardHeld(connection, target) !== true) return denied('unverified-connection')
  } catch {
    return denied('verification-unavailable')
  }
  return { status: 'admitted', connection }
}
