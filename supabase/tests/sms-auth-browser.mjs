import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'

export async function exerciseSmsAuth(browser, origin) {
  const {VITE_SUPABASE_URL:api,VITE_SUPABASE_PUBLISHABLE_KEY:key,LOCAL_DB_URL:db,
    SMS_TEST_NUMBER:phone,SMS_TEST_OTHER:other,SMS_TEST_CODE:code}=process.env
  assert.equal(new URL(api).origin,'http://127.0.0.1:54321')
  assert.equal(new URL(db).host,'127.0.0.1:54322')
  assert.ok(/^\+81\d{10}$/.test(phone) && /^\+81\d{10}$/.test(other) && /^\d{6}$/.test(code))
  const badCode=String((Number(code)+1)%1_000_000).padStart(6,'0')
  const sql=(...args)=>execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-At',...args],
    {encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim()
  const sdk=()=>createClient(api,key,{auth:{persistSession:false,autoRefreshToken:false}})
  const backend=sdk()
  const request=target=>backend.auth.signInWithOtp({phone:target,options:{shouldCreateUser:false,channel:'sms'}})
  const check=token=>backend.auth.verifyOtp({phone,token,type:'sms'})
  const context=await browser.newContext()
  const page=await context.newPage()
  const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor()
  try {
    const settings=await fetch(api+'/auth/v1/settings',{headers:{apikey:key}})
    assert.ok(settings.ok && (await settings.json()).external?.phone,'Phone Auth is enabled in the disposable stack')
    assert.ok((await request(other)).error,'login-only must not register unknown phone')
    assert.equal(sql('-c',"select count(*) from auth.users where phone in ('"+other+"','"+other.slice(1)+"')"),'0')
    await page.goto(origin)
    await page.getByRole('button',{name:'電話番号で続ける',exact:true}).click()
    await heading('電話番号で続ける')
    await page.getByLabel('電話番号（日本 +81）').fill('+12025550123')
    await page.getByRole('button',{name:'認証コードを送信'}).click()
    await page.getByText('日本の携帯電話番号を入力してください。',{exact:false}).waitFor()
    await page.getByLabel('電話番号（日本 +81）').fill('0'+phone.slice(3))
    await page.getByLabel('SMSで新規登録する').check()
    const signupReply=page.waitForResponse(reply=>new URL(reply.url()).pathname==='/auth/v1/otp' && reply.request().method()==='POST')
    await page.getByRole('button',{name:'認証コードを送信'}).click()
    const reply=await signupReply
    if (!reply.ok()) {
      const error=await reply.json()
      const errorCode=String(error.error_code ?? error.code ?? '').replace(/[^a-z0-9_]/g,'')
      assert.fail('Fixed OTP signup failed with HTTP '+reply.status()+' and code '+errorCode)
    }
    await heading('SMS認証コード')
    assert.ok(await page.getByRole('button',{name:/再送まで/}).isDisabled())
    assert.equal(await page.getByText(phone,{exact:false}).count(),0)
    assert.equal((await request(phone)).error?.code,'over_sms_send_rate_limit','direct API resend is throttled')
    await page.getByLabel('6桁の認証コード').fill(badCode)
    await page.getByRole('button',{name:'認証する',exact:true}).click()
    await page.getByText('認証コードが一致しないか、期限切れです。',{exact:false}).waitFor()
    await page.getByLabel('6桁の認証コード').fill(code)
    await page.getByRole('button',{name:'認証する',exact:true}).click()
    await heading('電話番号を確認しました')
    assert.equal(await page.evaluate(number=>{
      const stored=localStorage.getItem('sereness-email-auth') ?? ''
      return stored.includes(number) || stored.includes(number.slice(1))
    },phone),false,'phone is absent from the SDK session JSON')
    await page.reload()
    await heading('電話番号を確認しました')
    const actor=sql('-c',"select id from auth.users where phone in ('"+phone+"','"+phone.slice(1)+"')")
    assert.match(actor,/^[a-f0-9-]{36}$/)
    assert.equal(sql('-c',"select count(*) from public.accounts where id='"+actor+"'"),'0','identity alone does not activate')
    sql('-f',fileURLToPath(new URL('sms-delivery-fixture.sql',import.meta.url)))
    execFileSync('bash',[fileURLToPath(new URL('enable-local-sms-fixture.sh',import.meta.url)),'generated'],
      {stdio:['ignore','pipe','inherit']})
    assert.ok((await check(code)).error,'consumed code is rejected once the fixed-code bypass is removed')
    const backdate=interval=>sql('-c',"update auth.users set confirmation_sent_at=now()-interval '"+interval+"' where id='"+actor+"'")
    const generated=()=>sql('-c',"select otp from sms_delivery_fixture.messages where user_id='"+actor+"' order by id desc limit 1")
    backdate('61 seconds')
    assert.ok(!(await request(phone)).error,'resend after server cooldown')
    const expired=generated()
    assert.ok(/^\d{6}$/.test(expired),'the local hook received a generated OTP')
    backdate('301 seconds')
    assert.equal((await check(expired)).error?.code,'otp_expired','expired challenge rejected')
    assert.ok(!(await request(phone)).error)
    const replaced=generated()
    backdate('61 seconds')
    assert.ok(!(await request(phone)).error)
    const fresh=generated()
    assert.ok(fresh!==replaced,'resend produced a different generated OTP')
    assert.equal((await check(replaced)).error?.code,'otp_expired','resend invalidates the previous code')
    const second=await check(fresh)
    assert.ok(!second.error && second.data.user?.id===actor,'same phone uses the existing UUID')
    assert.equal((await check(fresh)).error?.code,'otp_expired','actual generated OTP is single-use')
    for (let i=0;i<2;i++) {
      backdate('61 seconds')
      assert.ok(!(await request(phone)).error)
    }
    backdate('61 seconds')
    assert.equal((await request(phone)).error?.status,429,'local hook caps direct API sends at five')
    assert.equal(sql('-c',"select count(*) from sms_delivery_fixture.messages where user_id='"+actor+"'"),'5')
    assert.equal((await backend.rpc('onboarding_status')).data,'unconfirmed')
    const profile={p_nickname:'SMS Fixture',p_birth_date:'1995-07-01',p_gender:'male',p_preferred_gender:'any',
      p_prefecture:'Tokyo',p_purpose:'dating',p_marital_history:'never',p_not_high_school:true,
      p_terms_version:'local-v1',p_privacy_version:'local-v1'}
    assert.equal((await backend.rpc('complete_onboarding',profile)).error?.code,'42501')
    assert.equal((await backend.from('account_private').select('phone_number').eq('user_id',actor)).error?.code,'42501')

    // Prototype A is deliberately applied only after current-rule tests, outside migrations.
    sql('-f',fileURLToPath(new URL('phone-only-onboarding.proposal.sql',import.meta.url)))
    await page.reload()
    await heading('初回プロフィール登録')
    const retries=await Promise.all([backend.rpc('complete_onboarding',profile),backend.rpc('complete_onboarding',profile)])
    assert.ok(retries.every(r=>!r.error && r.data==='home_unverified'),'retries produce one activated account')
    assert.equal(sql('-c',"select count(*) from public.accounts where id='"+actor+"' and email_verified_at is null and age_verified_at is null and identity_verified_at is null"),'1')
    assert.equal((await backend.from('profiles').select('user_id').eq('user_id',actor).single()).data?.user_id,actor)
    assert.equal((await backend.from('accounts').update({age_verified_at:new Date().toISOString()}).eq('id',actor)).error?.code,'42501')
    assert.equal((await backend.from('admins').insert({auth_user_id:actor})).error?.code,'42501')
    assert.equal(sql('-c',"select has_column_privilege('authenticated','public.account_private','phone_number','SELECT')::text"),'false')
    sql('-c',"update auth.users set email='pending-"+actor+"@example.com' where id='"+actor+"'")
    assert.equal((await backend.rpc('onboarding_status')).data,'unconfirmed','phone cannot replace confirmation of an existing email')
    assert.deepEqual((await backend.from('profiles').select('user_id').eq('user_id',actor)).data,[])
    sql('-c',"update auth.users set email=null where id='"+actor+"'")
    sql('-c',"update public.accounts set status='suspended' where id='"+actor+"'")
    await page.reload()
    await heading('利用停止中')
    assert.deepEqual((await backend.from('profiles').select('user_id').eq('user_id',actor)).data,[])
    await page.getByRole('button',{name:'ログアウト'}).click()
    await heading('ログイン')
    const attempts=[]
    for (let i=0;i<40;i++) {
      const response=await check(badCode)
      assert.ok(response.error)
      attempts.push(response.error.status)
      if (response.error.status===429) break
    }
    assert.ok(attempts.includes(429),'direct API verification has an IP rate limit')
    sql('-c','drop schema sms_delivery_fixture cascade')
  } finally {
    await context.close()
  }
  console.log('Fixed local SMS OTP, direct rate limits, current activation gate and disposable phone-only prototype passed.')
}
