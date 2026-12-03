import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@supabase/supabase-js'

export async function exerciseEmailAuth(browser, origin) {
  const api = process.env.VITE_SUPABASE_URL
  const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY
  const db = process.env.LOCAL_DB_URL
  assert.equal(new URL(api).origin, 'http://127.0.0.1:54321')
  assert.equal(new URL(db).host, '127.0.0.1:54322')
  const mail = 'http://127.0.0.1:54324'
  const email = 'phase3-' + randomUUID() + '@example.com'
  const pw = randomUUID() + '!One'
  const updated = randomUUID() + '!Two'
  const fresh = await browser.newContext()
  const page = await fresh.newPage()
  const seen = new Set()
  async function link(kind) {
    const query = new URL('/api/v1/search',mail)
    query.searchParams.set('query','to:'+email)
    for (let i=0;i<40;i++) {
      const res = await fetch(query)
      if (res.ok) {
        const { messages = [] } = await res.json()
        for (const m of messages) {
          if (seen.has(m.ID)) continue
          const detail = await fetch(new URL('/api/v1/message/'+m.ID,mail))
          if (!detail.ok) continue
          const { HTML = '' } = await detail.json()
          const href = HTML.match(/href="([^"]+)"/)?.[1]?.replaceAll('&amp;','&')
          if (!href) continue
          const parsed = new URL(href)
          const fragment = new URLSearchParams(parsed.hash.slice(1))
          if (parsed.origin===origin && fragment.get('type')===kind && fragment.has('token_hash')) {
            seen.add(m.ID)
            return parsed.toString()
          }
        }
      }
      await delay(250)
    }
    assert.fail('Expected the scoped local verification email')
  }
  const fillLogin = async password => {
    await page.getByLabel('メールアドレス',{exact:true}).fill(email)
    await page.locator('input[name="password"]').fill(password)
    await page.getByRole('button',{name:'ログイン',exact:true}).click()
  }
  const heading = name => page.getByRole('heading',{name,exact:true}).waitFor()
  const publicClient = createClient(api,key,{auth:{persistSession:false,autoRefreshToken:false}})
  const sql = statement => execFileSync('psql',[db,'-v','ON_ERROR_STOP=1','-At','-c',statement],
    {encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim()
  assert.equal(sql("select has_function_privilege('anon','public.onboarding_status()','execute')::text"),'false')
  assert.equal(sql("select has_table_privilege('authenticated','public.accounts','UPDATE')::text"),'false')
  try {
    await page.goto(origin)
    await heading('ログイン')
    await page.getByRole('button',{name:'無料会員登録',exact:true}).click()
    await page.getByLabel('メールアドレス',{exact:true}).fill(email)
    await page.locator('input[name="password"]').fill(pw)
    await page.locator('input[name="confirm"]').fill(pw)
    await page.getByLabel('利用規約に同意する').check()
    await page.getByLabel('プライバシーポリシーに同意する').check()
    await page.getByRole('button',{name:'確認メールを送る'}).click()
    await heading('ログイン')
    await fillLogin(pw)
    await page.getByText('ログインできませんでした。').waitFor()
    const confirmation = await link('signup')
    // Age only this fictional fixture's link to exercise GoTrue's expiry check.
    assert.match(email,/^phase3-[a-f0-9-]{36}@example\.com$/)
    sql("update auth.users set confirmation_sent_at=now()-interval '2 days' where email='"+email+"'")
    await page.goto(confirmation)
    await page.getByText('リンクが無効か、期限切れです。',{exact:false}).waitFor()
    assert.equal(sql("select (email_confirmed_at is null)::text from auth.users where email='"+email+"'"),'true')
    await delay(1100)
    await page.getByRole('button',{name:'確認メールを再送',exact:true}).click()
    await page.getByLabel('メールアドレス',{exact:true}).fill(email)
    await page.getByRole('button',{name:'確認メールを再送する'}).click()
    await heading('ログイン')
    const replacement = await link('signup')
    assert.ok(replacement!==confirmation,'resend rotates link')
    await page.goto(replacement)
    await heading('初回プロフィール登録')
    assert.equal(new URL(page.url()).hash,'')
    await page.getByRole('button',{name:'ログアウト'}).click()
    await heading('ログイン')
    await page.goto(replacement)
    await page.getByText('リンクが無効か、期限切れです。',{exact:false}).waitFor()
    assert.equal(new URL(page.url()).hash,'')
    await fillLogin(pw)
    await heading('初回プロフィール登録')
    await page.reload()
    await heading('初回プロフィール登録')
    const backend = createClient(api,key,{auth:{persistSession:false,autoRefreshToken:false}})
    const login = await backend.auth.signInWithPassword({email,password:pw})
    assert.ok(login.data.user && !login.error)
    const actor = login.data.user.id
    assert.match(actor,/^[a-f0-9-]{36}$/)
    assert.equal(await backend.rpc('onboarding_status').then(r=>r.data),'onboarding')
    const valid = {p_nickname:'Fictional',p_birth_date:'1995-07-01',p_gender:'male',p_preferred_gender:'any',
      p_prefecture:'Tokyo',p_purpose:'dating',p_marital_history:'never',p_not_high_school:true,
      p_terms_version:'local-v1',p_privacy_version:'local-v1',p_single:true}
    assert.equal((await publicClient.rpc('complete_onboarding',valid)).error?.code,'42501')
    assert.equal((await backend.rpc('complete_onboarding',{...valid,p_birth_date:'2020-01-01'})).error?.code,'22023')
    assert.equal((await backend.rpc('complete_onboarding',{...valid,p_not_high_school:false})).error?.code,'22023')
    assert.equal((await backend.rpc('complete_onboarding',{...valid,p_single:false})).error?.code,'22023')
    await page.getByLabel('ニックネーム').fill('Fictional')
    await page.getByLabel('生年月日').fill(valid.p_birth_date)
    await page.getByLabel('性別',{exact:true}).selectOption('male')
    await page.getByLabel('希望するお相手の性別').selectOption('any')
    await page.getByLabel('居住地域（都道府県）').fill('Tokyo')
    await page.getByLabel('利用目的').selectOption('dating')
    await page.getByLabel('婚姻歴').selectOption('never')
    await page.getByLabel('18歳以上で、高校生ではありません').check()
    await page.getByLabel('現在独身です').check()
    await page.getByLabel('利用規約に同意する').check()
    await page.getByLabel('プライバシーポリシーに同意する').check()
    await page.getByRole('button',{name:'プロフィールを登録する'}).click()
    await heading('ホーム')
    await page.getByText('年齢確認が完了するまで', {exact:false}).waitFor()
    await page.setViewportSize({width:390,height:844})
    const mainTabs=page.getByRole('navigation',{name:'メインメニュー'})
    assert.equal(await mainTabs.getByRole('button').count(),6)
    await mainTabs.getByRole('button',{name:'いいね',exact:true}).click()
    await heading('いいね')
    await page.getByText('このオンライン機能は利用準備中です。').waitFor()
    await mainTabs.getByRole('button',{name:'さがす',exact:true}).click()
    await heading('さがす')
    await page.getByLabel('年齢の下限').fill('130')
    await page.getByRole('button',{name:'検索する'}).click()
    await page.getByText('条件に合う会員が見つかりません。').waitFor()
    await page.getByRole('button',{name:'条件をリセット'}).click()
    assert.equal(await page.getByLabel('年齢の下限').inputValue(),'')
    await page.getByRole('button',{name:/Alice/}).first().waitFor()
    await page.getByLabel('年齢の下限').fill('25')
    await page.getByRole('button',{name:'検索する'}).click()
    await page.getByText(/適用中.*25/).waitFor()
    await page.getByRole('button',{name:/Alice/}).first().click()
    await heading('プロフィール詳細')
    await page.goBack()
    await heading('さがす')
    assert.equal(await page.getByLabel('年齢の下限').inputValue(),'25')
    await page.setViewportSize({width:1280,height:720})
    await page.getByRole('button',{name:'マイページ',exact:true}).click()
    await page.getByRole('button',{name:'プロフィール編集',exact:true}).click()
    await heading('プロフィール編集')
    await page.getByLabel('ニックネーム').fill('Fictional updated')
    await page.getByRole('button',{name:'プロフィールを保存'}).click()
    await page.getByText('プロフィールを保存しました。',{exact:true}).waitFor()
    await page.getByRole('button',{name:'相手からの見え方'}).click()
    await heading('相手からの見え方')
    await page.getByText('非公開のため現在は他の会員に表示されません。').waitFor()
    await page.getByRole('button',{name:'マイページ',exact:true}).click()
    await page.getByRole('button',{name:'ホーム',exact:true}).click()
    await heading('ホーム')
    const retry = await Promise.all([backend.rpc('complete_onboarding',valid),backend.rpc('complete_onboarding',valid)])
    assert.ok(retry.every(result=>!result.error&&result.data==='home_unverified'))
    assert.equal((await backend.from('accounts').update({age_verified_at:new Date().toISOString()}).eq('id',actor)).error?.code,'42501')
    assert.equal((await backend.from('admins').insert({auth_user_id:actor})).error?.code,'42501')
    assert.equal((await backend.from('account_private').select('birth_date').eq('user_id',actor).single()).data?.birth_date,valid.p_birth_date)
    assert.ok((await backend.rpc('get_my_signup_age')).data>=18)
    const stranger = createClient(api,key,{auth:{persistSession:false,autoRefreshToken:false}})
    const provisioner = createClient(api,process.env.LOCAL_SERVICE_KEY,{auth:{persistSession:false,autoRefreshToken:false}})
    const strangerEmail = 'other-'+randomUUID()+'@example.com'
    const provisioned = await provisioner.auth.admin.createUser({email:strangerEmail,password:pw,email_confirm:true})
    assert.ok(!provisioned.error)
    assert.ok(!(await stranger.auth.signInWithPassword({email:strangerEmail,password:pw})).error)
    assert.deepEqual((await stranger.from('account_private').select('birth_date').eq('user_id',actor)).data,[])
    sql("update public.accounts set status='suspended' where id='"+actor+"'")
    await page.reload()
    await heading('利用停止中')
    assert.equal((await backend.rpc('complete_onboarding',valid)).error?.code,'42501')
    assert.equal((await backend.rpc('onboarding_status')).data,'suspended')
    sql("update public.accounts set status='active' where id='"+actor+"'")
    await page.getByRole('button',{name:'ログアウト'}).click()
    await heading('ログイン')
    await page.getByRole('button',{name:'パスワードを忘れた方'}).click()
    await page.getByLabel('メールアドレス',{exact:true}).fill(email)
    await page.getByRole('button',{name:'再設定メールを送る'}).click()
    await heading('ログイン')
    const recovery = await link('recovery')
    await page.goto(recovery)
    await heading('パスワード再設定')
    await page.reload()
    await heading('パスワード再設定')
    await page.locator('input[name="password"]').fill(updated)
    await page.locator('input[name="confirm"]').fill(updated)
    await page.getByRole('button',{name:'パスワードを更新する'}).click()
    await page.getByText('パスワードを更新しました。', {exact:false}).waitFor()
    assert.ok((await backend.auth.refreshSession()).error,'old refresh session invalidated')
    await fillLogin(pw)
    await page.getByText('ログインできませんでした。').waitFor()
    await fillLogin(updated)
    await heading('ホーム')
    await page.getByRole('button',{name:'ログアウト'}).click()
    await heading('ログイン')
    await page.goto(recovery)
    await page.getByText('リンクが無効か、期限切れです。',{exact:false}).waitFor()

    assert.equal((await publicClient.rpc('account_security_summary')).error?.code,'42501')
    assert.equal((await stranger.rpc('account_security_summary')).error?.code,'42501')
    const freshDevice=async () => {
      const device=createClient(api,key,{auth:{persistSession:false,autoRefreshToken:false}})
      assert.ok(!(await device.auth.signInWithPassword({email,password:updated})).error)
      return device
    }
    const peer=await freshDevice()
    assert.deepEqual((await peer.rpc('account_security_summary')).data,
      {has_password:true,email_change_pending:false})
    const identities=await peer.auth.getUserIdentities()
    assert.ok(!identities.error && identities.data.identities.length===1)
    assert.equal((await peer.auth.linkIdentity({provider:'google',options:{skipBrowserRedirect:true}})).error?.code,'manual_linking_disabled')
    const blockedUnlinks=await Promise.all([(await freshDevice()).auth.unlinkIdentity(identities.data.identities[0]),
      peer.auth.unlinkIdentity(identities.data.identities[0])])
    assert.ok(blockedUnlinks.every(result=>result.error?.code==='manual_linking_disabled'))
    assert.equal((await peer.auth.getUser()).data.user?.id,actor)
    const duplicate = await publicClient.auth.signUp({email,password:updated})
    assert.ok(!duplicate.data.session,'duplicate signup never starts a session')
    assert.equal(sql("select count(*) from auth.users where email='"+email+"'"),'1')
    assert.equal(sql("select count(*) from public.accounts where id='"+actor+"'"),'1')
    const failedLogins=await Promise.all([
      publicClient.auth.signInWithPassword({email,password:pw}),
      publicClient.auth.signInWithPassword({email:'unknown-'+randomUUID()+'@example.com',password:pw}),
    ])
    assert.ok(failedLogins.every(({data,error})=>!data.session && error?.code==='invalid_credentials'))
    assert.equal(failedLogins[0].error?.message,failedLogins[1].error?.message)
    await fillLogin(updated)
    await heading('ホーム')
    const securityButton=page.getByRole('button',{name:'アカウント・セキュリティ'})
    const openSecurity=async()=>{
      await page.getByRole('button',{name:'マイページ',exact:true}).click()
      await securityButton.click()
    }
    await openSecurity()
    await heading('アカウント・セキュリティ')
    assert.equal(await page.getByText(email,{exact:false}).count(),0)
    await page.getByRole('button',{name:'現在の端末からログアウト'}).click()
    await heading('ログイン')
    assert.ok(!(await peer.auth.refreshSession()).error,'local logout preserves another session')
    await fillLogin(updated)
    await heading('ホーム')
    await openSecurity()
    await heading('アカウント・セキュリティ')
    const previousAccess=(await peer.auth.getSession()).data.session.access_token
    await page.getByRole('button',{name:'すべての端末からログアウト'}).click()
    await heading('ログイン')
    assert.ok((await peer.auth.refreshSession()).error,'global logout revokes other refresh tokens')
    const previous=await fetch(api+'/rest/v1/rpc/account_security_summary',{
      method:'POST',headers:{apikey:key,Authorization:'Bearer '+previousAccess,'Content-Type':'application/json'},body:'{}',
    })
    assert.equal(previous.status,200,'an already-issued JWT can still reach RLS-protected Data API until expiry')
    await page.reload()
    await heading('ログイン')

    await fillLogin(updated)
    await heading('ホーム')
    const passwordPeer=await freshDevice()
    const nextPassword=randomUUID()+'!Three'
    assert.equal((await passwordPeer.auth.updateUser({password:nextPassword})).error?.code,'current_password_required')
    assert.equal((await passwordPeer.auth.updateUser({password:nextPassword,current_password:pw})).error?.code,'current_password_invalid')
    const noticeIds=async()=>{
      const url=new URL('/api/v1/search',mail)
      url.searchParams.set('query','to:'+email)
      const reply=await fetch(url)
      assert.ok(reply.ok)
      return (await reply.json()).messages.filter(item=>item.Subject?.includes('パスワード変更のお知らせ')).map(item=>item.ID)
    }
    const noticesBefore=new Set(await noticeIds())
    await openSecurity()
    await page.getByRole('button',{name:'パスワード変更',exact:true}).click()
    await page.getByLabel('現在のパスワード').fill(updated)
    await page.locator('input[name="password"]').fill(nextPassword)
    await page.locator('input[name="confirm"]').fill(nextPassword)
    await page.getByRole('button',{name:'パスワードを変更する'}).click()
    await page.getByText('パスワードを変更しました。',{exact:false}).waitFor()
    assert.ok((await passwordPeer.auth.refreshSession()).error,'password change revokes old refresh sessions')
    let newNotices=[]
    for (let attempt=0;attempt<20 && newNotices.length===0;attempt++) {
      newNotices=(await noticeIds()).filter(id=>!noticesBefore.has(id))
      if (newNotices.length===0) await delay(250)
    }
    assert.equal(newNotices.length,1,'one notice for the successful change')
    const content=await fetch(new URL('/api/v1/message/'+newNotices[0],mail)).then(r=>r.json())
    assert.ok(JSON.stringify(content).includes('心当たりがない場合'))
    assert.ok(!JSON.stringify(content).includes(nextPassword),'the notification contains no password')
    await fillLogin(nextPassword)
    await heading('ホーム')
  } finally {
    await fresh.close()
  }
  console.log('Phase 3-A browser, Mailpit, Auth, account RLS, reset and logout passed.')
}
