import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createPageReader } from '../lib/web.mjs'

const publicFixture = '93.184.216.34'
const publicV6Fixture = '2606:4700::1111'
const response = (statusCode,headers,body=[]) => Object.assign(Readable.from(body),{statusCode,headers})

test('private, local and reserved addresses are rejected before transport', async () => {
  const make = answers => createPageReader({
    resolveHost:async()=>answers,
    request:()=>assert.fail('policy rejected destination must not reach transport'),
  })
  for (const blocked of ['127.0.0.1','10.0.0.1','100.64.1.1','169.254.1.1','192.168.1.2','198.18.0.2','224.0.0.1','168.63.129.16','::1','fc00::1','fe80::1','::ffff:127.0.0.1','2001:db8::1']) {
    assert.equal((await make([blocked])('https://fixture.test/')).reason,'non-public-address')
  }
  assert.equal((await make([])('https://fixture.test/')).reason,'dns-failed')
  assert.equal((await make([publicFixture,'192.168.1.2'])('https://fixture.test/')).reason,'non-public-address')
})

test('public fetch keeps the checked address and original hostname', async () => {
  for(const ip of [publicFixture,publicV6Fixture]) {
    const reader=createPageReader({
      resolveHost:async host=>{assert.equal(host,'fixture.test'); return [ip]},
      request(secure,opts) {
        assert.equal(secure,true); assert.equal(opts.hostname,'fixture.test')
        assert.equal(opts.path,'/docs?q=1'); assert.equal(opts.headers.host,'fixture.test')
        assert.equal(opts.agent,false)
        opts.lookup('fixture.test',{all:true},(e,records)=>{
          assert.equal(e,null); assert.deepEqual(records,[{address:ip,family:opts.family}])
        })
        return response(200,{},['<p>Working page</p>'])
      },
    })
    const result=await reader('https://fixture.test/docs?q=1')
    assert.deepEqual(result,{ok:true,status:200,url:'https://fixture.test/docs?q=1',text:'Working page',bytes:19})
  }
})

test('every redirect is resolved and checked before requesting it', async () => {
  let fetches=0
  const checked=[]
  const read=createPageReader({
    resolveHost:async host=>{
      checked.push(host)
      return host==='approved.test' ? [publicFixture] : ['192.168.1.2']
    },
    request:()=>{++fetches; return response(302,{location:'https://blocked.test/elsewhere'})},
  })
  assert.equal((await read('https://approved.test/')).reason,'non-public-address')
  assert.deepEqual(checked,['approved.test','blocked.test'])
  assert.equal(fetches,1)
  const repeat = createPageReader({resolveHost:async()=>[publicFixture],
    request:()=>response(302,{location:'/again'})})
  assert.equal((await repeat('https://approved.test/')).reason,'too-many-redirects')
})

test('response accumulation obeys the cap with or without a size header', async () => {
  const declared = createPageReader({resolveHost:async()=>[publicFixture],
    request:()=>response(200,{'content-length': 1024*1024+1})})
  assert.equal((await declared('https://fixture.test/')).reason,'response-too-large')
  let chunks=0
  async function *body() {
    for(let i=0;i<8;i++) {++chunks; yield Buffer.alloc(300*1024)}
  }
  const streamed=createPageReader({resolveHost:async()=>[publicFixture],request:()=>response(200,{},body())})
  assert.equal((await streamed('https://fixture.test/')).reason,'response-too-large')
  assert.ok(chunks<8)
})

test('deadline and stopped DNS never fall back to another transport', async () => {
  const read=createPageReader({
    resolveHost:async (_host,signal)=>{
      await new Promise(resolve=>setTimeout(resolve,16))
      assert.ok(signal.aborted)
      return [publicFixture]
    },
    request:()=>assert.fail('expired request reached transport'),
  })
  assert.equal((await read('https://fixture.test/',{timeoutMs:2})).reason,'timeout')
})
