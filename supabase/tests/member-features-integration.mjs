import { createVerificationHandler } from '../../server/verification.mjs'
import sharp from 'sharp'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@supabase/supabase-js'
import { enrollFixtureTotp } from './fixture-totp.mjs'

const { LOCAL_API_URL: url, LOCAL_DB_URL: db, LOCAL_PUBLISHABLE_KEY: key, LOCAL_SERVICE_KEY: serviceKey } = process.env
assert.equal(new URL(url).origin, 'http://127.0.0.1:54321')
assert.equal(new URL(db).host, '127.0.0.1:54322')
const options = { auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, serviceKey, options)
const anon = createClient(url, key, options)
const sql = statement => execFileSync('psql', [db, '-v', 'ON_ERROR_STOP=1', '-At', '-c', statement], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
}).trim()
const id = value => {
  assert.match(value, /^[a-f0-9-]{36}$/)
  return "'" + value + "'::uuid"
}
const ok = (reply, label) => {
  assert.equal(reply.error?.code, undefined, label ?? reply.error?.message)
  return reply.data
}
const denied = (reply, label) => assert.equal(reply.error?.code, '42501', label)
async function fixture(handle) {
  const email = 'feature-' + handle + '@example.com'
  const password = randomUUID() + '-fixture'
  const { user } = ok(await service.auth.admin.createUser({ email, password, email_confirm: true }))
  const client = createClient(url, key, options)
  ok(await client.auth.signInWithPassword({ email, password }))
  sql("insert into public.accounts(id,status,registration_completed,last_active_at) values (" + id(user.id) + ",'active',true,now()); " +
    "insert into public.profiles(user_id,nickname,visibility) values (" + id(user.id) + ",'Fictional','public')")
  return { id: user.id, client, email, password }
}
const [free, premium, woman, support, ...viewers] = await Promise.all(
  ['free','premium','woman','support','viewer1','viewer2','viewer3','viewer4','viewer5','viewer6','viewer7'].map(fixture),
)
const [first, stopped, withdrawn] = viewers
for (const [member, source] of [[premium, 'subscription'], [woman, 'gender_policy'], [support, 'subscription']]) {
  sql("insert into public.entitlements(user_id,feature_code,source) values (" + id(member.id) +
    ",'unlimited_footprints','" + source + "')")
}
const get = (u, name, args) => u.client.rpc(name, args)
const patch = (u, name, value) => get(u, name, { p_patch: value })
const view = (u, target) => get(u, 'record_footprint', { p_target: target.id })
const favorite = (u, target) => get(u, 'add_favorite', { p_target: target.id })
const favoriteRows = async u => ok(await get(u, 'get_favorites')).items.map(row=>({target_user_id:row.peer.user_id}))
const footprints = async (u, args) => ok(await get(u, 'get_footprints', args)).items.map(row=>({viewer_id:row.peer.user_id,last_viewed_at:row.at}))

assert.equal(sql("select count(*) from pg_class where relnamespace='public'::regnamespace and relrowsecurity " +
  "and relname in ('user_settings','notification_settings','footprints','favorites')"), '4')
assert.equal(sql("select count(*) from (values ('user_settings'),('notification_settings'),('footprints'),('favorites')) t(name) " +
  "where not has_table_privilege('authenticated','public.'||name,'SELECT,INSERT,UPDATE,DELETE')"), '4')
assert.equal(sql("select has_function_privilege('anon','public.get_footprints(integer,timestamptz,uuid)','execute')::text"), 'false')
assert.deepEqual(ok(await get(free, 'get_user_settings')), {
  visibility: 'public',show_last_active: true,leave_footprints: true,introduction_opt_in: false,
})
assert.deepEqual(ok(await get(free, 'get_notification_settings')), {
  like_enabled: true,match_enabled: true,message_enabled: true,like_push_enabled: false,
  match_push_enabled: false,message_push_enabled: false,show_message_preview: false,
})
denied(await anon.rpc('get_user_settings'), 'anonymous settings')
denied(await anon.rpc('get_footprints'), 'anonymous footprints')
denied(await anon.rpc('add_favorite', { p_target: free.id }), 'anonymous favorite')
assert.equal(ok(await patch(free,'update_user_settings',{show_last_active:false})).show_last_active,false)
assert.equal(ok(await get(first,'get_user_settings')).show_last_active,true)
assert.equal(ok(await patch(free,'update_notification_settings',{like_enabled:false,match_push_enabled:true})).match_push_enabled,true)
assert.equal(ok(await get(free,'get_notification_settings')).like_enabled,false)
for (const key of ['user_id','status','plan','private_mode','age_verified_at','identity_verified_at','is_admin','unlimited_footprints']) {
  assert.equal((await patch(free,'update_user_settings',{[key]:true})).error?.code,'22023')
}
assert.equal((await patch(free,'update_notification_settings',{like_enabled:'true'})).error?.code,'22023')
assert.ok((await get(first,'get_user_settings',{p_user_id:free.id})).error)
assert.ok((await get(first,'record_footprint',{p_target:free.id,p_actor:premium.id})).error)
for (const table of ['user_settings','notification_settings','footprints','favorites']) {
  denied(await first.client.from(table).select('*'), 'raw read denied: ' + table)
}
denied(await first.client.from('user_settings').update({show_last_active:true}).eq('user_id',free.id))
denied(await first.client.from('footprints').insert({viewer_id:free.id,target_user_id:first.id}))
denied(await first.client.from('favorites').insert({user_id:free.id,target_user_id:first.id}))

ok(await view(free,free))
assert.deepEqual(await footprints(free),[])
ok(await view(first,free))
const initial = (await footprints(free))[0]
await delay(10)
ok(await view(first,free))
const latest = (await footprints(free))[0]
assert.ok(Date.parse(latest.last_viewed_at)>Date.parse(initial.last_viewed_at))
ok(await patch(first,'update_user_settings',{leave_footprints:false}))
ok(await view(first,premium))
assert.deepEqual(await footprints(premium),[])
ok(await patch(first,'update_user_settings',{leave_footprints:true}))
for (const target of [free,premium,woman,support]) {
  for (const viewer of viewers) ok(await view(viewer,target))
}
const freeTop = await footprints(free,{p_limit:50})
assert.equal(freeTop.length,5)
assert.deepEqual(freeTop.map(row=>row.viewer_id),viewers.slice(2).reverse().map(u=>u.id))
const last = freeTop.at(-1)
assert.deepEqual(await footprints(free,{p_before:last.last_viewed_at,p_before_user:last.viewer_id}),[])
for (const target of [premium,woman,support]) {
  const page = await footprints(target,{p_limit:4})
  const tail = page.at(-1)
  const next = await footprints(target,{p_limit:4,p_before:tail.last_viewed_at,p_before_user:tail.viewer_id})
  assert.equal(page.length,4)
  assert.equal(next.length,3)
  assert.equal(new Set([...page,...next].map(row=>row.viewer_id)).size,7)
}
assert.equal((await patch(free,'update_user_settings',{visibility:'private'})).error?.code,'22023')
sql("update public.profiles set visibility='private' where user_id="+id(free.id))
denied(await view(first,free),'private target')
assert.deepEqual(ok(await first.client.from('profiles').select('user_id').eq('user_id',free.id)),[])
sql("update public.profiles set visibility='public' where user_id="+id(free.id))

