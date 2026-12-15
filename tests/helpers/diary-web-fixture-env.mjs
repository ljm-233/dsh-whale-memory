import { posix, win32 } from 'node:path'

/** Use only required runner OS variables; redirect every test home and credential. */
export function diaryWebFixtureEnvironment({
  home, dshHome, tempDir, relay, platform = process.platform, inherited = process.env,
}) {
  const win = platform === 'win32'
  const path = win ? win32 : posix
  const sourceKeys = win ? Object.keys(inherited) : []
  const lookup = name => {
    const key = win ? sourceKeys.find(key => key.toUpperCase() === name.toUpperCase()) : name
    return key === undefined ? undefined : inherited[key]
  }
  const env = {
    HOME: home, DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(home, '.agents'),
    TMPDIR: tempDir, TEMP: tempDir, TMP: tempDir,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    LANG: 'C.UTF-8', TERM: 'dumb', TZ: 'UTC',
    DSH_TELEMETRY_DISABLED: '1', DSH_TELEMETRY_MODE: 'DISABLED',
    NO_PROXY: '127.0.0.1,localhost',
    DEEPSEEK_BASE_URL: relay + '/v1', DEEPSEEK_API_KEY: 'not-a-credential', EMBED_URL: relay,
    // Dependency downloads belong to setup, not the synthetic DSH process.
    npm_config_offline: 'true',
  }
  for (const key of win ? ['PATH', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT'] : ['PATH']) {
    const value = lookup(key)
    if (typeof value === 'string' && value !== '') env[key] = value
  }
  if (win) {
    env.USERPROFILE = home
    env.APPDATA = path.join(home, 'AppData', 'Roaming')
    env.LOCALAPPDATA = path.join(home, 'AppData', 'Local')
    const drive = win32.parse(home).root.slice(0, 2)
    if (/^[A-Za-z]:$/.test(drive)) {
      env.HOMEDRIVE = drive
      env.HOMEPATH = home.slice(drive.length)
    }
  }
  return env
}

// Stock RC.2 keeps the trigger's accessible name even after a workspace is active.
export function diaryFixtureWorkspaceAction({
  label, expected, opened = false, hasSaved = false, hasDialog = false, hasAdd = false,
  allowCreate = false,
}) {
  const current = label?.trim()
  if (!expected) return 'unverified'
  if (current === expected) return 'keep'
  if (current && current !== 'Choose workspace') return 'unverified'
  if (!opened) return 'open-picker'
  if (hasSaved) return 'choose-saved'
  if (allowCreate && hasDialog) return 'adopt-owned'
  if (allowCreate && hasAdd) return 'open-add'
  return 'wait'
}
