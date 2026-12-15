// Local-only review candidate: main da7abc3, #51 overlay, and explicit blank marker.
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

export const publicFixturePin = Object.freeze({
  shape: '598501d004789d7ad742a4f1b81a4091a34118a59115d507f38004179783d70f',
  tree: 'df13451392d235c2374236961c3eb96ea695bb15',
  executable: Object.freeze(['scripts/run-embed.ps1', 'scripts/verify.sh']),
})

const gitDigest = (type, body) => createHash('sha1')
  .update(type + ' ' + body.length + '\0').update(body).digest()
const shapeDigest = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex')
const fail = () => { throw new Error('Unverified isolated diary fixture') }
const samePath = (a, b) => sep === '\\' ? a.toLowerCase() === b.toLowerCase() : a === b
const inside = (base, path) => {
  const rel = relative(base, path)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
function canonicalDir(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) fail()
  if (sep === '\\' && !/^[A-Za-z]:\\/.test(path)) fail() // no UNC/device/drive-relative roots
  const full = resolve(path)
  if (samePath(full, parse(full).root)) fail()
  const info = lstatSync(full)
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(realpathSync.native(full), full)) fail()
  return full
}

export function verifiedFixture(rootArg, trustedTemp, pin = publicFixturePin) {
  const base = canonicalDir(trustedTemp)
  // Check lexical scope first. Never stat a path supplied outside the trusted temp root.
  if (typeof rootArg !== 'string' || !isAbsolute(rootArg) || !inside(base, resolve(rootArg))) fail()
  const root = canonicalDir(rootArg)
  if (!inside(base, root)) fail()
  const executable = new Set(pin.executable)
  const layout = []
  let items = 0, bytes = 0
  function scan(dir, rel = '') {
    const entries = []
    for (const name of readdirSync(dir)) {
      if (++items > 512 || name.toLowerCase() === '.git') fail()
      const abs = join(dir, name), key = rel + name
      const info = lstatSync(abs)
      if (info.isSymbolicLink() || !samePath(realpathSync.native(abs), abs)) fail()
      if (info.isDirectory()) {
        layout.push([key, '40000', null])
        entries.push({ name, mode: '40000', children: scan(abs, key + '/') })
      } else {
        if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024 || (bytes += info.size) > 8 * 1024 * 1024) fail()
        const mode = executable.has(key) ? '100755' : '100644'
        layout.push([key, mode, info.size])
        entries.push({ name, mode, abs, size: info.size, dev: info.dev, ino: info.ino })
      }
    }
    return entries
  }
  const view = scan(root)
  layout.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  // Match the known public filenames, kinds and sizes before ever reading file content.
  if (shapeDigest(layout) !== pin.shape) fail()
  function tree(view) {
    const entries = view.map(entry => {
      let hash
      if (entry.children) hash = tree(entry.children)
      else {
        const fd = openSync(entry.abs, 'r')
        try {
          const info = fstatSync(fd)
          if (!info.isFile() || info.nlink !== 1 || info.dev !== entry.dev || info.ino !== entry.ino ||
              info.size !== entry.size) fail()
          const data = readFileSync(fd)
          if (data.length !== entry.size) fail()
          hash = gitDigest('blob', data)
        } finally {
          closeSync(fd)
        }
      }
      return {
        key: Buffer.from(entry.name + (entry.children ? '/' : '')),
        bytes: Buffer.concat([Buffer.from(entry.mode + ' ' + entry.name + '\0'), hash]),
      }
    }).sort((a, b) => Buffer.compare(a.key, b.key))
    return gitDigest('tree', Buffer.concat(entries.map(e => e.bytes)))
  }
  if (tree(view).toString('hex') !== pin.tree) fail()
  return { root, base }
}
