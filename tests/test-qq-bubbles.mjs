import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
let client
runInNewContext(readFileSync(new URL('../client.js',import.meta.url),'utf8'), {
  window:{__ModuleLoader__:{load:({factory})=>{client=factory(id=>id==='react'?{createElement:(type,props,...children)=>({type,props,children})}:undefined)}}},
})
assert.ok(client)
const {splitBodyNode,ordinaryQqNode,inlinePieces,matchSplitBody}=client.__test
const turn=17,location={kind:'turn',turn:{turn}}
const evt=(type,data)=>({type,data:{turn,...data}})
const completed={...evt('turn/end',{reason:{kind:'completed'}}),seq:189}
// Replay the node lifecycle for both sources, without relying on a prior
// QQ-only marker or changing transport behavior.
for (const [name,source] of [
  ['DSH Web',{kind:'user'}],
  ['QQ',{kind:'user',rpcId:'qq-11111111-2222-4333-8444-555555555555'}],
]) {
  assert.equal(ordinaryQqNode.match(evt('user/message',{source})),null,name)
  assert.equal(ordinaryQqNode.match(completed).id,'17',name)
  const state=ordinaryQqNode.start(null,{event:completed,location})
  const view=ordinaryQqNode.buildViewNode({key:'k',id:'17',state})
  assert.equal(view.kind,'whale-qq-ordinary-bubble',name)
  assert.equal(view.data.turn,turn,name)
  assert.equal(view.location,location,name)
  assert.equal(view.anchorSeq,189,name)
}
assert.equal(ordinaryQqNode.match(evt('turn/end',{reason:{kind:'cancelled'}})),null)
function project(text) {
  let state=splitBodyNode.start(null,{event:evt('turn/start',{})})
  state=splitBodyNode.update({state},{event:evt('assistant/message',{message:{content:[{type:'reasoning'},{type:'text',text}]}}),location})
  state=splitBodyNode.update({state},{event:completed,location})
  return splitBodyNode.buildViewNode({key:'k',id:'17',state})
}
assert.deepEqual(Array.from(project('甲\n‹分条›\n乙').data.parts),['甲','乙'])
assert.equal(project('只是普通回复。'),null)
assert.equal(project('甲\n‹分条›\n[链接](https://example.test)'),null)
assert.deepEqual(Array.from(project('一\n‹分条›\n二\n‹分条›\n三\n‹分条›\n四\n‹分条›\n五').data.parts),['一','二','三','四','五'])
assert.equal(project('一\n‹分条›\n二\n‹分条›\n三\n‹分条›\n四\n‹分条›\n五\n‹分条›\n六'),null)
const marked = '查 `USER.md`\n‹分条›\n跑 `npm run hi_jm`\n‹分条›\n完成'
const shape = project(marked).data
assert.deepEqual(Array.from(shape.parts),['查 `USER.md`','跑 `npm run hi_jm`','完成'])
const pieces = inlinePieces(shape.parts[0])
assert.equal(pieces[0],'查 ')
assert.equal(pieces[1].type,'code')
assert.equal(pieces[1].children[0],'USER.md')
const body = {
  textContent:'查 USER.md‹分条›跑 npm run hi_jm‹分条›完成',
  closest:()=>null,
  querySelectorAll:()=>['USER.md','npm run hi_jm'].map(textContent=>({textContent,closest:()=>null})),
}
const anchor={closest:()=>({querySelectorAll:()=>[body]})}
assert.equal(matchSplitBody(anchor,shape),body)
body.querySelectorAll=()=>[]
assert.equal(matchSplitBody(anchor,shape),null,'must not hide another matching but unformatted body')
for(const example of ['未闭合 `USER.md', '```md\n内容\n```', '- `清单`', '> `引用`',
  '[链接](https://example.test) `x`', '``双反引号``', '\\`转义`', '` 前导空格`'])
  assert.equal(project('甲\n‹分条›\n'+example),null,example)
assert.equal(project('甲 `跨段\n‹分条›\n反引号`'),null)
console.log('Web and QQ ordinary bubbles, and one-pass split projection passed')
