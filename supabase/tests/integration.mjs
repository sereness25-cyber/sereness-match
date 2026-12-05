import { enrollFixtureTotp } from './fixture-totp.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'
import { createProfilePhotoHandler } from '../../server/profile-photos.mjs'

const { LOCAL_API_URL: api, LOCAL_DB_URL: db, LOCAL_PUBLISHABLE_KEY: key, LOCAL_SERVICE_KEY: service } = process.env
assert.equal(new URL(api).origin,'http://127.0.0.1:54321','The suite requires the reserved local API origin')
assert.equal(new URL(db).hostname,'127.0.0.1')
assert.equal(new URL(db).port,'54322')
assert.ok(key?.startsWith('sb_publishable_') && service)

const options = { auth: { persistSession:false, autoRefreshToken:false, detectSessionInUrl:false } }
const provisioner=createClient(api,service,options)
const anonymous=createClient(api,key,options)
const accounts={}
const password=randomUUID()+'-fixture'
const fixtureNames=['alice','bob','unverified','suspended','admin']
const runSql=name=>execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-f',fileURLToPath(new URL(name,import.meta.url))],{stdio:'inherit'})
const denied=(result,label)=>assert.equal(result.error?.code,'42501',label)
const resultRows=(result,label)=>{
  assert.equal(result.error,null,label)
  return result.data
}

for (const name of fixtureNames) {
  const email='p2-'+name+'@example.com'
  const {data,error}=await provisioner.auth.admin.createUser({email,password,email_confirm:true})
  assert.equal(error,null,'provision '+name)
  const client=createClient(api,key,options)
  const auth=await client.auth.signInWithPassword({email,password})
  assert.equal(auth.error,null,'authenticate '+name)
  assert.equal(auth.data.user.id,data.user.id)
  accounts[name]={client,id:data.user.id}
}
runSql('./fixtures.sql')
runSql('./member_rls.sql')
console.log('SQL: clean migration, 9 RLS tables, fixture access, denied writes and isolation passed.')

const {alice,bob,unverified,suspended,admin}=accounts
denied(await anonymous.from('account_private').select('user_id'),'anonymous cannot read private data')
denied(await anonymous.from('profiles').select('user_id'),'anonymous cannot browse')
const migration=execFileSync('psql',[db,'-At','-c',
  "select (to_regprocedure('public.save_member_profile(integer,jsonb)') is not null)::text"],{encoding:'utf8'}).trim()==='true'
