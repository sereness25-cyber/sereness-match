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
      p_terms_version:'local-v1',p_privacy_version:'local-v1'}
    assert.equal((await publicClient.rpc('complete_onboarding',valid)).error?.code,'42501')
    assert.equal((await backend.rpc('complete_onboarding',{...valid,p_birth_date:'2020-01-01'})).error?.code,'22023')
    assert.equal((await backend.rpc('complete_onboarding',{...valid,p_not_high_school:false})).error?.code,'22023')
    await page.getByLabel('ニックネーム').fill('Fictional')
    await page.getByLabel('生年月日').fill(valid.p_birth_date)
    await page.getByLabel('性別',{exact:true}).selectOption('male')
    await page.getByLabel('希望するお相手の性別').selectOption('any')
    await page.getByLabel('居住地域（都道府県）').fill('Tokyo')
    await page.getByLabel('利用目的').selectOption('dating')
    await page.getByLabel('婚姻歴').selectOption('never')
    await page.getByLabel('18歳以上で、高校生ではありません').check()
    await page.getByLabel('利用規約に同意する').check()
    await page.getByLabel('プライバシーポリシーに同意する').check()
    await page.getByRole('button',{name:'プロフィールを登録する'}).click()
    await heading('ホーム')
    await page.getByText('年齢確認が完了するまで', {exact:false}).waitFor()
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
  } finally {
    await fresh.close()
  }
  console.log('Phase 3-A browser, Mailpit, Auth, account RLS, reset and logout passed.')
}
