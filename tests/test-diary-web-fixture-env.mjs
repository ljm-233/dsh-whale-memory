import assert from 'node:assert/strict'
import test from 'node:test'
import { win32 } from 'node:path'
import { diaryFixtureWorkspaceAction, diaryWebFixtureEnvironment } from './helpers/diary-web-fixture-env.mjs'

const relay='http://127.0.0.1:17898'
const names=['OPENAI_API_KEY','GITHUB_TOKEN','NODE_AUTH_TOKEN','HTTPS_PROXY']
const fixtures={home:'Fixture home',dshHome:'harness',tempDir:'temporary'}

test('Windows fixture replaces OS and app directories and retains only allowed runner variables', () => {
  const paths=Object.fromEntries(Object.entries(fixtures).map(([key,value])=>[key,win32.join('D:/','runner temp','日记 fixture',value)]))
  const inherited={
    Path:'runner-path', SYSTEMROOT:'C:/Windows', pathext:'.EXE;.CMD', ComSpec:'C:/Windows/System32/cmd.exe',
    UserProfile:'real-user', APPDATA:'real-roaming', LOCALAPPDATA:'real-local',
    DSH_HOME:'other-harness', DSH_AGENTS_HOME:'other-agents', DEEPSEEK_API_KEY:'untrusted-key',
  }
  for(const key of names) Object.defineProperty(inherited,key,{
    enumerable:true, get(){throw new Error('disallowed environment value read')},
  })
  const env=diaryWebFixtureEnvironment({...paths,relay,platform:'win32',inherited})
  assert.equal(env.HOME,paths.home)
  assert.equal(env.USERPROFILE,paths.home)
  assert.equal(win32.join(env.HOMEDRIVE+'/',env.HOMEPATH),paths.home)
  assert.equal(env.APPDATA,win32.join(paths.home,'AppData','Roaming'))
  assert.equal(env.LOCALAPPDATA,win32.join(paths.home,'AppData','Local'))
  assert.equal(env.DSH_HOME,paths.dshHome)
  assert.equal(env.DSH_AGENTS_HOME,win32.join(paths.home,'.agents'))
  assert.equal(env.TEMP,paths.tempDir)
  assert.equal(env.PATH,'runner-path')
  assert.equal(env.SystemRoot,'C:/Windows')
  assert.equal(env.PATHEXT,'.EXE;.CMD')
  assert.equal(env.DEEPSEEK_API_KEY,'not-a-credential')
  assert.equal(env.DEEPSEEK_BASE_URL,relay+'/v1')
  assert.equal(env.npm_config_offline,'true')
  for(const key of [...names,'Path']) assert.equal(Object.hasOwn(env,key),false)
})

test('POSIX fixture does not retain the caller home, proxies or provider config', () => {
  const env=diaryWebFixtureEnvironment({
    home:'/tmp/fixture home',dshHome:'/tmp/fixture dsh',tempDir:'/tmp/fixture temp',relay,platform:'linux',
    inherited:{PATH:'/usr/local/bin:/usr/bin',Path:'not-used',USERPROFILE:'not-used',HOME:'not-used',HTTPS_PROXY:'not-used'},
  })
  assert.equal(env.PATH,'/usr/local/bin:/usr/bin')
  assert.equal(env.HOME,'/tmp/fixture home')
  assert.equal(env.DSH_AGENTS_HOME,'/tmp/fixture home/.agents')
  assert.equal(env.TMPDIR,'/tmp/fixture temp')
  assert.equal(env.EMBED_URL,relay)
  for(const key of [...names,'USERPROFILE','Path']) assert.equal(Object.hasOwn(env,key),false)
})

test('fixed Choose workspace aria-label does not imply an unselected workspace',()=>{
  const base={expected:'Default workspace',allowCreate:true}
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'Default workspace'}),'keep')
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'Choose workspace'}),'open-picker')
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'Choose workspace',opened:true,hasSaved:true,hasAdd:true}),'choose-saved')
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'Choose workspace',opened:true,hasAdd:true}),'open-add')
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'Choose workspace',opened:true,hasDialog:true}),'adopt-owned')
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'other',opened:true,hasDialog:true}),'unverified')
})
test('restart must reuse known workspace and cannot fall back to a new folder',()=>{
  const base={expected:'fixture-reviewed-home',allowCreate:false,opened:true}
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'fixture-reviewed-home'}),'keep')
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'Choose workspace',hasSaved:true}),'choose-saved')
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'Choose workspace',hasDialog:true,hasAdd:true}),'wait')
  assert.equal(diaryFixtureWorkspaceAction({...base,label:'different',hasSaved:true}),'unverified')
  assert.equal(diaryFixtureWorkspaceAction({...base,expected:undefined,label:'Choose workspace',hasSaved:true}),'unverified')
})