const write=(actor,target=actor)=>actor.client.from('profiles').update({bio:'forbidden'}).eq('user_id',target.id).select('bio')
if(migration) {
  const draft={nickname:'Alice',prefecture:'Tokyo',bio:'API fixture edit',visibility:'private',details:{hobbies:'Coffee'},public_fields:[]}
  const args={expected_revision:0,draft}
  const own=resultRows(await alice.client.rpc('save_member_profile',args),'own profile edit')
  assert.equal(own.bio,draft.bio)
  assert.equal(own.revision,1)
  assert.equal((await alice.client.rpc('save_member_profile',args)).error?.code,'40001')
  assert.equal((await alice.client.rpc('save_member_profile',{expected_revision:1,draft:{...draft,bio:'<b>invalid</b>'}})).error?.code,'22023')
  denied(await write(alice,bob),'other update denied')
  denied(await write(alice),'direct own update denied')
  denied(await suspended.client.rpc('save_member_profile',args),'suspended write denied')
  denied(await anonymous.rpc('read_member_profile',{target:alice.id}),'anonymous profile denied')
} else {
  const own=resultRows(await alice.client.from('profiles').update({bio:'API fixture edit'}).eq('user_id',alice.id).select('bio'),'own profile edit')
  assert.deepEqual(own,[{bio:'API fixture edit'}])
  assert.deepEqual(resultRows(await write(alice,bob),'other update has no rows'),[])
  assert.deepEqual(resultRows(await write(suspended),'suspended write returns no rows'),[])
}
assert.deepEqual(resultRows(await bob.client.from('profiles').select('bio').eq('user_id',bob.id),'verify unchanged'),[{bio:''}])
assert.deepEqual(resultRows(await alice.client.from('account_private').select('user_id'),'own private data'),[{user_id:alice.id}])
assert.deepEqual(resultRows(await alice.client.from('account_private').select('user_id').eq('user_id',bob.id),'other private data filter'),[])
denied(await alice.client.from('account_private').select('legal_name').eq('user_id',alice.id),'restricted column denied even to owner')
assert.deepEqual(resultRows(await bob.client.from('profiles').select('user_id').eq('user_id',alice.id),'private profile hidden'),[])
assert.deepEqual(resultRows(await suspended.client.from('profiles').select('user_id'),'suspended read returns no rows'),[])
assert.deepEqual(resultRows(await unverified.client.from('accounts').select('age_verified_at'),'unverified fixture'),[{age_verified_at:null}])
denied(await unverified.client.from('accounts').update({age_verified_at:new Date().toISOString()}).eq('id',unverified.id),'cannot approve own account')
denied(await unverified.client.from('verification_requests').update({status:'approved'}).eq('user_id',unverified.id),'cannot approve own review')
denied(await alice.client.from('admins').insert({auth_user_id:alice.id,is_active:true,display_name:'forbidden',role_id:randomUUID()}),'cannot self-promote')
assert.deepEqual(resultRows(await alice.client.from('admins').select('auth_user_id'),'member cannot read admin rows'),[])
assert.deepEqual(resultRows(await admin.client.from('admins').select('auth_user_id'),'admin assignment'),[{auth_user_id:admin.id}])
assert.deepEqual(resultRows(await admin.client.from('account_private').select('user_id'),'no broad admin access'),[])
console.log('API: five real local Auth sessions, owner edit, denied cross-user edits/private data, suspended access and self-escalation passed.')

