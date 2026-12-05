import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {createClient} from '@supabase/supabase-js'
import {createVerificationHandler} from '../../server/verification.mjs'
import {enrollFixtureTotp} from './fixture-totp.mjs'

const {LOCAL_API_URL:url,LOCAL_DB_URL:db,LOCAL_PUBLISHABLE_KEY:publishableKey,LOCAL_SERVICE_KEY:serviceKey}=process.env
assert.equal(new URL(url).origin,'http://127.0.0.1:54321')
assert.equal(new URL(db).host,'127.0.0.1:54322')
const options={auth:{persistSession:false,autoRefreshToken:false}}
const service=createClient(url,serviceKey,options)
const sql=statement=>execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-At','-c',statement],{encoding:'utf8'}).trim()
const literal=id=>{assert.match(id,/^[0-9a-f-]{36}$/);return "'"+id+"'"}
function ok(reply){assert.equal(reply.error?.code,undefined,reply.error?.message);return reply.data}
async function admin(label,permissions){
  const email='recovery-'+label+'@example.com',password=randomUUID()+'-fixture'
  const user=ok(await service.auth.admin.createUser({email,password,email_confirm:true})).user
  const client=createClient(url,publishableKey,options)
  ok(await client.auth.signInWithPassword({email,password}))
  const role=literal(randomUUID()),actor=literal(user.id)
  sql(`insert into public.accounts(id,status,registration_completed) values(${actor},'active',true);
    insert into public.admin_roles(id,code,name) values(${role},'test-recovery-${label}','Fictional operator');
    insert into public.admins(auth_user_id,display_name,role_id,is_active) values(${actor},'Fictional operator',${role},true);
    insert into public.admin_role_permissions select ${role},id from public.admin_permissions
      where code in (${permissions.map(p=>"'"+p+"'").join(',')})`)
  return {client,email,password,id:user.id}
}
const [target,reviewer,approver,executor,interrupted]=await Promise.all([
  admin('target',['verification.list','verification.assign','admin.mfa.recovery.approve','reports.list','safety.signals.list',
    'safety.appeals.review','safety.audit.list','support.inquiries.list','safety.storage.recover']),
  admin('reviewer',['admin.mfa.recovery.review']),
  admin('approver',['admin.mfa.recovery.approve']),
  admin('executor',['admin.mfa.recovery.execute']),
  admin('interrupted',['admin.mfa.recovery.execute']),
])
await enrollFixtureTotp(target.client)
const old=ok(await target.client.auth.getSession()).session
const oldClient=createClient(url,publishableKey,{...options,global:{headers:{Authorization:'Bearer '+old.access_token}}})
assert.equal((await target.client.rpc('request_admin_mfa_recovery')).error?.code,'42501')
const config={url,publishableKey,serviceKey,workspaceOnly:true}
const disabled=createVerificationHandler(config)
const handler=createVerificationHandler({...config,enableIsolatedMfaRecovery:true})
const legacy=createVerificationHandler({...config,workspaceOnly:false})
const privilegedReads=['list_report_cases','list_safety_signals','list_signal_reviews','list_safety_appeals',
  'list_safety_audit','list_support_inquiries','list_safety_orphans']
const objects=[['verification-documents','image/jpeg'],['report-photo-evidence','image/webp'],['safety-case-attachments','image/png']]
  .map(([bucket,contentType])=>({bucket,contentType,path:randomUUID()}))
