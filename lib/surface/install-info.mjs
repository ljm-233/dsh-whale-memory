import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLUGIN_VERSION } from '../constants.mjs'

/**
 * Report bundle location for the host's current profile, not filesystem paths
 * or whether the running process has picked up an on-disk update.
 */
export function createInstallInfo({
  profileDir = '',
  runningPackageUrl = new URL('../../', import.meta.url),
} = {}) {
  let cache = null
  let cacheAt = 0
  return () => {
    if (cache !== null && Date.now() - cacheAt < 5000) return cache
    const remember = (status) => {
      // Legacy status consumers expect a boolean; it is only a location hint.
      // It does not certify that the host reloaded files changed in place.
      cache = Object.freeze({ running: PLUGIN_VERSION, status, synced: status === 'same-location' })
      cacheAt = Date.now()
      return cache
    }
    if (typeof profileDir !== 'string' || !isAbsolute(profileDir)) return remember('profile-unavailable')
    let installedDir, runningDir
    try {
      const currentProfile = realpathSync(profileDir)
      if (!statSync(currentProfile).isDirectory()) return remember('profile-unavailable')
      installedDir = join(currentProfile, 'node_modules', 'dsh-whale-memory')
      runningDir = realpathSync(fileURLToPath(runningPackageUrl))
    } catch {
      return remember('unverified')
    }
    try {
      if (!statSync(join(installedDir, 'package.json')).isFile()) return remember('unverified')
      const same = runningDir === realpathSync(installedDir)
      return remember(same ? 'same-location' : 'different-location')
    } catch (error) {
      return remember(error?.code === 'ENOENT' ? 'no-install' : 'unverified')
    }
  }
}
