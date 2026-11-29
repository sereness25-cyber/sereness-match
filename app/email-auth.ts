import { createClient } from '@supabase/supabase-js'
import './auth.css'
import { maskPhone, normalizeJapaneseMobile, smsError } from './sms-auth'
import googleLogo from './google-g.png'
import appleButton from './apple-signin.png'
import { clearOAuthAttempt, enabledOAuthProviders, startOAuth, type OAuthCallback, type OAuthProvider } from './oauth-auth'

const termsVersion = 'local-v1'
const recoveryKey = 'sereness-auth-recovery'
const storeKey = 'sereness-email-auth'
type Screen = 'login' | 'register' | 'forgot' | 'resend' | 'recover' | 'onboarding' | 'home' | 'suspended' | 'withdrawn' |
  'sms' | 'otp' | 'phonePending'
const labels: Record<Screen,string> = {
  login:'ログイン', register:'無料会員登録', forgot:'パスワードを忘れた方', resend:'確認メールを再送',
  recover:'パスワード再設定', onboarding:'初回プロフィール登録', home:'ホーム',
  suspended:'利用停止中', withdrawn:'退会済みのアカウント',
  sms:'電話番号で続ける', otp:'SMS認証コード', phonePending:'電話番号を確認しました',
}
const password = (label: string, name = 'password', fresh = false) =>
  '<label>'+label+'<input required type="password" name="'+name+'" autocomplete="'+
  (fresh ? 'new-password' : 'current-password')+'" maxlength="72" '+(fresh ? 'minlength="12"' : '')+'></label>'
const email = '<label>メールアドレス<input required type="email" name="email" autocomplete="email" maxlength="254"></label>'
const consents = '<label class="auth-check"><input required type="checkbox" name="terms">利用規約に同意する</label>'+
  '<label class="auth-check"><input required type="checkbox" name="privacy">プライバシーポリシーに同意する</label>'
const nav = (screen: Screen) => '<button type="button" class="auth-secondary" data-screen="'+screen+'">'+labels[screen]+'</button>'
const select = (title: string, name: string, choices: Record<string,string>) =>
  '<div class="auth-field"><label for="auth-'+name+'">'+title+'</label><select required id="auth-'+name+'" name="'+name+'"><option value="">選択してください</option>'+
  Object.entries(choices).map(([value,label])=>'<option value="'+value+'">'+label+'</option>').join('')+'</select></div>'
const forms: Partial<Record<Screen,string>> = {
  login:email+password('パスワード')+'<button type="button" data-action="show">パスワードを表示</button>',
  register:email+password('パスワード','password',true)+password('パスワード確認','confirm',true)+consents,
  forgot:email, resend:email,
  recover:password('新しいパスワード','password',true)+password('パスワード確認','confirm',true),
  onboarding:'<label>ニックネーム<input name="nickname" required maxlength="30"></label>'+
    '<label>生年月日<input name="birthday" type="date" autocomplete="bday" required></label>'+
    select('性別','gender',{male:'男性',female:'女性',other:'その他',undisclosed:'回答しない'})+
    select('希望するお相手の性別','preferred',{male:'男性',female:'女性',any:'指定しない'})+
    '<label>居住地域（都道府県）<input name="prefecture" required maxlength="30" autocomplete="address-level1"></label>'+
    select('利用目的','purpose',{dating:'恋活',marriage:'婚活',remarriage:'再婚活'})+
    select('婚姻歴','history',{never:'なし',divorced:'離婚',widowed:'死別',undisclosed:'回答しない'})+
    '<label class="auth-check"><input required type="checkbox" name="eligible">18歳以上で、高校生ではありません</label>'+consents,
}
const submit: Partial<Record<Screen,string>> = {register:'確認メールを送る',forgot:'再設定メールを送る',
  resend:'確認メールを再送する',recover:'パスワードを更新する',onboarding:'プロフィールを登録する'}
const providers = ['LINEで続ける']
const providerName = {google:'Google',apple:'Apple'}
const notices = '<footer><details><summary>利用規約</summary>開発環境では架空の情報のみ使用してください。</details>'+
  '<details><summary>プライバシーポリシー</summary>生年月日は非公開です。開発設定のため実在する方の情報は入力しないでください。</details>'+
  '<details><summary>お問い合わせ</summary>正式受付は公開時に案内します。</details></footer>'

