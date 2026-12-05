import { totpCode } from './fixture-totp.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'
import { createVerificationHandler, createVerificationServer } from '../../server/verification.mjs'

const { LOCAL_API_URL: url, LOCAL_DB_URL: db, LOCAL_PUBLISHABLE_KEY: publishableKey, LOCAL_SERVICE_KEY: serviceKey } = process.env
assert.equal(new URL(url).origin, 'http://127.0.0.1:54321')
assert.equal(new URL(db).host, '127.0.0.1:54322')
const options = { auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, serviceKey, options)
const anon = createClient(url, publishableKey, options)
const sql = statement => execFileSync('psql', [db, '-v', 'ON_ERROR_STOP=1', '-At', '-c', statement], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
}).trim()
const quote = value => {
  assert.match(value, /^[a-f0-9-]{36}$/)
  return "'" + value + "'"
}
const ok = (reply, label) => {
  assert.equal(reply.error, null, label)
  return reply.data
}
const fixture = async handle => {
  const email = 'verification-' + handle + '@example.com'
  const password = randomUUID() + '-fixture'
  const { user } = ok(await service.auth.admin.createUser({ email, password, email_confirm: true }), 'create fixture')
  const client = createClient(url, publishableKey, options)
  const { session } = ok(await client.auth.signInWithPassword({ email, password }), 'login fixture')
  sql('insert into public.accounts(id,status) values(' + quote(user.id) + ",'active')")
  return { id: user.id, client, email, password, token: session.access_token }
}
const [owner, other, stopped, withdrawn, reviewer, unassigned] = await Promise.all(
  ['owner', 'other', 'stopped', 'withdrawn', 'reviewer', 'unassigned'].map(fixture),
)
sql("update public.accounts set status='suspended' where id=" + quote(stopped.id))
sql("update public.accounts set status='withdrawn' where id=" + quote(withdrawn.id))
sql("insert into public.admin_roles(code,name) values ('verification_fixture','Fictional reviewer')")
sql("insert into public.admin_role_permissions select r.id,p.id from public.admin_roles r cross join public.admin_permissions p where r.code='verification_fixture' and p.code like 'verification.%'")
const reviewerId = sql("insert into public.admins(auth_user_id,display_name,role_id,is_active) select " + quote(reviewer.id)
  + ",'Fictional assigned',id,true from public.admin_roles where code='verification_fixture' returning id").split('\n')[0]
sql("insert into public.admins(auth_user_id,display_name,role_id,is_active) select " + quote(unassigned.id)
  + ",'Fictional unassigned',id,true from public.admin_roles where code='verification_fixture'")

assert.equal(sql("select public::text from storage.buckets where id='verification-documents'"), 'false')
assert.equal(sql("select count(*) from pg_policies where schemaname='storage' and policyname in ('verification_objects_deny','verification_bucket_deny') and permissive='RESTRICTIVE'"), '2')
assert.equal(sql("select (not has_function_privilege('authenticated','public.verification_action(uuid,text,uuid,uuid,jsonb,uuid)','execute'))::text"), 'true')
assert.equal(sql("select (not has_table_privilege('authenticated','public.audit_logs','UPDATE'))::text"), 'true')

const server = createVerificationServer({ url, publishableKey, serviceKey, signedSeconds: 5, maxBytes: 65536 })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#abcdef' } }).png().toBuffer()
const jpeg = await sharp(png).jpeg().withMetadata({ density: 150 }).toBuffer()
const post = async (actor, route, body, mime = 'application/json') => {
  const response = await fetch(origin + route, {
    method: 'POST', body: mime === 'application/json' ? JSON.stringify(body) : body,
    headers: { 'Content-Type': mime, ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}) },
  })
  return { status: response.status, data: await response.json() }
}
const expect = async (response, status, label) => {
  const result = await response
  assert.equal(result.status, status, label)
  return result.data
}
const upload = (actor, suffix = '', bytes = jpeg, mime = 'image/jpeg') =>
  post(actor, '/submit?type=age&kind=passport' + suffix, bytes, mime)
const review = (actor, action, item, body) =>
  post(actor, '/' + action + '?request=' + item.request + '&document=' + item.document, body)
const bucket = service.storage.from('verification-documents')