if (migration) {
  const draft={nickname:'Alice',prefecture:'Tokyo',bio:'Fixture',visibility:'public',
    details:{height:165,hobbies:'Reading',occupation:'Private fixture'},public_fields:['height','hobbies']}
  const concurrent=await Promise.all([1,2].map(()=>alice.client.rpc('save_member_profile',{expected_revision:1,draft})))
  assert.equal(concurrent.filter(result=>!result.error).length,1)
  assert.equal(concurrent.filter(result=>result.error?.code==='40001').length,1)
  const visible=resultRows(await bob.client.rpc('read_member_profile',{target:alice.id}),'public profile')
  assert.deepEqual(visible.details,{height:165,hobbies:'Reading'})
  assert.ok(!('birth_date' in visible) && !('signup' in visible) && !('public_fields' in visible))
  const preview=resultRows(await alice.client.rpc('read_member_profile',{target:alice.id,preview:true}),'owner preview')
  assert.deepEqual(preview.details,visible.details)
  denied(await alice.client.rpc('profile_photo_action',{actor:alice.id,action:'list',target:alice.id}),'no direct photo service RPC')
  const handler=createProfilePhotoHandler({url:api,publishableKey:key,serviceKey:service})
  const image=await sharp({create:{width:20,height:30,channels:3,background:'#adedcf'}}).jpeg().withMetadata().toBuffer()
  const access=async (actor,query='',method='GET',body,mime)=>{
    const token=actor&&(await actor.client.auth.getSession()).data.session.access_token
    return handler(new Request(api+'/profile-photos'+query,{method,body,headers:{
      ...(token?{Authorization:'Bearer '+token}:{}),...(mime?{'Content-Type':mime}:{}),
    }}))
  }
  const put=(query='',body=image,mime='image/jpeg',actor=alice)=>access(actor,query,'POST',body,mime)
  assert.equal((await access(null)).status,401)
  assert.equal((await put('',image,'image/png')).status,415)
  assert.equal((await put('',image.subarray(0,30))).status,415)
  assert.equal((await put('',Buffer.alloc(5*1024*1024+1))).status,413)
  assert.equal((await put('',image,'image/jpeg',suspended)).status,404)
  const created=await put()
  assert.equal(created.status,201)
  const {id}=await created.json()
  assert.deepEqual(await (await access(alice)).json(),[id])
  assert.deepEqual(await (await access(bob,'?target='+alice.id)).json(),[])
  assert.equal((await access(bob,'?photo='+id)).status,404)
  assert.equal((await access(bob,'?photo='+id,'DELETE')).status,404)
  assert.ok((await bob.client.storage.from('profile-photos').download(alice.id+'/'+id+'.webp')).error)
  const ownImage=await access(alice,'?photo='+id)
  assert.equal(ownImage.status,200)
  const metadata=await sharp(Buffer.from(await ownImage.arrayBuffer())).metadata()
  assert.equal(metadata.format,'webp')
  assert.equal(metadata.exif,undefined)
  execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-c',
    "update public.profile_photos set moderation_status='approved' where user_id='"+alice.id+"'"],{stdio:'ignore'})
  assert.equal((await access(bob,'?photo='+id)).status,200)
  const evidenceReady=execFileSync('psql',[db,'-At','-c',
    "select to_regprocedure('public.begin_photo_report(uuid,uuid)') is not null"],{encoding:'utf8'}).trim()==='t'
  let preserved
  if(evidenceReady){
    const reportRequest='?photo='+id+'&report='+randomUUID()
    const original=await access(bob,'?photo='+id)
    const result=await access(bob,reportRequest,'POST')
    assert.equal(result.status,201)
    preserved={id:(await result.json()).id,bytes:Buffer.from(await original.arrayBuffer())}
    const replay=await access(bob,reportRequest,'POST')
    assert.equal((await replay.json()).id,preserved.id)
    assert.ok((await bob.client.storage.from('report-photo-evidence').download(preserved.id+'.webp')).error)
    const operation=randomUUID()
    const fixtureReservation=resultRows(await bob.client.rpc('begin_photo_report',{p_photo:id,p_operation:operation}),'reserve recovery fixture')
    const claim=resultRows(await provisioner.rpc('claim_photo_evidence',{p_evidence:fixtureReservation.evidence,p_actor:bob.id}),'claim recovery fixture')
    assert.equal((await access(bob,'?photo='+id+'&report='+operation,'POST')).status,409)
    assert.equal((await provisioner.storage.from('report-photo-evidence').upload(claim.destination,preserved.bytes,{
      contentType:'image/webp',upsert:false,
    })).error,null)
    const badFinalize=await provisioner.rpc('finish_photo_evidence',{
      p_evidence:fixtureReservation.evidence,p_lease:claim.lease,p_sha:'invalid',p_bytes:preserved.bytes.length,
    })
    assert.ok(badFinalize.error,'database rejects an invalid hash after Storage succeeded')
    execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-c',
      "update member_private.report_photo_objects set lease_until=now()-interval '1 minute' where evidence_id='"+fixtureReservation.evidence+"'"],{stdio:'ignore'})
    const recovered=await access(bob,'?photo='+id+'&report='+operation,'POST')
    assert.equal(recovered.status,201)
    assert.equal((await recovered.json()).id,fixtureReservation.evidence)
    const expired=await provisioner.rpc('finish_photo_evidence',{
      p_evidence:fixtureReservation.evidence,p_lease:claim.lease,p_error:'storage',
    })
    assert.equal(expired.data,false,'expired writer cannot replace the ready state')

  }

  resultRows(await bob.client.rpc('block_member',{p_target:alice.id}),'block profile owner')
  assert.equal((await access(bob,'?photo='+id)).status,404)
  assert.equal(resultRows(await bob.client.rpc('read_member_profile',{target:alice.id}),'blocked profile'),null)
  resultRows(await bob.client.rpc('unblock_member',{p_target:alice.id}),'unblock profile owner')
  assert.equal((await put('?replace='+id,image.subarray(0,30))).status,415)
  assert.deepEqual(await (await access(alice)).json(),[id])
  const changed=await put('?replace='+id)
  assert.equal(changed.status,201)
  const replacement=(await changed.json()).id
  if(preserved){
    const backup=await provisioner.storage.from('report-photo-evidence').download(preserved.id+'.webp')
    assert.equal(backup.error,null)
    assert.deepEqual(Buffer.from(await backup.data.arrayBuffer()),preserved.bytes)
    const reviewerId=execFileSync('psql',[db,'-At','-c',
      "select id from public.admins where auth_user_id='"+admin.id+"'"],{encoding:'utf8'}).trim()
    const reportId=execFileSync('psql',[db,'-At','-c',
      "select report_id from public.report_evidence where id='"+preserved.id+"'"],{encoding:'utf8'}).trim()
    assert.match(reviewerId,/^[a-f0-9-]{36}$/)
    assert.match(reportId,/^[a-f0-9-]{36}$/)
    execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-c',
      "insert into public.admin_role_permissions(role_id,permission_id) select a.role_id,p.id "+
      "from public.admins a cross join public.admin_permissions p where a.id='"+reviewerId+
      "' and p.code='reports.evidence.read' on conflict do nothing; update public.reports set assigned_admin_id='"+
      reviewerId+"' where id='"+reportId+"'"],{stdio:'ignore'})
    const read=actor=>access(actor,'?evidence-read=1','POST',JSON.stringify({report:reportId,reason:'Fictional photo review'}),'application/json')
    assert.equal((await read(bob)).status,403)
    assert.equal((await read(admin)).status,403)
    await enrollFixtureTotp(admin.client)
    const evidence=await read(admin)
    assert.equal(evidence.status,200)
    assert.deepEqual(Buffer.from(await evidence.arrayBuffer()),preserved.bytes)
    const recoverySql=statement=>execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-At','-c',statement],{encoding:'utf8'}).trim()
    recoverySql('insert into member_private.admin_mfa_recovery_gate values(true)')
    try {
      const requestId=resultRows(await admin.client.rpc('request_admin_mfa_recovery'),'open recovery')
      const denied=await read(admin)
      assert.equal(denied.status,403)
      assert.match(denied.headers.get('content-type'),/^application\/json/)
      const token=resultRows(await admin.client.rpc('issue_admin_mfa_recovery_session',{p_request:requestId}),'recovery token')
      assert.equal(resultRows(await admin.client.rpc('admin_mfa_recovery_status',
        {p_request:requestId,p_action:'cancel',p_recovery_token:token}),'cancel recovery'),'cancelled')
      const restored=await read(admin)
      assert.equal(restored.status,200)
      assert.deepEqual(Buffer.from(await restored.arrayBuffer()),preserved.bytes)
      console.log('A1-01 photo evidence: authorized bytes, recovery denial and bytes after cancellation')
    } finally {
      recoverySql('delete from member_private.admin_mfa_recovery_gate')
    }
    execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-c',
      "update public.reports set assigned_admin_id=null where id='"+reportId+"'"],{stdio:'ignore'})
    assert.equal((await read(admin)).status,403)

  }
  assert.equal((await access(alice,'?photo='+id)).status,404)
  const second=(await (await put()).json()).id
  const reorderBody=JSON.stringify({expected:[replacement,second],order:[second,replacement]})
  assert.equal((await access(alice,'','PUT',reorderBody,'application/json')).status,200)
  assert.equal((await access(alice,'','PUT',reorderBody,'application/json')).status,404)
  assert.deepEqual(await (await access(alice)).json(),[second,replacement])
  assert.equal((await access(alice,'?photo='+second,'DELETE')).status,200)
  assert.deepEqual(await (await access(alice)).json(),[replacement])
  for(let i=0;i<4;i++) assert.equal((await put()).status,201)
  const photoRace=await Promise.all([put(),put()])
  assert.deepEqual(photoRace.map(result=>result.status).sort(),[201,404])
  assert.equal((await put()).status,404)
  assert.equal((await (await access(alice)).json()).length,6)
  const otherDevice=createClient(api,key,options)
  const sameMember=await otherDevice.auth.signInWithPassword({email:'p2-bob@example.com',password})
  assert.equal(sameMember.error,null)
  const token=sameMember.data.session.access_token
  const sessionId=JSON.parse(Buffer.from(token.split('.')[1],'base64url')).session_id
  assert.match(sessionId,/^[a-f0-9-]{36}$/)
  execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-c',"delete from auth.sessions where id='"+sessionId+"'"],{stdio:'ignore'})
  assert.equal((await handler(new Request(api+'/profile-photos?target='+alice.id,{headers:{
    Authorization:'Bearer '+token,
  }}))).status,401)

}

