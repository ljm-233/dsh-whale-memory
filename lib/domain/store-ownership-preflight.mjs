/** Advisory, metadata-only check. Never opens or binds a memory database. */
import { realpathSync, statSync, lstatSync } from 'node:fs'
import { isAbsolute, basename, dirname, join } from 'node:path'
import { createConfigView } from '../config-view.mjs'

const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path
const physicalKey = info => info.ino === 0n ? '' : String(info.dev)+':'+String(info.ino)

function inspectTarget(profile) {
  const profileRoot = realpathSync.native(profile.profileDir)
  if (!statSync(profileRoot).isDirectory()) throw new Error('profile-not-directory')
  // Resolve relative config against the input path exactly as the plugin does.
  const cfg = createConfigView({profileDir:profile.profileDir,config:{memoryPath:profile.memoryPath}})
  const store = cfg.explicitMemory ? 'custom' : 'default'
  // Missing is not the same as inaccessible, nor is a dangling link a new DB.
  try { lstatSync(cfg.dbPath) }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error
    try {
      const parent = realpathSync.native(dirname(cfg.dbPath))
      return {profile:profileRoot,store,path:pathKey(join(parent,basename(cfg.dbPath))),status:'not-created'}
    } catch {
      if (!cfg.explicitMemory) {
        try { lstatSync(dirname(cfg.dbPath)) }
        catch (error) {
          if (error?.code === 'ENOENT') {
            // A genuinely absent default subdirectory is not an existing alias.
            return {profile:profileRoot,store,path:pathKey(join(profileRoot,basename(dirname(cfg.dbPath)),basename(cfg.dbPath))),status:'not-created'}
          }
        }
      }
      return {profile:profileRoot,store,status:'directory-not-verified'}
    }
  }
  const path = realpathSync.native(cfg.dbPath)
  const info = statSync(path,{bigint:true})
  if (!info.isFile()) return {profile:profileRoot,store,status:'not-a-file'}
  const physical = physicalKey(info)
  return {
    profile:profileRoot,store,path:pathKey(path),physical,
    status: !physical ? 'identity-unverified' : info.nlink!==1n ? 'multiple-links' : 'observed',
  }
}

export function previewStoreOwnership(profiles) {
  if (!Array.isArray(profiles) || !profiles.length || profiles.length > 32) {
    throw new TypeError('Provide 1–32 explicit profile records.')
  }
  for (const p of profiles) {
    if (!p || typeof p.profileDir!=='string' || !isAbsolute(p.profileDir) ||
        (p.memoryPath!==undefined && typeof p.memoryPath!=='string')) {
      throw new TypeError('Each record needs absolute profileDir and optional string memoryPath.')
    }
  }
  const entries = profiles.map(p=>{
    try {return inspectTarget(p)} catch {return {store:String(p.memoryPath??'').trim()?'custom':'default',status:'unavailable'}}
  })
  return entries.map((row,i)=>{
    const sharedWith = entries.flatMap((other,j)=>{
      if (j===i || !row.profile || !other.profile || pathKey(row.profile)===pathKey(other.profile)) return []
      const samePath = row.path && row.path===other.path
      const sameFile = row.physical && row.physical===other.physical
      return samePath || sameFile ? [j+1] : []
    })
    let status = row.status
    if (sharedWith.length) status = row.status==='not-created' ? 'same-intended-target' : 'shared-target'
    return {slot:i+1,store:row.store,status,sharedWith,ownership:'not-verified'}
  })
}