try {
  await expect(upload(null), 401, 'anonymous upload')
  await expect(upload(stopped), 403, 'stopped upload')
  await expect(upload(withdrawn), 403, 'withdrawn upload')
  await expect(upload(owner, '', jpeg, 'image/gif'), 415, 'invalid MIME')
  await expect(upload(owner, '', png, 'image/jpeg'), 415, 'MIME spoof')
  await expect(upload(owner, '', jpeg.subarray(0, 40)), 415, 'corrupt image')
  await expect(upload(owner, '', Buffer.alloc(65537)), 413, 'test size cap')
  const pending = sql("insert into public.verification_requests(user_id,verification_type) values(" +
    quote(owner.id) + ",'age') returning id").split('\n')[0]
  const submissions = await Promise.all([upload(owner), upload(owner)])
  assert.deepEqual(submissions.map(item => item.status).sort(), [201, 403], 'single concurrent submission')
  let age = submissions.find(item => item.status === 201).data
  assert.equal(age.request, pending, 'retry resumes an unsubmitted request')
  await expect(upload(other, '&request=' + age.request), 403, 'other request upload')
  await expect(upload(owner, '&request=' + age.request), 403, 'cannot overwrite')
  assert.equal(sql('select (age_verified_at is null)::text from public.accounts where id=' + quote(owner.id)), 'true')
  const leaked = await other.client.rpc('verification_action', { p_actor: owner.id, p_action: 'reserve' })
  assert.ok(leaked.error, 'direct RPC rejected')
  const path = [owner.id, age.request, age.document].join('/')
  for (const actor of [anon, owner.client, other.client, stopped.client, reviewer.client]) {
    const storage = actor.storage.from('verification-documents')
    assert.ok((await storage.download(path)).error, 'direct object download prohibited')
    assert.ok((await storage.createSignedUrl(path, 60)).error, 'direct signing prohibited')
    const listed = await storage.list(owner.id + '/' + age.request)
    assert.ok(listed.error || listed.data.length === 0, 'direct list empty or denied')
    assert.ok((await storage.upload(path, jpeg, { contentType: 'image/jpeg', upsert: true })).error, 'direct storage write denied')
    await storage.remove([path])
  }
  assert.ok(!(await fetch(bucket.getPublicUrl(path).data.publicUrl)).ok, 'public URL fails')
  const listed = await expect(post(reviewer, '/list', {}), 200, 'review queue')
  assert.ok(listed.some(row => row.id === age.request && row.document_ids.includes(age.document)))
  const assign = item => review(reviewer, 'assign', item, { admin: reviewerId, reason: 'queue_assignment' })
  const sign = actor => review(actor, 'sign', age, { reason: 'case_review' })
  const decision = (actor, item) => review(actor, 'decide', item, { status: 'approved', reason: 'decision' })
  await expect(assign(age), 200, 'assignment')
  await expect(sign(other), 403, 'member signing denied')
  await expect(sign(unassigned), 403, 'unassigned signing denied')
  await expect(decision(owner, age), 403, 'self approval denied')
  await expect(decision(unassigned, age), 403, 'unassigned approval denied')
  const { url: temporary } = await expect(sign(reviewer), 200, 'assigned signing')
  const downloaded = await fetch(temporary)
  assert.equal(downloaded.status, 200, 'signed download')
  assert.equal((await sharp(Buffer.from(await downloaded.arrayBuffer())).metadata()).exif, undefined, 'EXIF stripped')
  assert.ok(!(await fetch(temporary.replace(age.document, randomUUID()))).ok, 'path tamper')
  sql("delete from public.admin_role_permissions where permission_id=(select id from public.admin_permissions where code='verification.document.read') and role_id=(select id from public.admin_roles where code='verification_fixture')")
  await expect(sign(reviewer), 403, 'revoked permission denies new URLs')
  sql("update public.verification_requests set assigned_admin_id=null where id="+quote(age.request))
  const oldSid=JSON.parse(Buffer.from(reviewer.token.split('.')[1],'base64url')).session_id
  sql('delete from auth.sessions where id='+quote(oldSid))
  assert.equal((await fetch(temporary)).status,200,
    'already-issued URL stays valid after assignment, permission and session revocation')
  const renewed=ok(await reviewer.client.auth.signInWithPassword({email:reviewer.email,password:reviewer.password}),'renew fictional reviewer session')
  reviewer.token=renewed.session.access_token
  sql("update public.verification_requests set assigned_admin_id="+quote(reviewerId)+" where id="+quote(age.request))

  await delay(6100)
  assert.ok(!(await fetch(temporary)).ok, 'expired signed URL')
  sql("insert into public.admin_role_permissions select r.id,p.id from public.admin_roles r cross join public.admin_permissions p where r.code='verification_fixture' and p.code='verification.document.read'")
  await expect(review(reviewer, 'resubmit', age, { reason: 'resubmission' }), 200, 'request resubmission')
  const replacement = await expect(upload(owner, '&request=' + age.request), 201, 'resubmission')
  assert.notEqual(replacement.document, age.document)
  await expect(review(reviewer, 'delete', age, { reason: 'retention' }), 200, 'discard prior file')
  assert.equal(sql('select status from public.verification_documents where id=' + quote(age.document)), 'deleted')
  age = replacement
  await expect(assign(age), 200, 'assign resubmission')
  const reviews = await Promise.all([decision(reviewer, age), decision(reviewer, age)])
  assert.deepEqual(reviews.map(item => item.status).sort(), [200, 403], 'single concurrent approval')
  assert.equal(sql('select (age_verified_at is not null and identity_verified_at is null)::text from public.accounts where id=' + quote(owner.id)), 'true')
  const identity = await expect(post(owner, '/submit?type=identity&kind=passport', png, 'image/png'), 201, 'identity upload')
  await expect(assign(identity), 200, 'assign identity')
  await expect(decision(reviewer, identity), 200, 'approve identity independently')
  assert.equal(sql('select (age_verified_at is not null and identity_verified_at is not null)::text from public.accounts where id=' + quote(owner.id)), 'true')
  const events = await expect(post(reviewer, '/audit', {}), 200, 'audit access')
  assert.ok(events.some(e => e.action === 'verification_sign' && e.outcome === 'success' && e.request_key))
  assert.ok(events.some(e => e.action === 'verification_sign' && e.outcome === 'denied'))
  assert.equal(events.filter(e => e.action === 'verification_decide' && e.outcome === 'success').length, 2)
  assert.ok(!JSON.stringify(events).includes(temporary))
  assert.ok(!JSON.stringify(events).includes(reviewer.token))
  assert.ok(!JSON.stringify(events).includes(serviceKey))
  assert.ok((await reviewer.client.from('audit_logs').update({ outcome: 'failed' }).eq('id', events[0].id)).error)
  assert.ok((await reviewer.client.from('audit_logs').delete().eq('id', events[0].id)).error)
  await expect(post(owner, '/audit', {}), 403, 'owner audit denied')
  console.log('Phase 2-D SQL, authenticated API, private Storage, image validation, signing and audit passed.')
} finally {
  await new Promise(resolve => server.close(resolve))
}