if(execFileSync('psql',[db,'-At','-c',
  "select (to_regprocedure('public.discover_members(jsonb,text,text,integer,uuid)') is not null)::text"],
{encoding:'utf8'}).trim()==='true') {
  const browse=(client,params={})=>client.rpc('discover_members',params)
  const expectItems=async(client,params={})=>resultRows(await browse(client,params),'search result')
  const actorSql=statement=>execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-c',statement],{stdio:'ignore'})
  denied(await browse(anonymous),'anonymous discovery denied')
  denied(await browse(suspended.client),'suspended discovery denied')
  denied(await browse(bob.client,{filters:{height_min:120}}),'no advanced search entitlement')
  assert.equal((await browse(bob.client,{filters:{birth_date:'1990-01-01'}})).error?.code,'22023')
  assert.equal((await browse(bob.client,{filters:{age_min:45,age_max:20}})).error?.code,'22023')
  assert.equal((await browse(bob.client,{page_size:25})).error?.code,'22023')
  assert.equal((await browse(bob.client,{cursor_token:randomUUID()})).error?.code,'22023')
  actorSql("insert into public.entitlements(user_id,feature_code,source) values ('"+bob.id+"','unlock_advanced_search','subscription')")
  actorSql("update public.profiles set visibility='public' where user_id='"+unverified.id+"'")
  actorSql("update public.account_private set relationship_purpose='dating',marital_history='never',"+
    "profile_public_fields=array_append(profile_public_fields,'purpose') where user_id='"+alice.id+"'")
  const combined=await expectItems(bob.client,{filters:{purpose:'dating',hobbies:'Reading',height_min:155}})
  assert.equal(combined.items[0]?.user_id,alice.id)
  assert.ok(!('birth_date' in combined.items[0]) && !('occupation' in combined.items[0]))
  assert.equal((await expectItems(bob.client,{filters:{occupation:'Private fixture'}})).items.length,0)
  assert.equal((await expectItems(bob.client,{filters:{marital_history:'never'}})).items.length,0)
  const first=await expectItems(bob.client,{page_size:1,ordering:'newest'})
  assert.ok(first.next_cursor)
  assert.equal((await browse(alice.client,{page_size:1,ordering:'newest',cursor_token:first.next_cursor})).error?.code,'22023')
  assert.equal((await browse(bob.client,{page_size:1,ordering:'region',cursor_token:first.next_cursor})).error?.code,'22023')
  const second=await expectItems(bob.client,{page_size:1,ordering:'newest',cursor_token:first.next_cursor})
  assert.notEqual(first.items[0].user_id,second.items[0].user_id)
  assert.equal(second.next_cursor,null)
  resultRows(await alice.client.rpc('block_member',{p_target:bob.id}),'block peer')
  assert.ok(!(await expectItems(bob.client)).items.some(item=>item.user_id===alice.id))
  assert.ok(!(await expectItems(alice.client)).items.some(item=>item.user_id===bob.id))
  resultRows(await alice.client.rpc('unblock_member',{p_target:bob.id}),'unblock peer')
  actorSql("update public.accounts set registration_completed=false where id='"+unverified.id+"'")
  denied(await browse(unverified.client),'unfinished member discovery denied')
  assert.ok(!(await expectItems(bob.client)).items.some(item=>item.user_id===unverified.id))
}
