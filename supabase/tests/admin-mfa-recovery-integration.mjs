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
  admin('target',['verification.list','admin.mfa.recovery.approve']),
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
async function send(targetHandler,actor,path,body={}){
  const token=ok(await actor.client.auth.getSession()).session.access_token
  return targetHandler(new Request(url+'/api/verification/'+path,{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body),
  }))
}
sql('insert into member_private.admin_mfa_recovery_gate values(true)')
try {
  assert.equal((await send(handler,target,'queue')).status,200)
  const issue=async (actor,request)=>ok(await actor.client.rpc('issue_admin_mfa_recovery_session',{p_request:request}))
  const status=(actor,request,token,action='status')=>actor.client.rpc('admin_mfa_recovery_status',{
    p_request:request,p_action:action,p_recovery_token:token,
  })
  const cancelled=ok(await target.client.rpc('request_admin_mfa_recovery'))
  const cancelledToken=await issue(target,cancelled)
  assert.equal(ok(await status(target,cancelled,cancelledToken,'cancel')),'cancelled')
  assert.equal((await status(target,cancelled,cancelledToken)).error?.code,'42501')
  assert.equal((await executor.client.rpc('begin_admin_mfa_recovery_step',{p_action:'execute',p_request:cancelled})).error?.code,'42501')
  const expired=ok(await target.client.rpc('request_admin_mfa_recovery'))
  sql("update member_private.admin_mfa_recoveries set expires_at=now()-interval '1 second' where id="+literal(expired))
  assert.equal((await target.client.rpc('issue_admin_mfa_recovery_session',{p_request:expired})).error?.code,'42501')
  assert.equal((await reviewer.client.rpc('begin_admin_mfa_recovery_step',{p_action:'review',p_request:expired})).error?.code,'42501')
  const request=ok(await target.client.rpc('request_admin_mfa_recovery'))
  let recoveryToken=await issue(target,request)
  assert.equal(ok(await status(target,request,recoveryToken)),'identity_pending')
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
  }
  // Persist an execution claim, then interrupt before the worker makes its Auth call.
  const stoppedIntent=await authorize(interrupted,'execute')
  assert.equal(ok(await interrupted.client.rpc('apply_admin_mfa_recovery_step',{...args('execute'),p_intent:stoppedIntent})),'executing')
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
  assert.ok((await createClient(url,publishableKey,options).auth.refreshSession({refresh_token:old.refresh_token})).error)
  ok(await target.client.auth.signInWithPassword({email:target.email,password:target.password}))
  assert.equal((await send(handler,target,'queue')).status,403)
  assert.equal((await status(target,request,recoveryToken,'complete')).error?.code,'42501')
  const enrollmentToken=await issue(target,request)
  assert.equal((await status(target,request,enrollmentToken,'complete')).error?.code,'42501')
  await enrollFixtureTotp(target.client)
  assert.equal(ok(await status(target,request,enrollmentToken,'complete')),'completed')
  assert.equal((await status(target,request,enrollmentToken,'complete')).error?.code,'42501')
  assert.equal((await send(handler,target,'queue')).status,200)
  assert.equal(sql('select count(*) from member_private.admin_mfa_recovery_events where request_id='+literal(request)),'7')
  console.log('Z3-A recovery: default denial, independent TOTP review/approval/execution, interrupted lease retry, Auth reset and reenrollment passed')
} finally {
  sql('delete from member_private.admin_mfa_recovery_gate')
}
