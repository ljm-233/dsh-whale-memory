import assert from 'node:assert/strict'
import test from 'node:test'
import { legacyReferenceGrant, legacyRowDigest } from '../lib/domain/continuity-legacy-reader.mjs'
import { createAuthorizedLegacyContinuity, legacySessionPartition } from '../lib/domain/continuity-session-gate.mjs'

test('host private scope, owner instance, explicit binding and revocable grant must all agree before reading',()=>{
  const profileKey='synthetic-profile',instanceId='f2655f20-7875-4694-a8e6-23321ab355cc'
  const binding={session:'private-1',space:'work',kind:'private',relation:'buddy',revision:'r1'}
  const hostLifetime=new AbortController()
  let host={id:binding.session,kind:'private',space:'work',signal:hostLifetime.signal}
  let sharedStore=false, calls=0
  const row={id:42,space:'work',u:'蓝鲸日志',t:5}
  const partition=legacySessionPartition({profileKey,instanceId,...binding})
  const rowDigest=legacyRowDigest(row)
  const grant=legacyReferenceGrant(partition,'fact',rowDigest)
  const initial={enabled:true,instanceId,space:'work',approvedSessions:[binding.session],bindings:[binding],
    grants:[grant],references:[{partition,category:'fact',id:row.id,rowDigest,grant}]}
  let policy=initial
  const read=createAuthorizedLegacyContinuity({
    db:{prepare(){calls++;return {get(){return row}}}},profileKey,instanceId,checkStore:()=>!sharedStore,
    getHostSession:()=>host,getPolicy:()=>policy,now:()=>10,
  })
  const recall=()=>read(binding.session,{keyword:'蓝鲸'})
  for (const delta of [{enabled:false},{approvedSessions:[]},{instanceId:'other'},{space:'other'},
      {bindings:[]},{bindings:[binding,binding]},{bindings:[{...binding,revision:'r2'}]},{grants:[]}]) {
    policy={...initial,...delta}
    assert.deepEqual(recall(),[])
  }
  policy=initial
  for(const origin of ['group','unknown']) {
    host={...host,kind:origin}
    assert.deepEqual(recall(),[])
  }
  host={...host,kind:'private'}
  sharedStore=true
  assert.deepEqual(recall(),[])
  assert.equal(calls,0)
  sharedStore=false
  assert.equal(recall()[0].u,row.u)
  policy={...initial,grants:[]}
  assert.deepEqual(recall(),[])
  policy=initial
  hostLifetime.abort()
  assert.deepEqual(recall(),[])
  assert.equal(calls,1)
})