export async function mountEmailAuth(
  endpoint: URL, publishableKey: string, main: HTMLElement,
  optIn: Record<OAuthProvider,boolean>, oauth?: OAuthCallback, smsTestEnabled = false,
) {
  const callback = new URL(location.pathname,location.origin).toString()
  const client = createClient(endpoint.origin,publishableKey,{
    auth:{flowType:'pkce',detectSessionInUrl:false,storageKey:storeKey,storage:{
      getItem:key=>localStorage.getItem(key),
      removeItem:key=>localStorage.removeItem(key),
      setItem(key,value) {
        if (key!==storeKey) { localStorage.setItem(key,value); return }
        // Sign-in only needs the Supabase session. Provider tokens stay out of browser storage.
        const session = JSON.parse(value)
        delete session.provider_token
        delete session.provider_refresh_token
        if (session.user) {
          delete session.user.phone
          delete session.user.identities
          if (session.user.user_metadata) delete session.user.user_metadata.phone
        }
        localStorage.setItem(key,JSON.stringify(session))
      },
    }},
  })
  const enabled = optIn.google || optIn.apple ? await enabledOAuthProviders(endpoint,publishableKey) : new Set()
  const available = (provider: OAuthProvider) => optIn[provider] && enabled.has(provider)
  const section = document.createElement('section')
  section.className = 'auth-card'
  main.append(section)
  let screen: Screen = 'login'
  let pending = false
  let signingOut = false
  let smsPhone: string | undefined
  let smsSignup = false
  let nextSmsAt = 0
  let countdown: ReturnType<typeof setInterval> | undefined
  function updateCountdown() {
    const button = section.querySelector<HTMLButtonElement>('[data-action="sms-resend"]')
    if (!button) return
    const left = Math.max(0,Math.ceil((nextSmsAt-Date.now())/1000))
    button.disabled = left>0 || pending
    button.textContent = left ? '再送まで '+left+' 秒' : '認証コードを再送'
  }
  function render(next: Screen, message = '', unverified = false) {
    clearInterval(countdown)
    screen = next
    const form = next==='sms'
      ? '<label>電話番号（日本 +81）<input required type="tel" inputmode="tel" name="phone" autocomplete="tel" maxlength="32"></label>'+
        '<label class="auth-check"><input type="checkbox" name="smsSignup">SMSで新規登録する</label>'
      : next==='otp'
        ? '<p>送信先 '+maskPhone(smsPhone ?? '')+'</p><label>6桁の認証コード<input required type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" name="otp"></label>'
        : forms[next]
    const routes = next==='login'
      ? '<nav>'+nav('forgot')+nav('resend')+nav('register')+'</nav><div class="auth-providers">'+
        (available('google')
          ? '<button type="button" class="google-signin" data-provider="google"><img alt="" src="'+googleLogo+'">Googleで続ける</button>'
          : '<button type="button" disabled>Googleで続ける（利用準備中）</button>')+
        (available('apple')
          ? '<button type="button" class="apple-signin" data-provider="apple" aria-label="Appleで続ける"><img alt="" src="'+appleButton+'"></button>'
          : '<button type="button" disabled>Appleで続ける（利用準備中）</button>')+
        (smsTestEnabled ? nav('sms') : '<button type="button" disabled>電話番号で続ける（利用準備中）</button>')+
        providers.map(name=>'<button type="button" disabled>'+name+'（利用準備中）</button>').join('')+'</div>'
      : next==='otp' ? '<nav><button type="button" class="auth-secondary" data-action="sms-resend">認証コードを再送</button>'+
        '<button type="button" class="auth-secondary" data-screen="sms">電話番号を変更</button>'+nav('login')+'</nav>'
      : ['register','forgot','resend','sms'].includes(next) ? '<nav>'+nav('login')+'</nav>' : ''
    section.innerHTML = '<img src="./icon.svg" alt="" width="52" height="52"><h2>'+labels[next]+'</h2>'+
      '<p class="auth-feedback" aria-live="polite"></p>'+
      (form ? '<form>'+form+'<button type="submit">'+(next==='sms'?'認証コードを送信':next==='otp'?'認証する':submit[next] ?? labels[next])+'</button></form>' : '')+
      (next==='home' ? '<p>'+(unverified ? '年齢確認が完了するまで、交流機能は利用できません。' : 'ログイン済みです。')+'</p>' : '')+
      (next==='phonePending' ? '<p>電話番号の所有確認が完了しました。電話番号のみでの会員登録は承認待ちです。</p>' : '')+
      (['home','onboarding','recover','suspended','withdrawn','phonePending'].includes(next)
        ? '<button type="button" class="auth-secondary" data-action="logout">ログアウト</button>' : '')+routes+notices
    feedback(message)
    if (next==='otp') {
      updateCountdown()
      countdown = setInterval(updateCountdown,1000)
    }
  }
  function feedback(text: string) {
    const el = section.querySelector('.auth-feedback')
    if (el) el.textContent = text
  }
  async function route(message = '') {
    const {data:{session}} = await client.auth.getSession()
    if (!session) { render('login',message); return }
    const {data,error} = await client.rpc('onboarding_status')
    if (error) { render('login','アカウント状態を確認できませんでした。'); return }
    if (data==='home' || data==='home_unverified') render('home',message,data==='home_unverified')
    else if (data==='onboarding' || data==='suspended' || data==='withdrawn') render(data,message)
    else if (data==='unconfirmed' && session.user.phone_confirmed_at && !session.user.email) render('phonePending')
    else render('login','メールアドレスの確認を完了してください。')
  }
  async function logout(global = false) {
    if (signingOut) return false
    signingOut = true
    try {
      const {error} = await client.auth.signOut({scope:global?'global':'local'})
      if (error) { feedback('ログアウトできませんでした。もう一度お試しください。'); return false }
      sessionStorage.removeItem(recoveryKey)
      smsPhone = undefined
      clearOAuthAttempt()
      return true
    } finally {
      signingOut = false
    }
  }
  section.addEventListener('click',event=>{
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button')
    if (!button || pending) return
    const next = button.dataset.screen as Screen|undefined
    if (next) {
      if (screen==='otp') smsPhone=undefined
      render(next)
    }
    if (button.dataset.action==='sms-resend' && smsPhone && Date.now()>=nextSmsAt) {
      pending=true
      updateCountdown()
      void sendSms(smsPhone,smsSignup).catch(()=>feedback(smsError())).finally(()=>{
        pending=false
        updateCountdown()
      })
    }
    if (button.dataset.action==='show') {
      const input = section.querySelector<HTMLInputElement>('input[name="password"]')
      if (input) {
        input.type=input.type==='password'?'text':'password'
        button.textContent=input.type==='text'?'パスワードを隠す':'パスワードを表示'
      }
    }
    if (button.dataset.action==='logout') void logout().then(done=>{if(done) render('login','ログアウトしました。')})
    const provider = button.dataset.provider
    if ((provider==='google' || provider==='apple') && available(provider)) {
      const name = providerName[provider]
      pending = true
      button.disabled = true
      feedback(name+'の認証画面へ移動しています。')
      void startOAuth(client,provider,endpoint,callback).catch(()=>{
        clearOAuthAttempt()
        pending = false
        button.disabled = false
        feedback(name+'ログインを開始できませんでした。')
      })
    }
  })
  section.addEventListener('submit',event=>{
    event.preventDefault()
    if (pending || !(event.target instanceof HTMLFormElement)) return
    const form = event.target
    pending = true
    form.querySelector('button[type="submit"]')?.setAttribute('disabled','')
    void perform(new FormData(form)).catch(()=>feedback('通信できませんでした。もう一度お試しください。')).finally(()=>{
      pending=false
      form.querySelector('button[type="submit"]')?.removeAttribute('disabled')
      updateCountdown()
    })
  })
  async function sendSms(phone: string, signup: boolean) {
    if (!smsTestEnabled) return
    const {error}=await client.auth.signInWithOtp({phone,options:{shouldCreateUser:signup,channel:'sms'}})
    if (error && !['user_not_found','signup_disabled','otp_disabled'].includes(error.code ?? '')) {
      if (error.code==='over_sms_send_rate_limit') nextSmsAt=Date.now()+60_000
      feedback(smsError(error.code))
      return
    }
    smsPhone=phone
    smsSignup=signup
    nextSmsAt=Date.now()+60_000
    render('otp','送信可能な場合は認証コードが届きます。')
  }
  async function perform(form: FormData) {
    const value = (name: string) => String(form.get(name) ?? '')
    const address=value('email').trim()
    const pw=value('password')
    if ((screen==='register'||screen==='recover') && pw!==value('confirm')) {
      feedback('パスワードが一致しません。'); return
    }
    if (screen==='sms') {
      const phone=normalizeJapaneseMobile(value('phone'))
      if (!phone) feedback('日本の携帯電話番号を入力してください。固定電話・国外の番号は対象外です。')
      else await sendSms(phone,form.has('smsSignup'))
    } else if (screen==='otp' && smsPhone) {
      const token=value('otp')
      if (!/^[0-9]{6}$/.test(token)) {feedback('6桁の認証コードを入力してください。');return}
      const {error}=await client.auth.verifyOtp({phone:smsPhone,token,type:'sms'})
      if (error) feedback(smsError(error.code))
      else {smsPhone=undefined;await route()}
    } else if (screen==='login') {
      const {error}=await client.auth.signInWithPassword({email:address,password:pw})
      if (error) feedback('ログインできませんでした。入力内容とメール確認状況をご確認ください。')
      else await route()
    } else if (screen==='register' || screen==='forgot' || screen==='resend') {
      if (screen==='register') {
        if (!form.has('terms') || !form.has('privacy')) return
        await client.auth.signUp({email:address,password:pw,options:{emailRedirectTo:callback}})
      } else if (screen==='forgot') await client.auth.resetPasswordForEmail(address,{redirectTo:callback})
      else await client.auth.resend({type:'signup',email:address,options:{emailRedirectTo:callback}})
      form.delete('password')
      render('login','対象の場合はメールが届きます。受信トレイをご確認ください。')
    } else if (screen==='recover') {
      const recoveryUser = (await client.auth.getSession()).data.session?.user.id
      if (!recoveryUser || sessionStorage.getItem(recoveryKey)!==recoveryUser) return
      const {error}=await client.auth.updateUser({password:pw})
      if (error) {feedback('パスワードを更新できませんでした。');return}
      if (await logout(true)) render('login','パスワードを更新しました。もう一度ログインしてください。')
    } else if (screen==='onboarding') {
      const {error}=await client.rpc('complete_onboarding',{
        p_nickname:value('nickname'),p_birth_date:value('birthday'),p_gender:value('gender'),
        p_preferred_gender:value('preferred'),p_prefecture:value('prefecture'),p_purpose:value('purpose'),
        p_marital_history:value('history'),p_not_high_school:form.has('eligible'),
        p_terms_version:form.has('terms')?termsVersion:null,p_privacy_version:form.has('privacy')?termsVersion:null,
      })
      if (error) {
        if (error.code==='42501') await route()
        else feedback('登録できませんでした。年齢と入力内容をご確認ください。')
      } else await route('プロフィールを登録しました。')
    }
  }

  async function consumeLink() {
    const fragment = new URLSearchParams(location.hash.slice(1))
    if (!fragment.has('token_hash') && !fragment.has('error')) return false
    history.replaceState(null,'',location.pathname)
    const type = fragment.get('type')
    const hash = fragment.get('token_hash')
    if (hash && (type==='signup'||type==='recovery')) {
      const {data,error}=await client.auth.verifyOtp({token_hash:hash,type})
      if (error) render('login','リンクが無効か、期限切れです。新しいメールをお取り寄せください。')
      else if (type==='recovery' && data.user) {
        sessionStorage.setItem(recoveryKey,data.user.id)
        render('recover')
      } else {
        sessionStorage.removeItem(recoveryKey)
        await route('メールアドレスを確認しました。')
      }
    } else {
      render('login','リンクが無効か、期限切れです。')
    }
    return true
  }
  window.addEventListener('hashchange',()=>{
    void consumeLink().catch(()=>render('login','リンクの確認に失敗しました。'))
  })
  window.addEventListener('pageshow', event=>{
    if (!event.persisted) return
    const provider = clearOAuthAttempt()
    if (!provider) return
    pending = false
    void route(providerName[provider]+'ログインをキャンセルしました。')
  })
  client.auth.onAuthStateChange(event=>{
    if (event==='SIGNED_OUT' && !signingOut && ['onboarding','home','recover','suspended','withdrawn','phonePending'].includes(screen)) {
      sessionStorage.removeItem(recoveryKey)
      render('login')
    }
  })
  if (await consumeLink()) return
  const returning = clearOAuthAttempt()
  const name = returning ? providerName[returning]+'ログイン' : 'ログイン'
  if (oauth) {
    if (!returning || !available(returning) || !oauth.code) {
      await route(returning && oauth.cancelled ? name+'をキャンセルしました。' : name+'を完了できませんでした。')
      return
    }
    const {error}=await client.auth.exchangeCodeForSession(oauth.code)
    if (error) await route(name+'を完了できませんでした。もう一度お試しください。')
    else {
      sessionStorage.removeItem(recoveryKey)
      await route()
    }
    return
  }
  const recoveryUser = sessionStorage.getItem(recoveryKey)
  if (recoveryUser && (await client.auth.getSession()).data.session?.user.id===recoveryUser) render('recover')
  else await route(returning ? name+'をキャンセルしました。' : '')
}