async function send(targetHandler,actor,path,body={}){
  const token=ok(await actor.client.auth.getSession()).session.access_token
  return targetHandler(new Request(url+'/api/verification/'+path,{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body),
  }))
}
async function assertPrivilegedReadsDenied(label){
  for(const name of privilegedReads){
    const response=await target.client.rpc(name)
    assert.equal(response.error?.code,'42501',label+' '+name)
    assert.equal(response.data,null,label+' '+name)
  }
}
sql('insert into member_private.admin_mfa_recovery_gate values(true)')
try {
  for(const {bucket,path,contentType} of objects){
    const fixtureStorage=service.storage.from(bucket)
    ok(await fixtureStorage.upload(path,new Uint8Array([3,1,4]),{contentType}))
    assert.equal((await ok(await fixtureStorage.download(path)).arrayBuffer()).byteLength,3)
  }
  assert.equal((await send(handler,target,'queue')).status,200)
  assert.deepEqual(ok(await target.client.from('admins').select('auth_user_id')),[{auth_user_id:target.id}])
  assert.equal((await send(legacy,target,'list')).status,200,'legacy listing control')
  for(const name of privilegedReads)ok(await target.client.rpc(name))
  const issue=async (actor,request)=>ok(await actor.client.rpc('issue_admin_mfa_recovery_session',{p_request:request}))
  const status=(actor,request,token,action='status')=>actor.client.rpc('admin_mfa_recovery_status',{
    p_request:request,p_action:action,p_recovery_token:token,
  })
  const cancelled=ok(await target.client.rpc('request_admin_mfa_recovery'))
  const cancelledToken=await issue(target,cancelled)
  assert.equal(ok(await status(target,cancelled,cancelledToken,'cancel')),'cancelled')
  assert.equal((await status(target,cancelled,cancelledToken)).error?.code,'42501')
  assert.equal((await send(handler,target,'queue')).status,200,'valid ordinary session after cancellation')
  assert.equal((await executor.client.rpc('begin_admin_mfa_recovery_step',{p_action:'execute',p_request:cancelled})).error?.code,'42501')
  const expired=ok(await target.client.rpc('request_admin_mfa_recovery'))
  sql("update member_private.admin_mfa_recoveries set expires_at=now()-interval '1 second' where id="+literal(expired))
  assert.equal((await target.client.rpc('issue_admin_mfa_recovery_session',{p_request:expired})).error?.code,'42501')
  assert.equal((await reviewer.client.rpc('begin_admin_mfa_recovery_step',{p_action:'review',p_request:expired})).error?.code,'42501')
  assert.equal((await send(handler,target,'queue')).status,200,'valid ordinary session after case expiry')
  const request=ok(await target.client.rpc('request_admin_mfa_recovery'))
  let recoveryToken=await issue(target,request)
  assert.equal(ok(await status(target,request,recoveryToken)),'identity_pending')
  assert.deepEqual(ok(await target.client.from('admins').select('auth_user_id')),[])
  await assertPrivilegedReadsDenied('identity_pending')
  for(const path of ['queue','reviewers','detail','view','assign','unassign','decision','audit','delete']){
    assert.equal((await send(handler,target,path)).status,403,'workspace '+path)
  }
  for(const path of ['list','sign','decide','resubmit','audit','delete']){
    assert.equal((await send(legacy,target,path)).status,403,'legacy '+path)
  }
  const directWorkspace=await service.rpc('verification_workspace',{actor:target.id,operation:'queue'})
  assert.equal(ok(directWorkspace),null,'service workspace rechecks the explicitly supplied actor')
  const factors=ok(await target.client.auth.mfa.listFactors())
  assert.equal((await target.client.rpc('begin_admin_mfa_removal',{p_factor:factors.totp[0].id})).error?.code,'42501')
  for(const table of ['verification_documents','report_evidence','audit_logs']){
    assert.ok((await target.client.from(table).select('*').limit(1)).error,table)
  }
  for(const {bucket,path} of objects){
    const response=await target.client.storage.from(bucket).download(path)
    assert.ok(response.error,bucket)
    assert.equal(response.data,null,bucket)
  }
  console.log('A1-01 gate: seven RPC controls, nine workspace routes, six legacy routes, three REST tables and three Storage objects')
  assert.equal((await status(target,request,null)).error?.code,'42501')
  assert.equal((await status(target,request,randomUUID())).error?.code,'42501')
  assert.equal((await status(reviewer,request,recoveryToken)).error?.code,'42501')
  const sibling=createClient(url,publishableKey,options)
  ok(await sibling.auth.signInWithPassword({email:target.email,password:target.password}))
  assert.equal((await status({client:sibling},request,recoveryToken)).error?.code,'42501')
  assert.equal((await status(target,request,recoveryToken,'approve')).error?.code,'42501')
  assert.equal((await status(target,expired,recoveryToken)).error?.code,'42501')
  assert.notEqual((await target.client.rpc('admin_mfa_recovery_status',{p_request:request,p_action:'status'})).error,null)
  sql("update member_private.admin_mfa_recovery_sessions set expires_at=clock_timestamp()-interval '1 second' where request_id="+literal(request))
  assert.equal((await status(target,request,recoveryToken)).error?.code,'42501')
  const expiredToken=recoveryToken
  recoveryToken=await issue(target,request)
  assert.equal((await status(target,request,expiredToken)).error?.code,'42501')
  sql('update public.admins set is_active=false where auth_user_id='+literal(target.id))
  assert.equal((await status(target,request,recoveryToken)).error?.code,'42501')
  sql('update public.admins set is_active=true where auth_user_id='+literal(target.id))
  assert.equal((await status(target,request,recoveryToken)).error?.code,'42501')
  recoveryToken=await issue(target,request)
  assert.equal(ok(await status(target,request,recoveryToken)),'identity_pending')
  const tokenOnly=createClient(url,publishableKey,{...options,global:{headers:{Authorization:'Bearer '+recoveryToken}}})
  const tokenOnlyRead=await tokenOnly.rpc('list_report_cases')
  assert.ok(tokenOnlyRead.error,'a recovery token cannot authenticate to the data API')
  assert.equal(tokenOnlyRead.data,null)
  const tokenOnlyHttp=await handler(new Request(url+'/api/verification/queue',{
    method:'POST',headers:{authorization:'Bearer '+recoveryToken,'content-type':'application/json'},body:'{}',
  }))
  assert.equal(tokenOnlyHttp.status,401,'a recovery token cannot authenticate to the workspace')
  assert.equal(ok(await target.client.rpc('request_admin_mfa_recovery')),request)
  assert.equal((await send(handler,target,'queue')).status,403)
  const args=action=>({p_action:action,p_request:request})
  assert.equal((await target.client.rpc('begin_admin_mfa_recovery_step',args('approve'))).error?.code,'42501')
  assert.equal((await reviewer.client.rpc('begin_admin_mfa_recovery_step',args('approve'))).error?.code,'42501')
  assert.equal((await executor.client.rpc('begin_admin_mfa_recovery_step',args('execute'))).error?.code,'42501')
  async function authorize(actor,action){
    const intent=ok(await actor.client.rpc('begin_admin_mfa_recovery_step',args(action)))
    await enrollFixtureTotp(actor.client)
    return intent
  }
  for (const [actor,action,state] of [[reviewer,'review','reviewed'],[approver,'approve','approved']]){
    const intent=await authorize(actor,action)
    const responses=await Promise.all(Array.from({length:2},()=>actor.client.rpc('apply_admin_mfa_recovery_step',{...args(action),p_intent:intent})))
    assert.equal(responses.filter(r=>r.data===state).length,1)
    assert.equal(responses.filter(r=>r.error?.code==='42501').length,1)
    await assertPrivilegedReadsDenied(state)
  }
  // Persist an execution claim, then interrupt before the worker makes its Auth call.
  const stoppedIntent=await authorize(interrupted,'execute')
  assert.equal(ok(await interrupted.client.rpc('apply_admin_mfa_recovery_step',{...args('execute'),p_intent:stoppedIntent})),'executing')
  await assertPrivilegedReadsDenied('executing')
  assert.equal((await executor.client.rpc('begin_admin_mfa_recovery_step',args('execute'))).error?.code,'42501')
  assert.equal((await send(handler,target,'queue')).status,403)
  assert.equal(sql('select count(*) from auth.mfa_factors where user_id='+literal(target.id)),'1')
  sql("update member_private.admin_mfa_recoveries set lease_until=now()-interval '1 second' where id="+literal(request))
  const intent=await authorize(executor,'execute')
  assert.equal((await send(disabled,executor,'mfa-recovery-execute',{request,intent})).status,404)
  const results=await Promise.all(Array.from({length:2},()=>send(handler,executor,'mfa-recovery-execute',{request,intent})))
  assert.deepEqual(results.map(r=>r.status).sort(),[200,403])
  assert.equal(sql('select count(*) from auth.mfa_factors where user_id='+literal(target.id)),'0')
  assert.equal(sql('select count(*) from auth.sessions where user_id='+literal(target.id)),'0')
  assert.equal((await oldClient.rpc('request_admin_mfa_recovery')).error?.code,'42501')
  assert.deepEqual(ok(await oldClient.from('admins').select('auth_user_id')),[])
  assert.ok((await createClient(url,publishableKey,options).auth.refreshSession({refresh_token:old.refresh_token})).error)
  ok(await target.client.auth.signInWithPassword({email:target.email,password:target.password}))
  assert.equal((await send(handler,target,'queue')).status,403)
  await assertPrivilegedReadsDenied('reenroll')
  assert.equal((await status(target,request,recoveryToken,'complete')).error?.code,'42501')
  const enrollmentToken=await issue(target,request)
  assert.equal((await status(target,request,enrollmentToken,'complete')).error?.code,'42501')
  await enrollFixtureTotp(target.client)
  await assertPrivilegedReadsDenied('verified TOTP before recovery completion')
  assert.equal(ok(await status(target,request,enrollmentToken,'complete')),'completed')
  assert.equal((await status(target,request,enrollmentToken,'complete')).error?.code,'42501')
  assert.equal((await send(handler,target,'queue')).status,200)
  for(const name of privilegedReads)ok(await target.client.rpc(name))
  assert.equal(sql('select count(*) from member_private.admin_mfa_recovery_events where request_id='+literal(request)),'7')
  console.log('Z3-A recovery: default denial, independent TOTP review/approval/execution, interrupted lease retry, Auth reset and reenrollment passed')
} finally {
  for(const {bucket,path} of objects)await service.storage.from(bucket).remove([path])
  sql('delete from member_private.admin_mfa_recovery_gate')
}
