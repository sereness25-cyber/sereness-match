import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

export async function exerciseGoogleAuth(browser, origin) {
  const api = process.env.VITE_SUPABASE_URL
  const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY
  assert.equal(new URL(api).origin,'http://127.0.0.1:54321')
  const options = {auth:{persistSession:false,autoRefreshToken:false}}
  const admin = createClient(api,process.env.LOCAL_SERVICE_KEY,options)
  const credentials = {email:'google-test-'+randomUUID()+'@example.com',password:randomUUID()+'!Test'}
  const {data:created,error:creationError}=await admin.auth.admin.createUser({
    ...credentials,email_confirm:true,user_metadata:{
      full_name:'Synthetic Provider Name',avatar_url:'https://example.invalid/provider-avatar.png',
    },
  })
  assert.ok(!creationError && created.user)
  const client=createClient(api,key,options)
  const {data:signed,error:signInError}=await client.auth.signInWithPassword(credentials)
  assert.ok(!signInError && signed.session)
  // Only the provider-facing navigation and successful code exchange are simulated.
  const context=await browser.newContext()
  const page=await context.newPage()
  const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor()
  const google=()=>page.getByRole('button',{name:'Googleで続ける',exact:true})
  let response='access_denied'
  let authorized=0
  let exchanged=0
  const headers={'access-control-allow-origin':'*'}
  try {
    await page.goto(origin)
    await heading('ログイン')
    assert.ok(await page.getByRole('button',{name:'Googleで続ける（利用準備中）'}).isDisabled())
    await context.route(api+'/auth/v1/settings',route=>route.fulfill({
      json:{external:{google:true}},headers,
    }))
    await context.route(api+'/auth/v1/authorize?**',async route=>{
      const target=new URL(route.request().url())
      assert.equal(target.searchParams.get('provider'),'google')
      assert.equal(target.searchParams.get('prompt'),'select_account')
      assert.equal(target.searchParams.get('redirect_to'),origin+'/')
      assert.match(target.searchParams.get('code_challenge') ?? '',/^[\w-]{43}$/)
      assert.equal(target.searchParams.get('code_challenge_method')?.toLowerCase(),'s256')
      assert.ok(!target.searchParams.has('scopes'))
      authorized++
      const suffix=response==='access_denied'?'?error=access_denied&error_description=synthetic':
        '?code='+response
      await route.fulfill({status:302,headers:{location:origin+'/'+suffix}})
    })
    await context.route(api+'/auth/v1/token?grant_type=pkce',async route=>{
      exchanged++
      const {auth_code,code_verifier}=route.request().postDataJSON()
      assert.ok(code_verifier?.length>=43)
      if (auth_code==='synthetic-success') {
        await route.fulfill({headers,json:{...signed.session,
          provider_token:'synthetic-provider-secret',provider_refresh_token:'synthetic-provider-refresh',
        }})
      } else await route.continue()
    })
    await page.goto(origin+'/?code=unsolicited')
    await page.getByText('Googleログインを完了できませんでした。').waitFor()
    assert.equal(new URL(page.url()).search,'')
    assert.equal(exchanged,0)
    await page.goto(origin+'/?next=https://example.invalid/')
    await google().evaluate(button=>{button.click();button.click()})
    await page.getByText('Googleログインをキャンセルしました。').waitFor()
    assert.equal(authorized,1)
    assert.equal(exchanged,0)
    response='invalid-code'
    await google().click()
    await page.getByText('Googleログインを完了できませんでした。',{exact:false}).waitFor()
    assert.equal(exchanged,1)
    assert.equal(new URL(page.url()).search,'')
    response='synthetic-success'
    await google().click()
    await heading('初回プロフィール登録')
    assert.equal(await page.getByLabel('ニックネーム').inputValue(),'')
    await page.reload()
    await heading('初回プロフィール登録')
    assert.equal(await page.evaluate(()=>{
      const value=JSON.parse(localStorage.getItem('sereness-email-auth'))
      return Boolean(value.provider_token || value.provider_refresh_token)
    }),false)
    assert.deepEqual((await client.from('profiles').select('user_id,nickname').eq('user_id',created.user.id)).data,[])
    const profile={p_nickname:'Fixture',p_birth_date:'1995-07-01',p_gender:'female',p_preferred_gender:'any',
      p_prefecture:'Tokyo',p_purpose:'dating',p_marital_history:'never',p_not_high_school:true,
      p_terms_version:'local-v1',p_privacy_version:'local-v1'}
    const saves=await Promise.all([client.rpc('complete_onboarding',profile),client.rpc('complete_onboarding',profile)])
    assert.ok(saves.every(result=>!result.error && result.data==='home_unverified'))
    assert.deepEqual((await client.from('profiles').select('user_id,nickname').eq('user_id',created.user.id)).data,
      [{user_id:created.user.id,nickname:'Fixture'}])
    await page.reload()
    await heading('ホーム')
    const stopped=await admin.from('accounts').update({status:'suspended'}).eq('id',created.user.id)
    assert.ok(!stopped.error)
    await page.reload()
    await heading('利用停止中')
    await page.getByRole('button',{name:'ログアウト'}).click()
    await heading('ログイン')
    await page.reload()
    await heading('ログイン')
  } finally {
    await context.close()
  }
  console.log('Google-flow simulation with live local Supabase: PKCE, callbacks, URL cleanup, privacy, session and onboarding passed.')
}