if(sql("select (to_regprocedure('public.verification_workspace(uuid,text,uuid,uuid,jsonb,uuid)') is not null)::text")==='true') {
  const handler=createVerificationHandler({url,publishableKey,serviceKey,workspaceOnly:true})
  const send=(actor,path,data={},mime='application/json')=>handler(new Request(origin+'/api/verification/'+path,{
    method:'POST',headers:{'Content-Type':mime,...(actor?{Authorization:'Bearer '+actor.token}:{})},
    body:mime==='application/json'?JSON.stringify(data):data,
  }))
  const result=async(response,status,label)=>{
    const reply=await response
    assert.equal(reply.status,status,label)
    return reply.json()
  }
  sql("insert into public.account_private(user_id,birth_date) values ("+quote(other.id)+",'1995-07-01')")
  await result(send(null,'status'),401,'anonymous status denied')
  await result(send(stopped,'status'),403,'suspended status denied')
  await result(send(other,'queue'),403,'member queue denied')
  assert.equal((await other.client.rpc('verification_workspace',{actor:reviewer.id,operation:'queue'})).error?.code,'42501')
  const submission=await result(send(other,'submit?type=age&kind=passport',jpeg,'image/jpeg'),201,'workspace upload')
  const caseQuery='?request='+submission.request
  const documentQuery=caseQuery+'&document='+submission.document
  await result(send(other,'submit?type=age&kind=passport',jpeg,'image/jpeg'),403,'duplicate submission')
  const own=await result(send(other,'status'),200,'owner status')
  assert.equal(own.requests[0].id,submission.request)
  assert.ok(!('assigned_admin_id' in own.requests[0]))
  const queue=await result(send(reviewer,'queue',{member:other.id}),200,'reviewer queue')
  assert.equal(queue.requests[0].id,submission.request)
  const factor=ok(await reviewer.client.auth.mfa.enroll({factorType:'totp'}),'workspace authenticator enrollment')
  let previousCode
  async function confirmIntent(operation,target,payload){
    const start=payload
      ?await reviewer.client.rpc('begin_verification_mutation',{p_action:operation,p_request:target,p_payload:payload})
      :await reviewer.client.rpc('begin_verification_step_up',{p_operation:operation,p_document:target})
    const intent=ok(start,'operation challenge')
    let code=totpCode(factor.totp.secret)
    while(code===previousCode){
      await new Promise(resolve=>setTimeout(resolve,500))
      code=totpCode(factor.totp.secret)
    }
    const completed=ok(await reviewer.client.auth.mfa.challengeAndVerify({factorId:factor.id,code}),'document authenticator verification')
    previousCode=code
    return {intent,admin:{...reviewer,token:completed.access_token}}
  }
  async function authorizeMutation(operation,payload){
    const {intent,admin}=await confirmIntent(operation,submission.request,payload)
    return {admin,data:{...payload,intent}}
  }
  async function mutate(operation,payload,label){
    const {admin,data}=await authorizeMutation(operation,payload)
    await result(send(admin,operation+caseQuery,data),200,label)
  }
  const assignment={admin:reviewerId,reason:'queue_assignment'}
  await result(send(reviewer,'assign'+caseQuery,assignment),403,'password session cannot assign a review')
  assert.equal((await other.client.rpc('begin_verification_mutation',{
    p_action:'assign',p_request:submission.request,p_payload:assignment,
  })).error?.code,'42501')
  const firstAssignment=await authorizeMutation('assign',assignment)
  await result(send(firstAssignment.admin,'assign'+caseQuery,{...firstAssignment.data,admin:reviewerId,reason:'different'}),403,'changed assignment rejected')
  await result(send(firstAssignment.admin,'unassign'+caseQuery,firstAssignment.data),403,'assignment approval is scoped to its operation')
  await result(send(firstAssignment.admin,'assign?request='+randomUUID(),firstAssignment.data),403,'assignment approval is scoped to its case')
  await result(send(firstAssignment.admin,'assign'+caseQuery,firstAssignment.data),200,'assign')
  await result(send(unassigned,'detail'+caseQuery),403,'assigned detail enforced')
  const detail=await result(send(reviewer,'detail'+caseQuery),200,'assigned detail')
  assert.equal(detail.birth_date,'1995-07-01')
  await result(send(reviewer,'view'+documentQuery),403,'password session cannot view the document')
  const viewAuth=await confirmIntent('verification.view',submission.document)
  await result(send(viewAuth.admin,'delete'+documentQuery,{intent:viewAuth.intent,reason:'retention'}),403,'view approval cannot be used for deletion')
  assert.equal((await send(viewAuth.admin,'view'+documentQuery,{intent:viewAuth.intent})).status,200)
  await result(send(viewAuth.admin,'view'+documentQuery,{intent:viewAuth.intent}),403,'consumed approval cannot be reused')

  await mutate('unassign',{},'unassign')
  await result(send(reviewer,'view'+documentQuery),403,'former reviewer denied')
  await mutate('assign',assignment,'reassign')
  await mutate('decision',{status:'resubmit_required',member_reason:'unreadable',
    internal_code:'manual_followup'},'resubmit reason')
  const notice=await result(send(other,'status'),200,'member feedback')
  assert.equal(notice.requests[0].rejection_reason,'unreadable')
  assert.ok(!JSON.stringify(notice).includes('manual_followup'))
  const replacement=await result(send(other,'submit'+caseQuery+'&type=age&kind=passport',jpeg,'image/jpeg'),201,'workspace resubmission')
  await mutate('assign',assignment,'assign replacement')
  await result(send(reviewer,'decision'+caseQuery,{status:'approved'}),403,'checks required')
  const approval=await authorizeMutation('decision',{status:'approved',checks:true})
  const outcomes=await Promise.all([1,2].map(()=>send(approval.admin,'decision'+caseQuery,approval.data)))
  assert.deepEqual(outcomes.map(response=>response.status).sort(),[200,403])
  const approved=await result(send(other,'status'),200,'approved status')
  assert.ok(approved.age_verified && !approved.identity_verified)
  const history=await result(send(reviewer,'detail'+caseQuery),200,'case history')
  assert.ok(history.history.some(event=>event.after_status==='resubmit_required'))
  assert.ok(history.deletable.includes(submission.document))
  const deleteAuth=await confirmIntent('verification.delete',submission.document)
  await result(send(deleteAuth.admin,'delete'+documentQuery,{intent:deleteAuth.intent,reason:'retention'}),200,'delete superseded fixture')
  await result(send(reviewer,'delete'+documentQuery,{reason:'retention'}),403,'already deleted fixture')
  const logs=await result(send(reviewer,'audit'+caseQuery),200,'audit')
  assert.ok(logs.some(log=>log.action==='verification_read' && log.outcome==='success'))

  const oldBearer=deleteAuth.admin.token
  const oldClient=createClient(url,publishableKey,{
    auth:{persistSession:false,autoRefreshToken:false},global:{headers:{Authorization:'Bearer '+oldBearer}},
  })
  const check={p_document:replacement.document,p_request:submission.request}
  assert.equal(ok(await oldClient.rpc('check_verification_view',check),'elevated factor still valid'),true)
  ok(await reviewer.client.auth.mfa.unenroll({factorId:factor.id}),'Supabase Auth directly unenrolls the verified factor')
  assert.equal((await oldClient.rpc('check_verification_view',check)).error?.code,'42501',
    'old elevated JWT cannot authorize document access after direct MFA removal')

  const enrolled=ok(await reviewer.client.auth.mfa.enroll({factorType:'totp'}),'reenroll before managed removal')
  const firstCode=totpCode(enrolled.totp.secret)
  ok(await reviewer.client.auth.mfa.challengeAndVerify({factorId:enrolled.id,code:firstCode}),'prove the new factor')
  const removalIntent=ok(await reviewer.client.rpc('begin_admin_mfa_removal',{p_factor:enrolled.id}),'factor removal challenge')
  const staleToken=ok(await reviewer.client.auth.getSession()).session.access_token
  await result(send({...reviewer,token:staleToken},'mfa-remove',{intent:removalIntent,factor:enrolled.id}),403,'stale TOTP cannot remove factor')
  let code=totpCode(enrolled.totp.secret)
  while(code===firstCode){
    await delay(500)
    code=totpCode(enrolled.totp.secret)
  }
  const removalSession=ok(await reviewer.client.auth.mfa.challengeAndVerify({factorId:enrolled.id,code}),'authorize factor removal')
  const removalActor={...reviewer,token:removalSession.access_token}
  await result(send(removalActor,'mfa-remove',{intent:removalIntent,factor:factor.id}),403,'removal tied to the verified factor')
  await result(send(removalActor,'mfa-remove',{intent:removalIntent,factor:enrolled.id}),200,'remove authenticator using Auth')
  assert.equal(sql('select count(*) from auth.sessions where user_id='+quote(reviewer.id)),'0')
  assert.equal(sql('select count(*) from member_private.admin_mfa_removals where id='+quote(removalIntent)+' and completed_at is not null'),'1')
  assert.equal(sql("select count(*) from public.audit_logs where request_key="+quote(removalIntent)+
    " and action in ('safety_mfa_removal_requested','safety_mfa_removed')"),'2')
  await result(send(removalActor,'queue'),401,'removed factor session revoked')
  const relogin=ok(await reviewer.client.auth.signInWithPassword({email:reviewer.email,password:reviewer.password}),'fresh password session')
  await result(send({...reviewer,token:relogin.session.access_token},'queue'),403,'administration blocked until reenrollment')
  const replacementFactor=ok(await reviewer.client.auth.mfa.enroll({factorType:'totp'}),'enroll replacement after removal')
  const afterRemoval=ok(await reviewer.client.auth.mfa.challengeAndVerify({
    factorId:replacementFactor.id,code:totpCode(replacementFactor.totp.secret),
  }),'verify replacement after removal')
  await result(send({...reviewer,token:afterRemoval.access_token},'queue'),200,'administration restored after renewed MFA')
}
