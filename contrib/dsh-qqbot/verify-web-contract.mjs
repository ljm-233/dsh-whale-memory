import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {runInNewContext} from 'node:vm';

const root=process.argv[2];
const load=path=>import(pathToFileURL(root+'/'+path));
const {handleInbound}=await load('lib/transport/inbound.js');
const {QqInputRegistry}=await load('lib/transport/qq-input-origin.js');
const {createTurnTracker,createOutboundHandler}=await load('lib/transport/outbound.js');
let client;
runInNewContext(readFileSync(process.argv[3],'utf8'), {
  window:{__ModuleLoader__:{load:({factory})=>{client=factory(id=>id==='react'?{createElement(){}}:undefined)}}},
});
const {splitBodyNode,ordinaryQqNode}=client.__test;

const {plainReply,shapeParts}=await load('lib/transport/whale-shape.js');
const codeFence='代码示例：\n```txt\n前文\n‹分条›\n后文\n```';
const fencedMarkerCases=[
  ['closed fence',codeFence,codeFence],
  ['external delimiter','甲\n‹分条›\n'+codeFence,'甲\n\n'+codeFence],
  ['unfinished fence','代码：\n```txt\n‹分条›\n后文','代码：\n```txt\n\n后文'],
  ['inline literal','标记是 `‹分条›`。','标记是 `‹分条›`。'],
];
for (const [name,text,fallback] of fencedMarkerCases) {
  assert.equal(shapeParts(text,'auto',420),undefined,name);
  assert.equal(plainReply(text),fallback,name);
  const event=(type,data)=>({type,data:{turn:1,...data}});
  const location={kind:'turn',turn:{turn:1}};
  let state=splitBodyNode.start(null,{event:event('turn/start',{})});
  state=splitBodyNode.update({state},{event:event('assistant/message',{message:{content:[{type:'text',text}]}}),location});
  state=splitBodyNode.update({state},{event:event('turn/end',{reason:{kind:'completed'}}),location});
  assert.equal(splitBodyNode.buildViewNode({key:'k',id:'1',state}),null,name);
}

const config={messageHandlingMode:'queue',appId:'synthetic-app',textChunkLimit:420,streaming:true};
const logger={info(){},warn(){},debug(){},error(){}};
for (const [group,scope] of [[true,'group'],[false,'c2c']]) {
  for (const mode of ['split','single','split-inline','split-after-write','single-after-write']) {
    const split=mode.startsWith('split');
    const withWrite=mode.endsWith('after-write');
    const inputs=new QqInputRegistry();
    let message,record;
    const delivered=[];
    const agent={status:'idle',followup(m){message=m},whenIdle:async()=>{}};
    const sink={
      async sendMarkdown(t,x){delivered.push([t,x])},
      async sendReplyParts(t,xs){for(const x of xs) delivered.push([t,x]); return true}
    };
    const manager={
      findBySessionId:()=>record,
      getOrCreate:async (_s,_p,_sender,replyTarget)=>record={agent,replyTarget}
    };
    await handleInbound({
      message:{kind:scope,senderId:'synthetic-user',senderName:'Tester',messageId:'synthetic-id',content:'今晚怎么样？',
        ...(group?{groupOpenid:'synthetic-group'}:{})},
      state:{},bot:sink,
    },manager,config,logger,inputs,()=>true);
    assert.equal(message.source.kind,'user');
    assert.match(message.source.rpcId,/^qq-[0-9a-f-]{36}$/iu);
    const session={header:{id:'synthetic-session'}},turn=3;
    const location={kind:'turn',turn:{turn}};
    const out=createOutboundHandler(manager,sink,config,logger,undefined,undefined,
      createTurnTracker(manager,config,logger,inputs),()=>true);
    const expected=mode==='split-inline' ? ['打开 `USER.md`','再看 `foo_bar.js`','晚安']
      : split ? ['先休息一会儿','晚安'] : ['晚安'];
    const text=expected.join('\n‹分条›\n');
    const evt=(type,data)=>({type,data:{turn,...data}});
    const start=evt('turn/start',{});
    const body=evt('assistant/message',{message:{content:[{type:'text',text}]}});
    const done=evt('turn/end',{reason:{kind:'completed'}});
    const toolEvents=withWrite?[
      evt('tool/call',{name:'write',callId:'local-note',arguments:'{}'}),
      evt('tool/result',{meta:{operation:'create',path:'/synthetic/note.txt',diffs:[]},
        message:{source:{kind:'tool',callId:'local-note'},isError:false,content:[{type:'text',text:'synthetic saved'}]}}),
    ]:[];
    for(const event of [start,evt('user/message',message),...toolEvents,body,done]) out.routeSessionEvent(session,event);
    await new Promise(resolve=>setTimeout(resolve,0));
    let state=splitBodyNode.start(null,{event:start});
    for(const event of [...toolEvents,body,done]) state=splitBodyNode.update({state},{event,location});
    const web=splitBodyNode.buildViewNode({key:'k',id:'3',state});
    assert.deepEqual(delivered.map(x=>x[1]),expected);
    if (split) assert.deepEqual(Array.from(web.data.parts),expected);
    else {
      assert.equal(web,null);
      const ordinary=ordinaryQqNode.start(null,{event:done,location});
      const bubble=ordinaryQqNode.buildViewNode({key:'ordinary',id:'3',state:ordinary});
      assert.equal(bubble.kind,'whale-qq-ordinary-bubble');
      assert.equal(bubble.data.turn,turn);
      assert.deepEqual(delivered.map(x=>x[1]),['晚安']);
    }
    assert.deepEqual(delivered.map(x=>x[0].msgId),Array(expected.length).fill('synthetic-id'));
    console.log(scope, mode, split?expected.length+' QQ sends and '+expected.length+' Web projection bubbles':'1 QQ send and eligible for 1 ordinary Web bubble');
  }
}