const before = ok(await get(free,'get_daily_like_balance'))[0].used_count
for (const owner of [free,premium,woman,support]) {
  await Promise.all([favorite(owner,first),favorite(owner,first)]).then(replies=>replies.forEach(reply=>ok(reply)))
  assert.deepEqual((await favoriteRows(owner)).map(row=>row.target_user_id),[first.id])
}
assert.deepEqual(await favoriteRows(first),[])
assert.equal(ok(await get(free,'get_daily_like_balance'))[0].used_count,before)
assert.equal(sql('select count(*) from public.likes where sender_id='+id(free.id)),'0')
assert.equal(sql('select count(*) from public.matches where '+id(free.id)+' in (user_a_id,user_b_id)'),'0')
ok(await get(premium,'remove_favorite',{p_target:first.id}))
assert.deepEqual(await favoriteRows(premium),[])

ok(await favorite(first,free))
ok(await view(first,free))
assert.equal((await footprints(free))[0].viewer_id,first.id)
ok(await get(free,'block_member',{p_target:first.id}))
denied(await favorite(first,free),'blocked favorite')
denied(await view(first,free),'blocked profile')
assert.deepEqual(await favoriteRows(free),[])
assert.deepEqual(await favoriteRows(first),[])
assert.ok(!(await footprints(free)).some(row=>row.viewer_id===first.id))
ok(await get(free,'unblock_member',{p_target:first.id}))
assert.deepEqual(await favoriteRows(free),[])
assert.ok(!(await footprints(free)).some(row=>row.viewer_id===first.id))
ok(await view(first,free))
assert.equal((await footprints(free))[0].viewer_id,first.id)
ok(await favorite(free,first))
assert.equal((await favoriteRows(free)).length,1)

sql("update public.accounts set status='suspended' where id="+id(stopped.id))
sql("update public.accounts set status='withdrawn' where id="+id(withdrawn.id))
for (const unavailable of [stopped,withdrawn]) {
  denied(await get(unavailable,'get_user_settings'))
  denied(await patch(unavailable,'update_user_settings',{show_last_active:false}))
  denied(await view(unavailable,free))
  denied(await view(free,unavailable))
  denied(await favorite(free,unavailable))
  assert.ok(!(await footprints(premium)).some(row=>row.viewer_id===unavailable.id))
}
const auth = ok(await free.client.auth.getSession())
await free.client.auth.signOut({scope:'local'})
const headers={apikey:key,Authorization:'Bearer '+auth.session.access_token,'Content-Type':'application/json'}
const revoked=await fetch(url+'/rest/v1/rpc/get_footprints',{method:'POST',headers,body:'{}'})
assert.equal(revoked.status,403)
const raw=await fetch(url+'/rest/v1/favorites?select=*',{headers})
assert.equal(raw.status,403)
sql("update public.entitlements set revoked_at=now() where user_id="+id(premium.id))
assert.ok((await footprints(premium)).length<=5)
console.log('Phase 10 SQL grants and authenticated API passed: defaults, strict fields, footprints, paging, favorites and blocking.')


  // Hold the writer open until PostgreSQL reports the independent RPC waiting.
  async function race(statement, invoke, waitFor) {
    const writer = spawn('psql', [db, '-XqAt', '-v', 'ON_ERROR_STOP=1'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    const closed = once(writer, 'exit')
    const ready = new Promise(resolve => {
      let output = ''
      writer.stdout.on('data', chunk => { output += chunk; if (output.includes('held')) resolve(output) })
    })
    writer.stdin.write('begin;\n' + statement + ';\n\\echo held\n')
    let request
    try {
      const output = await Promise.race([ready, closed.then(() => { throw new Error("writer exited early") })])
      assert.match(output.toString(), /held/)
      request = Promise.resolve(invoke())
      let waiting = false
      for (let i = 0; i < 100 && !waiting; i++) {
        await delay(25)
        waiting = sql("select exists(select 1 from pg_stat_activity where wait_event_type='Lock' and query like '%" +
          waitFor + "%' and pid<>pg_backend_pid())") === 't'
      }
      assert.ok(waiting, 'expected overlapping PostgreSQL lock wait: ' + waitFor)
      writer.stdin.end('commit;\n')
      assert.equal((await closed)[0], 0)
      return await request
    } finally {
      if (!writer.stdin.writableEnded) writer.stdin.end('rollback;\n')
      await closed
      if (request) await request
    }
  }

  const viewer = viewers[3]
  const target = viewers[4]
  const pair = id(target.id) + ',' + id(viewer.id)
  denied(await race("select set_config('request.jwt.claim.sub',"+id(target.id)+"::text,true); select public.block_member("+id(viewer.id)+")",
    () => view(viewer,target),'record_footprint'), 'block commits before footprint')
  assert.equal(ok(await get(viewer,'read_member_profile',{target:target.id})),null)
  assert.deepEqual(await footprints(target),[])
  sql('delete from public.blocks where (blocker_id,blocked_id)=(' + pair + ')')
  const reverse = id(viewer.id) + ',' + id(target.id)
  denied(await race("select set_config('request.jwt.claim.sub',"+id(viewer.id)+"::text,true); select public.block_member("+id(target.id)+")",
    () => favorite(target,viewer),'add_favorite'), 'reverse block commits before favorite')
  sql('delete from public.blocks where (blocker_id,blocked_id)=(' + reverse + ')')

  const blockThenUnblock = "select set_config('request.jwt.claim.sub',"+id(target.id)+"::text,true); "+
    "select public.block_member("+id(viewer.id)+"); select public.unblock_member("+id(viewer.id)+")"
  denied(await race(blockThenUnblock, () => favorite(viewer,target),'add_favorite'),
    'RPC started before the block boundary cannot recreate a favorite after unblock')
  assert.deepEqual(await favoriteRows(viewer),[])
  ok(await favorite(viewer,target))
  ok(await get(viewer,'remove_favorite',{p_target:target.id}))

  denied(await race("update public.profiles set visibility='private' where user_id="+id(target.id),
    () => favorite(viewer,target),'add_favorite'), 'visibility commits before favorite')
  assert.equal(ok(await get(viewer,'read_member_profile',{target:target.id})),null)
  sql("update public.profiles set visibility='public' where user_id="+id(target.id))

  ok(await race("select id from public.accounts where id="+id(viewer.id)+" for update; "+
    "insert into public.user_settings(user_id,leave_footprints) values ("+id(viewer.id)+",false) "+
    "on conflict(user_id) do update set leave_footprints=false", () => view(viewer,target),'record_footprint'))
  assert.deepEqual(await footprints(target),[])
  ok(await patch(viewer,'update_user_settings',{leave_footprints:true}))

  for (const state of ['suspended','withdrawn']) {
    denied(await race("update public.accounts set status='"+state+"' where id="+id(target.id),
      () => view(viewer,target),'record_footprint'))
    assert.equal(ok(await get(viewer,'read_member_profile',{target:target.id})),null)
    sql("update public.accounts set status='active' where id="+id(target.id))
  }

  const {session} = ok(await viewer.client.auth.getSession())
  const sessionId = JSON.parse(Buffer.from(session.access_token.split('.')[1],'base64url')).session_id
  denied(await race('delete from auth.sessions where id='+id(sessionId),
    () => favorite(viewer,target),'add_favorite'),'session deletion wins')
  denied(await get(viewer,'read_member_profile',{target:target.id}))
  assert.deepEqual(ok(await viewer.client.from('profiles').select('user_id').eq('user_id',target.id)),[])
  console.log('Phase 10-A PostgreSQL writer-first lock cases passed.')


  sql("update public.entitlements set revoked_at=null where user_id="+id(premium.id))
  const device = {...premium, client:createClient(url,key,options)}
  ok(await device.client.auth.signInWithPassword({email:premium.email,password:premium.password}))
  sql("update public.accounts set status='active' where id in ("+id(stopped.id)+","+id(withdrawn.id)+")")
  const initialPage=ok(await get(premium,'get_footprints',{p_limit:5}))
  assert.equal(initialPage.unlimited,true)
  assert.ok(initialPage.cursor)
  const oldCursor={p_before:initialPage.cursor.at,p_before_user:initialPage.cursor.user}
  const afterRevoke=await race("update public.entitlements set revoked_at=now() where user_id="+id(premium.id),
    () => get(device,'get_footprints',oldCursor),'get_footprints')
  assert.equal(ok(afterRevoke).unlimited,false)
  assert.deepEqual(ok(afterRevoke).items,[])
  assert.equal(ok(await get(premium,'get_footprints')).items.length,5)

  ok(await get(first,'block_member',{p_target:premium.id}))
  const own=ok(await get(first,'get_my_blocks')).items
  assert.ok(own.some(row=>row.user===premium.id))
  assert.ok(!ok(await get(device,'get_my_blocks')).items.some(row=>row.user===first.id))
  ok(await get(first,'unblock_member',{p_target:premium.id}))
  assert.ok(!ok(await get(first,'get_my_blocks')).items.some(row=>row.user===premium.id))
  denied(await get(viewer,'get_my_blocks'))
  denied(await get(viewer,'block_member',{p_target:target.id}))
  denied(await get(viewer,'submit_report',{p_target:target.id,p_reason:'Fictional'}))
  assert.deepEqual(ok(await viewer.client.from('blocks').select('blocked_id')),[])
  console.log('Phase 11: entitlement revocation while second-device cursor waits, block privacy and legacy session gates passed.')



  const favoriteActor=viewers[5]
  const favoriteTarget=viewers[6]
  const heldFavorite="select set_config('request.jwt.claim.sub',"+id(favoriteActor.id)+"::text,true); "+
    "select public.add_favorite("+id(favoriteTarget.id)+")"
  ok(await race(heldFavorite,() => get(favoriteTarget,'block_member',{p_target:favoriteActor.id}),'block_member'))
  assert.deepEqual(await favoriteRows(favoriteActor),[])
  ok(await get(favoriteTarget,'unblock_member',{p_target:favoriteActor.id}))
  assert.deepEqual(await favoriteRows(favoriteActor),[])


const reportInput={p_target:favoriteTarget.id,p_operation:randomUUID(),p_code:'harassment',p_details:'Synthetic report'}
const submitted=await Promise.all([get(favoriteActor,'submit_profile_report',reportInput),get(favoriteActor,'submit_profile_report',reportInput)])
const profileReport=ok(submitted[0])
assert.equal(ok(submitted[1]),profileReport)
assert.equal((await get(favoriteActor,'submit_profile_report',{...reportInput,p_details:'Different request'})).error?.code,'22023')
assert.equal(sql('select count(*) from public.report_evidence where report_id='+id(profileReport)),'1')
const reportHistory=ok(await get(favoriteActor,'get_my_report_history'))
assert.ok(reportHistory.some(item=>item.category==='harassment'&&item.type==='profile'))
assert.ok(reportHistory.every(item=>!('target' in item)&&!('snapshot' in item)&&!('reason' in item)))
assert.deepEqual(ok(await get(favoriteTarget,'get_my_report_history')),[])
denied(await favoriteActor.client.from('report_evidence').select('*'))
denied(await get(viewer,'get_my_report_history'))


for(const [rpc,args] of [
  ['discover_members',{}],['like_overview',{}],['chat_threads',{}],['chat_unread_total',{}],
  ['date_invitation_list',{}],['get_footprints',{}],['get_favorites',{}],['get_notification_settings',{}],
]){
  denied(await get(viewer,rpc,args), rpc+' rejects a revoked session')
}
const reportOperator=await fixture('report-operator')
const operatorId=randomUUID()
const reportRole=randomUUID()
sql("insert into public.admin_roles(id,code,name) values ("+id(reportRole)+",'fictional-report-role','Fictional'); "+
  "insert into public.admins(id,auth_user_id,display_name,role_id,is_active) values ("+
    [id(operatorId),id(reportOperator.id),"'Fictional'",id(reportRole),'true'].join(',')+"); "+
  "insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id from public.admin_permissions "+
    "where code in ('reports.list','reports.assign','reports.status','reports.evidence.read')")
denied(await get(favoriteActor,'list_report_cases'))
const queue=ok(await get(reportOperator,'list_report_cases',{p_type:'profile'}))
const entry=queue.find(row=>row.id===profileReport)
assert.ok(entry)
assert.ok(!('snapshot' in entry)&&!('reporter_id' in entry))
denied(await get(reportOperator,'read_report_evidence',{p_report:profileReport,p_reason:'Fixture before assignment'}))
const assign={p_id:profileReport,p_action:'assign',p_expected:entry.created_at,p_reason:'Fixture assignment',p_assignee:operatorId}
const assignment=await Promise.all([get(reportOperator,'manage_report_case',assign),get(reportOperator,'manage_report_case',assign)])
assert.equal(assignment.filter(item=>!item.error).length,1)
assert.equal(assignment.find(item=>item.error)?.error.code,'40001')
const assignedAt=assignment.find(item=>!item.error).data
denied(await get(reportOperator,'read_report_evidence',{p_report:profileReport,p_reason:'Fixture without MFA'}))
await enrollFixtureTotp(reportOperator.client)
const evidence=ok(await get(reportOperator,'read_report_evidence',{p_report:profileReport,p_reason:'Fixture after assignment'}))
assert.equal(evidence.length,1)
assert.equal(evidence[0].snapshot.nickname,'Fictional')
const changedAt=ok(await get(reportOperator,'manage_report_case',{
  p_id:profileReport,p_action:'status',p_expected:assignedAt,p_reason:'Fixture review',p_status:'reviewing',
}))
ok(await get(reportOperator,'manage_report_case',{
  p_id:profileReport,p_action:'assign',p_expected:changedAt,p_reason:'Fixture unassignment',
}))
denied(await get(reportOperator,'read_report_evidence',{p_report:profileReport,p_reason:'Fixture after unassignment'}))
assert.equal(sql("select count(*) from public.audit_logs where report_id="+id(profileReport)+
  " and action in ('report_status','report_assignment','report_evidence_read')"),'4')



const inquiryInput={p_operation:randomUUID(),p_category:'account',p_subject:'Fictional subject',p_body:'Fictional inquiry'}
const inquiry=ok(await get(favoriteActor,'submit_support_inquiry',inquiryInput))
assert.equal(ok(await get(favoriteActor,'submit_support_inquiry',inquiryInput)),inquiry)
assert.deepEqual(ok(await get(favoriteTarget,'get_my_support_inquiries')),[])
denied(await get(viewer,'get_my_support_inquiries'))
denied(await get(favoriteTarget,'answer_support_inquiry',{p_id:inquiry,p_answer:'Unpermitted'}))
sql("insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id "+
  "from public.admin_permissions where code in ('support.inquiries.list','support.inquiries.answer')")
const inquiryQueue=ok(await get(reportOperator,'list_support_inquiries'))
assert.ok(inquiryQueue.some(item=>item.id===inquiry))
const answers=await Promise.all(['First answer','Second answer'].map(p_answer=>
  get(reportOperator,'answer_support_inquiry',{p_id:inquiry,p_answer})))
assert.equal(answers.filter(item=>!item.error).length,1)
assert.equal(answers.find(item=>item.error).error.code,'42501')
const memberInquiry=ok(await get(favoriteActor,'get_my_support_inquiries'))[0]
assert.equal(memberInquiry.status,'answered')
assert.ok(['First answer','Second answer'].includes(memberInquiry.answer))

const followup={p_inquiry:inquiry,p_operation:randomUUID(),p_body:'Fictional follow-up'}
const replyId=ok(await get(favoriteActor,'reply_to_support_inquiry',followup))
assert.equal(ok(await get(favoriteActor,'reply_to_support_inquiry',followup)),replyId)
denied(await get(favoriteTarget,'reply_to_support_inquiry',{...followup,p_operation:randomUUID()}))
ok(await get(reportOperator,'reply_to_support_inquiry',{
  p_inquiry:inquiry,p_operation:randomUUID(),p_body:'Fictional second staff message',p_as_admin:true,
}))
const timeline=ok(await get(favoriteActor,'get_my_support_inquiries'))[0].replies
assert.deepEqual(timeline.map(item=>item.staff),[true,false,true])
assert.ok(timeline.every(item=>!('admin_actor' in item)&&!('account_actor' in item)))

const supportAttachmentHandler=createVerificationHandler({url,publishableKey:key,serviceKey,workspaceOnly:true})
async function useAttachment(actor,action,params,body,mime='application/json'){
  const session=ok(await actor.client.auth.getSession()).session
  return supportAttachmentHandler(new Request(url+'/api/verification/'+action+'?'+new URLSearchParams(params),{
    method:'POST',headers:{Authorization:'Bearer '+session.access_token,'Content-Type':mime},
    body:mime==='application/json'?JSON.stringify(body):body,
  }))
}
const attachmentBytes=await sharp({create:{width:5,height:5,channels:3,background:'#e9c7b6'}}).png().toBuffer()
const inquiryAttachment={kind:'inquiry',case:inquiry,reply:replyId,operation:randomUUID()}
assert.equal((await useAttachment(favoriteTarget,'attachment-upload',inquiryAttachment,attachmentBytes,'image/png')).status,403)
assert.equal((await useAttachment(favoriteActor,'attachment-upload',inquiryAttachment,attachmentBytes,'image/jpeg')).status,415)
const attached=await useAttachment(favoriteActor,'attachment-upload',inquiryAttachment,attachmentBytes,'image/png')
assert.equal(attached.status,201)
const attachedId=(await attached.json()).id
const duplicateAttachment=await useAttachment(favoriteActor,'attachment-upload',inquiryAttachment,attachmentBytes,'image/png')
assert.equal(duplicateAttachment.status,201)
assert.equal((await duplicateAttachment.json()).id,attachedId)
const attachmentList=ok(await get(favoriteActor,'list_my_safety_attachments',{p_kind:'inquiry',p_case:inquiry}))
assert.equal(attachmentList[0].reply,replyId)
assert.equal((await useAttachment(favoriteActor,'attachment-read',{id:attachedId},{})).status,200)
assert.equal((await useAttachment(favoriteTarget,'attachment-read',{id:attachedId},{})).status,403)
assert.ok((await favoriteActor.client.storage.from('safety-case-attachments').download(attachedId)).error)

ok(await get(reportOperator,'close_support_inquiry',{p_inquiry:inquiry}))
denied(await get(favoriteActor,'reply_to_support_inquiry',{...followup,p_operation:randomUUID()}))





const penaltyBase={p_member:favoriteTarget.id,p_member_reason:'Fictional public reason',p_internal_reason:'Fixture-only internal reason',p_confirm:true}
sql("insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id "+
  "from public.admin_permissions where code in ('safety.penalties.notice','safety.penalties.limit','safety.penalties.suspend','safety.penalties.ban','safety.penalties.revoke')")
denied(await get(favoriteActor,'issue_safety_penalty',{...penaltyBase,p_kind:'warning'}))
ok(await get(reportOperator,'issue_safety_penalty',{...penaltyBase,p_kind:'warning'}))
const warning=ok(await get(favoriteTarget,'get_my_safety_notices'))[0]
assert.equal(warning.kind,'warning')
assert.ok(!('internal_reason' in warning))
const limitation=ok(await get(reportOperator,'issue_safety_penalty',{...penaltyBase,p_kind:'limit',p_feature:'like'}))
sql("update public.accounts set age_verified_at=now() where id in ("+id(favoriteTarget.id)+","+id(favoriteActor.id)+")")
denied(await get(favoriteTarget,'send_like',{p_target:favoriteActor.id,p_kind:'normal',p_body:null,p_request:randomUUID()}))
ok(await favorite(favoriteTarget,favoriteActor))
ok(await get(reportOperator,'revoke_safety_penalty',{p_id:limitation,p_reason:'Fixture release',p_confirm:true}))
ok(await get(favoriteTarget,'send_like',{p_target:favoriteActor.id,p_kind:'normal',p_body:null,p_request:randomUUID()}))
const suspension=ok(await get(reportOperator,'issue_safety_penalty',{
  ...penaltyBase,p_kind:'suspend',p_until:new Date(Date.now()+3600_000).toISOString(),
}))
const ban=ok(await get(reportOperator,'issue_safety_penalty',{...penaltyBase,p_kind:'ban'}))

const restrictedClient=createClient(url,key,options)
ok(await restrictedClient.auth.signInWithPassword({email:favoriteTarget.email,password:favoriteTarget.password}))
const limited={id:favoriteTarget.id,client:restrictedClient}
denied(await get(limited,'discover_members'))
denied(await get(favoriteActor,'submit_safety_appeal',{p_penalty:ban,p_body:'Third party'}))
const appeal=ok(await get(limited,'submit_safety_appeal',{p_penalty:ban,p_body:'Fictional appeal'}))
const repeatAppeal=ok(await get(limited,'submit_safety_appeal',{p_penalty:ban,p_body:'Fictional appeal'}))
assert.equal(appeal,repeatAppeal)

const limitedAttachment=await useAttachment(limited,'attachment-upload',
  {kind:'appeal',case:appeal,operation:randomUUID()},attachmentBytes,'image/png')
assert.equal(limitedAttachment.status,201)
const limitedAttachmentId=(await limitedAttachment.json()).id
assert.equal((await useAttachment(limited,'attachment-read',{id:limitedAttachmentId},{})).status,200)

const reexaminer=await fixture('appeals-reviewer')
sql("insert into public.admins(id,auth_user_id,display_name,role_id,is_active) values ("+
  [id(randomUUID()),id(reexaminer.id),"'Fictional reviewer'",id(reportRole),'true'].join(',')+"); "+
  "insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id "+
  "from public.admin_permissions where code='safety.appeals.review'")
await enrollFixtureTotp(reexaminer.client)
const reviewQueue=ok(await get(reexaminer,'list_safety_appeals'))
const firstReview={p_id:appeal,p_expected:reviewQueue.find(row=>row.id===appeal).revised_at,p_state:'reviewing',
  p_message:'Fictional review',p_audit_reason:'Fixture decision'}
denied(await get(reportOperator,'review_safety_appeal',firstReview))
let revised=ok(await get(reexaminer,'review_safety_appeal',firstReview))
ok(await get(reexaminer,'review_safety_appeal',{...firstReview,p_expected:revised,p_state:'awaiting_details'}))
ok(await get(limited,'reply_to_safety_appeal',{p_appeal:appeal,p_body:'Fictional clarification'}))
revised=ok(await get(reexaminer,'list_safety_appeals')).find(row=>row.id===appeal).revised_at
ok(await get(reexaminer,'review_safety_appeal',{...firstReview,p_expected:revised,p_state:'accepted'}))
assert.ok(ok(await get(limited,'get_my_appeal_cases')).some(item=>item.appeal_id===appeal&&item.state==='accepted'))
assert.equal(sql('select status from public.accounts where id='+id(limited.id)),'banned')

denied(await get(favoriteTarget,'get_my_safety_notices'))
ok(await get(reportOperator,'revoke_safety_penalty',{p_id:suspension,p_reason:'Fixture temporary stop release',p_confirm:true}))
assert.equal(sql('select status from public.accounts where id='+id(favoriteTarget.id)),'banned')
ok(await get(reportOperator,'revoke_safety_penalty',{p_id:ban,p_reason:'Fixture ban release',p_confirm:true}))
assert.equal(sql('select status from public.accounts where id='+id(favoriteTarget.id)),'active')

denied(await get(favoriteActor,'list_safety_audit'))
sql("insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id "+
  "from public.admin_permissions where code='safety.audit.list'")
const safetyAudit=ok(await get(reportOperator,'list_safety_audit',{p_action:'safety_penalty_revoke',p_admin:operatorId}))
assert.ok(safetyAudit.some(entry=>entry.request_key===ban))
denied(await get(favoriteActor,'inspect_photo_evidence_recovery'))
sql("insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id "+
  "from public.admin_permissions where code='reports.evidence.reconcile'")
const orphanPath=randomUUID()+'.webp'
const orphanBytes=await sharp({create:{width:4,height:4,channels:3,background:'#bda28a'}}).webp().toBuffer()
const orphanBucket=service.storage.from('report-photo-evidence')
ok(await orphanBucket.upload(orphanPath,orphanBytes,{contentType:'image/webp'}))
const findings=ok(await get(reportOperator,'inspect_photo_evidence_recovery'))
assert.ok(findings.some(item=>item.kind==='orphan_object'&&item.object_reference===orphanPath))
assert.deepEqual(Buffer.from(await ok(await orphanBucket.download(orphanPath)).arrayBuffer()),orphanBytes)
const recoveryAdmin=await fixture('storage-recovery-admin')
const recoveryAdminId=randomUUID()
sql("insert into public.admins(id,auth_user_id,display_name,role_id,is_active) values ("+
  [id(recoveryAdminId),id(recoveryAdmin.id),"'Fictional recovery admin'",id(reportRole),'true'].join(',')+"); "+
  "insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id "+
  "from public.admin_permissions where code='safety.storage.recover'; "+
  "update storage.objects set created_at=now()-interval '25 hours' where bucket_id='report-photo-evidence' and name='"+orphanPath+"'")
const orphanId=sql("select id from storage.objects where bucket_id='report-photo-evidence' and name='"+orphanPath+"'")
denied(await get(favoriteActor,'begin_safety_orphan_recovery',{p_object:orphanId}))
const recoveryIntent=ok(await get(recoveryAdmin,'begin_safety_orphan_recovery',{p_object:orphanId}))
const recoveryBody={object:orphanId,intent:recoveryIntent}
assert.equal((await useAttachment(recoveryAdmin,'orphan-recover',{},recoveryBody)).status,403)
await enrollFixtureTotp(recoveryAdmin.client)
const recoveryCandidates=ok(await get(recoveryAdmin,'list_safety_orphans'))
assert.ok(recoveryCandidates.some(item=>item.id===orphanId))
assert.equal((await useAttachment(recoveryAdmin,'orphan-recover',{},recoveryBody)).status,200)
assert.ok((await orphanBucket.download(orphanPath)).error)
assert.equal(sql('select count(*) from storage.objects where id='+id(orphanId)),'0')
assert.equal((await useAttachment(recoveryAdmin,'orphan-recover',{},recoveryBody)).status,403)
assert.equal((await useAttachment(favoriteActor,'attachment-read',{id:attachedId},{})).status,200)
assert.equal(sql("select count(*) from public.audit_logs where request_key="+id(recoveryIntent)+
  " and action in ('safety_orphan_claim','safety_orphan_result') and outcome='success'"),'2')

// Model a process exiting between Storage deletion and recording the SQL result.
const attachmentBucket=service.storage.from('safety-case-attachments')
const lostAttachmentPath=randomUUID()
ok(await attachmentBucket.upload(lostAttachmentPath,attachmentBytes,{contentType:'image/png'}))
sql("update storage.objects set created_at=now()-interval '25 hours' where bucket_id='safety-case-attachments' and name='"+lostAttachmentPath+"'")
const lostAttachmentId=sql("select id from storage.objects where bucket_id='safety-case-attachments' and name='"+lostAttachmentPath+"'")
const [interruptedAdmin,retryAdmin]=await Promise.all([fixture('storage-interrupted-admin'),fixture('storage-retry-admin')])
for(const actor of [interruptedAdmin,retryAdmin]){
  sql("insert into public.admins(id,auth_user_id,display_name,role_id,is_active) values ("+
    [id(randomUUID()),id(actor.id),"'Fictional recovery admin'",id(reportRole),'true'].join(',')+")")
}
const interruptedIntent=ok(await get(interruptedAdmin,'begin_safety_orphan_recovery',{p_object:lostAttachmentId}))
await enrollFixtureTotp(interruptedAdmin.client)
ok(await get(interruptedAdmin,'claim_safety_orphan',{p_object:lostAttachmentId,p_intent:interruptedIntent}))
ok(await attachmentBucket.remove([lostAttachmentPath]))
assert.ok((await attachmentBucket.download(lostAttachmentPath)).error)
sql("update member_private.safety_orphan_recoveries set lease_until=now()-interval '1 second' where object_id="+id(lostAttachmentId))
const retryIntent=ok(await get(retryAdmin,'begin_safety_orphan_recovery',{p_object:lostAttachmentId}))
await enrollFixtureTotp(retryAdmin.client)
assert.ok(ok(await get(retryAdmin,'list_safety_orphans')).some(item=>item.id===lostAttachmentId))
assert.equal((await useAttachment(retryAdmin,'orphan-recover',{},{object:lostAttachmentId,intent:retryIntent})).status,200)
assert.equal(sql('select state from member_private.safety_orphan_recoveries where object_id='+id(lostAttachmentId)),'removed')
assert.equal((await useAttachment(favoriteActor,'attachment-read',{id:attachedId},{})).status,200)

const [signalSender,signalRecipient]=await Promise.all([fixture('content-sender'),fixture('content-recipient')])
sql('update public.accounts set age_verified_at=now() where id in ('+id(signalSender.id)+','+id(signalRecipient.id)+')')
const signalLike=ok(await get(signalSender,'send_like',{p_target:signalRecipient.id,p_kind:'normal',p_body:null,p_request:randomUUID()}))
const [signalMatch]=ok(await get(signalRecipient,'thank_like',{p_like:signalLike}))
const sendSignalMessage=async body=>ok(await get(signalSender,'send_text_message',{
  p_thread:signalMatch.conversation_id,p_body:body,p_request:randomUUID(),
}))
const markerCounts=()=>sql("select count(*) from member_private.safety_signals where user_id="+id(signalSender.id)+
  " and rule_code in ('message_prohibited_marker','message_external_referral')")
await sendSignalMessage('[z2-fixture-prohibited]')
assert.equal(markerCounts(),'0')
sql("update member_private.safety_signal_rules set enabled=true where code in ('message_prohibited_marker','message_external_referral')")
try {
  await sendSignalMessage('General website https://example.com/')
  await sendSignalMessage('See https://referral.invalid/z2-fixture')
  await sendSignalMessage('See https://referral.invalid/z2-fixture')
  assert.equal(markerCounts(),'0')
  await sendSignalMessage('See https://referral.invalid/z2-fixture')
  assert.equal(markerCounts(),'1')
  await sendSignalMessage('A quotation: ［Ｚ２-fixture-prohibited］')
  await sendSignalMessage('Another quotation: [z2-fixture-prohibited]')
  assert.equal(markerCounts(),'2')
  assert.equal(sql('select status from public.accounts where id='+id(signalSender.id)),'active')
} finally {
  sql("update member_private.safety_signal_rules set enabled=false where code in ('message_prohibited_marker','message_external_referral')")
}

sql("update member_private.safety_signal_rules set threshold=2 where code in ('search_volume','profile_detail_volume')")
for(let i=0;i<4;i++){
  ok(await get(support,'discover_members'))
  ok(await view(support,premium))
}
assert.equal(sql("select count(*) from member_private.safety_signals where user_id="+id(support.id)+
  " and rule_code in ('search_volume','profile_detail_volume')"),'2')
denied(await get(support,'list_signal_reviews'))
sql("insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id "+
  "from public.admin_permissions where code in ('safety.signals.list','safety.signals.assign','safety.signals.review')")
const signal=ok(await get(reportOperator,'list_signal_reviews',{p_rule:'search_volume',p_state:'pending'})).find(item=>item.user_id===support.id)
assert.ok(signal)
const assignmentParams={p_id:signal.id,p_expected:signal.revision,p_action:'assign',p_reason:'Fictional triage',p_reviewer:operatorId}
const assignmentRace=await Promise.all([get(reportOperator,'manage_signal_review',assignmentParams),
  get(reportOperator,'manage_signal_review',assignmentParams)])
assert.equal(assignmentRace.filter(item=>!item.error).length,1)
assert.equal(assignmentRace.find(item=>item.error)?.error.code,'40001')
let signalRevision=ok(await get(reportOperator,'list_signal_reviews',{p_rule:'search_volume'})).find(item=>item.id===signal.id).revision
ok(await get(reportOperator,'manage_signal_review',{p_id:signal.id,p_expected:signalRevision,p_action:'review',p_reason:'Fictional review',p_state:'reviewing'}))
signalRevision=ok(await get(reportOperator,'list_signal_reviews',{p_rule:'search_volume'})).find(item=>item.id===signal.id).revision
ok(await get(reportOperator,'manage_signal_review',{p_id:signal.id,p_expected:signalRevision,p_action:'review',p_reason:'Fictional false positive',p_state:'false_positive'}))
assert.equal(sql("select count(*) from public.audit_logs where request_key="+id(signal.id)+" and action like 'safety_signal_%'"),'3')

const correctionAdmin=await fixture('penalty-correction-admin')
sql("insert into public.admins(id,auth_user_id,display_name,role_id,is_active) values ("+
  [id(randomUUID()),id(correctionAdmin.id),"'Fictional correction admin'",id(reportRole),'true'].join(',')+"); "+
  "insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id "+
  "from public.admin_permissions where code='safety.penalties.correct'")
const correctionIntent=ok(await get(correctionAdmin,'begin_penalty_correction',{p_penalty:warning.id}))
const correctionArgs={p_penalty:warning.id,p_intent:correctionIntent,p_kind:'caution',
  p_member_reason:'Fictional corrected notice',p_internal_reason:'Fictional internal note',p_correction_reason:'Fictional correction'}
denied(await get(correctionAdmin,'correct_safety_penalty',correctionArgs))
await enrollFixtureTotp(correctionAdmin.client)
const corrected=ok(await get(correctionAdmin,'correct_safety_penalty',correctionArgs))
denied(await get(correctionAdmin,'correct_safety_penalty',correctionArgs))
assert.equal(sql('select count(*) from member_private.safety_penalty_corrections where prior_id='+id(warning.id)+' and replacement_id='+id(corrected)),'1')
assert.equal(sql("select count(*) from member_private.matching_events where entity_id="+id(corrected)+
  " and recipient_id="+id(favoriteTarget.id)+" and event_type='safety_penalty_corrected'"),'1')

const attachmentAdmin=await fixture('attachment-admin')
const attachmentAdminId=randomUUID()
sql("insert into public.admins(id,auth_user_id,display_name,role_id,is_active) values ("+
  [id(attachmentAdminId),id(attachmentAdmin.id),"'Fictional attachment admin'",id(reportRole),'true'].join(',')+"); "+
  "insert into public.admin_role_permissions(role_id,permission_id) select "+id(reportRole)+",id "+
  "from public.admin_permissions where code='safety.attachments.read'; "+
  "update member_private.support_inquiries set assignee="+id(attachmentAdminId)+" where id="+id(inquiry))
denied(await get(reportOperator,'begin_attachment_read',{p_id:attachedId}))
const downloadIntent=ok(await get(attachmentAdmin,'begin_attachment_read',{p_id:attachedId}))
assert.equal((await useAttachment(attachmentAdmin,'attachment-read',{id:attachedId},{intent:downloadIntent})).status,403)
await enrollFixtureTotp(attachmentAdmin.client)
const staffImage=await useAttachment(attachmentAdmin,'attachment-read',{id:attachedId},{intent:downloadIntent})
assert.equal(staffImage.status,200)
const memberImage=await useAttachment(favoriteActor,'attachment-read',{id:attachedId},{})
const storedAttachmentBytes=Buffer.from(await staffImage.arrayBuffer())
assert.deepEqual(storedAttachmentBytes,Buffer.from(await memberImage.arrayBuffer()))
assert.equal((await useAttachment(attachmentAdmin,'attachment-read',{id:attachedId},{intent:downloadIntent})).status,403)
assert.equal(sql("select count(*) from public.audit_logs where action='safety_attachment_read' and request_key="+id(downloadIntent)),'1')

const blockedAttachmentIntent=ok(await get(attachmentAdmin,'begin_attachment_read',{p_id:attachedId}))
const reportBeforeRecovery=ok(await get(reportOperator,'list_report_cases')).find(row=>row.id===profileReport)
const penaltyRows=()=>sql('select count(*) from member_private.safety_penalties where member_id='+id(favoriteTarget.id))
const noticesBeforeRecovery=penaltyRows()
const assignmentArgs={p_id:profileReport,p_action:'assign',p_expected:reportBeforeRecovery.updated_at,
  p_reason:'Fixture recovery boundary',p_assignee:operatorId}
sql('insert into member_private.admin_mfa_recovery_gate values(true)')
try {
  const request=ok(await get(attachmentAdmin,'request_admin_mfa_recovery'))
  denied(await get(attachmentAdmin,'manage_report_case',assignmentArgs))
  denied(await get(attachmentAdmin,'issue_safety_penalty',{...penaltyBase,p_kind:'warning'}))
  assert.deepEqual(ok(await get(reportOperator,'list_report_cases')).find(row=>row.id===profileReport),reportBeforeRecovery)
  assert.equal(penaltyRows(),noticesBeforeRecovery)
  const deniedImage=await useAttachment(attachmentAdmin,'attachment-read',{id:attachedId},{intent:blockedAttachmentIntent})
  assert.equal(deniedImage.status,403)
  assert.match(deniedImage.headers.get('content-type'),/^application\/json/)
  assert.deepEqual(Object.keys(await deniedImage.json()).sort(),['error','requestId'])
  assert.equal(sql('select (used_totp is null)::text from member_private.admin_action_intents where id='+id(blockedAttachmentIntent)),'true')
  assert.equal(sql("select count(*) from public.audit_logs where action='safety_attachment_read' and request_key="+id(blockedAttachmentIntent)),'0')
  assert.deepEqual(Buffer.from(await (await useAttachment(favoriteActor,'attachment-read',{id:attachedId},{})).arrayBuffer()),
    storedAttachmentBytes)
  const receipt=ok(await get(attachmentAdmin,'issue_admin_mfa_recovery_session',{p_request:request}))
  assert.equal(ok(await get(attachmentAdmin,'admin_mfa_recovery_status',
    {p_request:request,p_action:'cancel',p_recovery_token:receipt})),'cancelled')
  ok(await get(attachmentAdmin,'manage_report_case',assignmentArgs))
  ok(await get(attachmentAdmin,'issue_safety_penalty',{...penaltyBase,p_kind:'warning'}))
  assert.equal(Number(penaltyRows()),Number(noticesBeforeRecovery)+1)
  console.log('A1-01 attachment: authorized bytes, recovery denial, unused intent and intact member access')
  console.log('A1-01 mutations: report assignment and warning denied without data changes; same admin permitted after cancellation')
} finally {
  sql('delete from member_private.admin_mfa_recovery_gate')
}

const auditBefore=sql("select count(*) from public.audit_logs where action='report_evidence_read' and report_id="+id(profileReport))
const currentCase=ok(await get(reportOperator,'list_report_cases')).find(row=>row.id===profileReport)
ok(await get(reportOperator,'manage_report_case',{
  p_id:profileReport,p_action:'assign',p_expected:currentCase.updated_at,p_reason:'Fixture reassign',p_assignee:operatorId,
}))
const adminAuth=ok(await reportOperator.client.auth.getSession())
const adminSession=JSON.parse(Buffer.from(adminAuth.session.access_token.split('.')[1],'base64url')).session_id
denied(await race('delete from auth.sessions where id='+id(adminSession),
  () => get(reportOperator,'read_report_evidence',{p_report:profileReport,p_reason:'Fixture competing session revocation'}),
  'read_report_evidence'))
assert.equal(sql("select count(*) from public.audit_logs where action='report_evidence_read' and report_id="+id(profileReport)),auditBefore)
denied(await get(reportOperator,'list_report_cases'))



for(let i=0;i<7;i++){
  ok(await get(favoriteActor,'submit_profile_report',{...reportInput,p_operation:randomUUID(),p_details:'Synthetic report '+i}))
}
assert.equal(sql("select hit_count from member_private.safety_signals where rule_code='reports_volume' and user_id="+id(favoriteActor.id)),'8')
assert.equal(sql('select status from public.accounts where id='+id(favoriteActor.id)),'active')
denied(await get(favoriteActor,'list_safety_signals'))

const secondSession=createClient(url,key,options)
ok(await secondSession.auth.signInWithPassword({email:favoriteTarget.email,password:favoriteTarget.password}))
const peerDevice={id:favoriteTarget.id,client:secondSession}
assert.equal((await get(limited,'withdraw_my_account',{p_confirm:false})).error?.code,'22023')
ok(await get(limited,'withdraw_my_account',{p_confirm:true}))
denied(await get(peerDevice,'get_user_settings'))
denied(await get(limited,'withdraw_my_account',{p_confirm:true}))
assert.equal(sql('select status from public.accounts where id='+id(limited.id)),'withdrawn')
assert.equal(sql('select visibility from public.profiles where user_id='+id(limited.id)),'private')
assert.equal(sql('select count(*) from public.report_evidence where report_id='+id(profileReport)),'1')

const scopedActor=await fixture('logout-scopes')
const sibling=createClient(url,key,options)
const originalSession=ok(await scopedActor.client.auth.getSession()).session
const siblingSession=ok(await sibling.auth.signInWithPassword({
  email:scopedActor.email,password:scopedActor.password,
})).session
const bearerClient=token=>createClient(url,key,{...options,global:{headers:{Authorization:'Bearer '+token}}})
const oldOriginal=bearerClient(originalSession.access_token)
const oldSibling=bearerClient(siblingSession.access_token)
const freshAuth=()=>createClient(url,key,options)
ok(await scopedActor.client.auth.signOut({scope:'others'}))
denied(await oldSibling.rpc('get_user_settings'))
assert.ok((await freshAuth().auth.refreshSession({refresh_token:siblingSession.refresh_token})).error)
ok(await oldOriginal.rpc('get_user_settings'))
const renewed=ok(await scopedActor.client.auth.refreshSession()).session
ok(await bearerClient(renewed.access_token).rpc('get_user_settings'))
ok(await scopedActor.client.auth.signOut({scope:'global'}))
denied(await bearerClient(renewed.access_token).rpc('get_user_settings'))
assert.ok((await freshAuth().auth.refreshSession({refresh_token:renewed.refresh_token})).error)

// This publication entry exists only for the duration of the isolated integration run.
const realtimeTable='z2_realtime_session_probe'
assert.equal(sql("select count(*) from pg_publication where pubname='supabase_realtime'"),'1')
sql(`create table public.${realtimeTable}(id uuid primary key,recipient uuid not null);
  alter table public.${realtimeTable} enable row level security;
  grant select on public.${realtimeTable} to authenticated;
  create policy recipient_live on public.${realtimeTable} for select to authenticated
    using (recipient=auth.uid() and public.current_member_session_live());
  alter publication supabase_realtime add table public.${realtimeTable}`)
const realtimeChannels=[]
try {
  const [revoked,control]=await Promise.all([fixture('realtime-revoked'),fixture('realtime-control')])
  async function subscribeProbe(actor) {
    const token=ok(await actor.client.auth.getSession()).session.access_token
    await actor.client.realtime.setAuth(token)
    const received=new Set()
    const channel=actor.client.channel('z2-'+actor.id).on('postgres_changes',
      {event:'INSERT',schema:'public',table:realtimeTable},event=>received.add(event.new.id))
    realtimeChannels.push([actor.client,channel])
    await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(new Error('Realtime subscription timed out')),10000)
      channel.subscribe((status,error)=>{
        if(status==='SUBSCRIBED'){clearTimeout(timeout);resolve()}
        if(status==='CHANNEL_ERROR'||status==='TIMED_OUT'){clearTimeout(timeout);reject(error??new Error(status))}
      })
    })
    return {received,session:JSON.parse(Buffer.from(token.split('.')[1],'base64url')).session_id}
  }
  const [firstProbe,secondProbe]=await Promise.all([subscribeProbe(revoked),subscribeProbe(control)])
  const didReceive=(probe,events)=>events.some(event=>probe.received.has(event))
  const emitWhileWaiting=async expected=>{
    const firstEvents=[]
    const controlEvents=[]
    // Both channel joins must be backed by positive delivery before testing revocation.
    for(let attempt=0;attempt<30&&!expected(firstEvents,controlEvents);attempt++){
      const firstEvent=randomUUID(),controlEvent=randomUUID()
      firstEvents.push(firstEvent)
      controlEvents.push(controlEvent)
      sql(`insert into public.${realtimeTable} values
        (${id(firstEvent)},${id(revoked.id)}),(${id(controlEvent)},${id(control.id)})`)
      await delay(500)
    }
    assert.ok(expected(firstEvents,controlEvents),'Realtime positive control was not delivered')
    return {firstEvents,controlEvents}
  }
  const baseline=await emitWhileWaiting((first,second)=>didReceive(firstProbe,first)&&didReceive(secondProbe,second))
  assert.equal(didReceive(secondProbe,baseline.firstEvents),false)
  assert.equal(didReceive(firstProbe,baseline.controlEvents),false)
  sql('delete from auth.sessions where id='+id(firstProbe.session))
  const after=await emitWhileWaiting((_first,second)=>didReceive(secondProbe,second))
  assert.deepEqual(ok(await revoked.client.from(realtimeTable).select('id').eq('id',after.firstEvents[0])),[])
  await delay(1000)
  assert.equal(didReceive(firstProbe,after.firstEvents),false)
  assert.equal(didReceive(secondProbe,after.firstEvents),false)
  console.log('Phase 11-Z2 Realtime: subscribed, received own event, revoked old session, live control delivered')
} finally {
  await Promise.allSettled(realtimeChannels.map(([client,channel])=>client.removeChannel(channel)))
  sql('drop table public.'+realtimeTable)
}

async function measureHttp(label,concurrency,invoke){
  const times=[]
  const failures=[]
  const started=performance.now()
  for(let batch=0;batch<3;batch++){
    await Promise.all(Array.from({length:concurrency},async (_,index)=>{
      const start=performance.now()
      const result=await invoke(index)
      times.push(performance.now()-start)
      if(result.error)failures.push(result.error.code)
    }))
  }
  times.sort((a,b)=>a-b)
  const percentile=p=>Math.round(times[Math.ceil(times.length*p)-1]*10)/10
  console.log(JSON.stringify({benchmark:label,concurrency,samples:times.length,median_ms:percentile(0.5),
    p95_ms:percentile(0.95),max_ms:percentile(1),requests_per_second:Math.round(times.length*1000/(performance.now()-started)),
    failures:failures.length,error_codes:[...new Set(failures)]}))
  assert.deepEqual(failures,[],label)
}
for(const concurrency of [1,5,10,20]){
  await measureHttp('favorite pair write, local HTTP',concurrency,index=>
    get(support,index%2===0?'add_favorite':'remove_favorite',{p_target:premium.id}))
}

const ordinaryReadActors=[support,signalSender,signalRecipient,recoveryAdmin,retryAdmin]
const readOperations=[
  ['account_security_summary',ordinaryReadActors,{}],
  ['discover_members',ordinaryReadActors,{}],
  ['read_member_profile',ordinaryReadActors,{target:premium.id}],
  ['like_overview',ordinaryReadActors,{}],
  ['chat_threads',ordinaryReadActors,{}],
  ['date_invitation_list',ordinaryReadActors,{}],
  ['get_footprints',ordinaryReadActors,{}],
  ['get_favorites',ordinaryReadActors,{}],
  ['get_my_blocks',ordinaryReadActors,{}],
  ['get_my_report_history',ordinaryReadActors,{}],
  ['get_my_appeal_cases',ordinaryReadActors,{}],
  ['get_my_support_inquiries',ordinaryReadActors,{}],
  ['list_report_cases',[recoveryAdmin,retryAdmin],{}],
  ['list_signal_reviews',[recoveryAdmin,retryAdmin],{}],
  ['list_safety_audit',[recoveryAdmin,retryAdmin],{}],
]
console.log(JSON.stringify({benchmark:'isolation fixture',node:process.version,postgres:sql('show server_version'),
  accounts:Number(sql('select count(*) from public.accounts')),messages:Number(sql('select count(*) from public.messages')),
  reports:Number(sql('select count(*) from public.reports')),audit_entries:Number(sql('select count(*) from public.audit_logs'))}))
for(const [name,actors,args] of readOperations){
  ok(await get(actors[0],name,args),'benchmark warmup: '+name)
  for(const concurrency of [1,5,10,20]){
    await measureHttp(name+', local HTTP',concurrency,index=>get(actors[index%actors.length],name,args))
  }
}

