import { mountAccountSafety } from './account-safety'
import { openProfileReport } from './safety-report'
import { createClient } from '@supabase/supabase-js'
import './auth.css'
import googleLogo from './google-g.png'
import appleButton from './apple-signin.png'
import { clearOAuthAttempt, enabledOAuthProviders, startOAuth, type OAuthCallback, type OAuthProvider } from './oauth-auth'
import { completionPanel, memberProfile, prefectureField, profileDetail, profileDraft, profileEditor, signupChoices, type MemberProfile } from './member-profile'
import { emptyQuery, mountDiscovery } from './discovery'
import { mountMatching,mountProfileExchange,readLikeOverview,type Formation } from './matching'
import { mountChat } from './chat'
import { mountActivity,mountFavorite,type ActivityMode } from './member-activity'
import { escapeProfile } from './member-profile'
import { mountProfilePhotos } from './profile-photos'
import { mountVerification } from './verification'

const termsVersion = 'local-v1'
const recoveryKey = 'sereness-auth-recovery'
const storeKey = 'sereness-email-auth'
type Screen = 'login' | 'register' | 'forgot' | 'resend' | 'recover' | 'onboarding' | 'home' | 'suspended' | 'withdrawn' |
  'mypage' | 'security' | 'changePassword' | 'profileEdit' | 'profileOwn' | 'profilePreview' | 'profilePeer' | 'profileBrowse' |
  'ageVerification' | 'identityVerification' | 'likes' | 'messages' | 'sereness' | 'matchFormation' | ActivityMode
const labels: Record<Screen,string> = {
  login:'ログイン', register:'無料会員登録', forgot:'パスワードを忘れた方', resend:'確認メールを再送',
  recover:'パスワード再設定', onboarding:'初回プロフィール登録', home:'ホーム',
  suspended:'利用停止中', withdrawn:'退会済みのアカウント',
  mypage:'マイページ', security:'アカウント・セキュリティ', changePassword:'パスワード変更',
  profileEdit:'プロフィール編集', profileOwn:'自分のプロフィール', profilePreview:'相手からの見え方',
  profilePeer:'プロフィール詳細', profileBrowse:'さがす',
  ageVerification:'年齢確認', identityVerification:'本人確認',
  likes:'いいね',messages:'メッセージ',sereness:'セレネス',
  matchFormation:'マッチング成立',
  footprints:'足あと',favorites:'お気に入り',memberSettings:'各種設定',blocks:'安全・安心設定（ブロック）',reportHistory:'通報履歴',inquiries:'お問い合わせ',safetyNotices:'注意・警告・利用制限',appeals:'異議申し立て',withdraw:'退会',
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
  changePassword:password('現在のパスワード','current')+password('新しいパスワード','password',true)+password('パスワード確認','confirm',true),
  onboarding:'<label>ニックネーム<input name="nickname" required maxlength="30"></label>'+
    '<label>生年月日<input name="birthday" type="date" autocomplete="bday" required></label>'+
    select('性別','gender',signupChoices.gender)+
    select('希望するお相手の性別','preferred',signupChoices.preferred_gender)+
    prefectureField()+
    select('利用目的','purpose',signupChoices.purpose)+
    select('婚姻歴','history',signupChoices.marital_history)+
    '<label class="auth-check"><input required type="checkbox" name="eligible">18歳以上で、高校生ではありません</label>'+
    '<label class="auth-check"><input required type="checkbox" name="single">現在独身です</label>'+consents,
}
const submit: Partial<Record<Screen,string>> = {register:'確認メールを送る',forgot:'再設定メールを送る',
  resend:'確認メールを再送する',recover:'パスワードを更新する',onboarding:'プロフィールを登録する',
  changePassword:'パスワードを変更する'}
const providerName = {google:'Google',apple:'Apple'}
const notices = '<footer><details><summary>利用規約</summary>開発環境では架空の情報のみ使用してください。</details>'+
  '<details><summary>プライバシーポリシー</summary>生年月日は非公開です。開発設定のため実在する方の情報は入力しないでください。</details>'+
  '<details><summary>お問い合わせ</summary>正式受付は公開時に案内します。</details></footer>'

export async function mountEmailAuth(
  endpoint: URL, publishableKey: string, main: HTMLElement,
  optIn: Record<OAuthProvider,boolean>, oauth?: OAuthCallback,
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
  let profile: MemberProfile|null = null
  let search=emptyQuery()
  let searchScroll=0
  let profileOrigin:'home'|'profileBrowse'|'likes'|'messages'|ActivityMode='profileBrowse'
  let unmountActivity:(()=>void)|undefined
  const activityMode=(value:Screen):value is ActivityMode=>value==='footprints'||value==='favorites'||value==='memberSettings'||value==='blocks'||value==='reportHistory'||value==='inquiries'||value==='safetyNotices'||value==='appeals'||value==='withdraw'
  let unmountDiscovery:(()=>void)|undefined
  const tabs=['home','profileBrowse','likes','messages','sereness','mypage'] as const
  type Tab=typeof tabs[number]
  const isTab=(value:Screen):value is Tab=>tabs.some(tab=>tab===value)
  let activeTab:Tab='home'
  let unmountMatching:(()=>void)|undefined
  let likeTab:'received'|'sent'|'matched'='received'
  let formation:Formation|undefined
  let room:string|undefined
  let unmountChat:(()=>void)|undefined
  let dirty = false
  let unmountPhotos: (()=>void)|undefined
  let unmountVerification: (()=>void)|undefined
  const photoPanel = '<div id="profile-photos" data-profile-photos>'+ (import.meta.env.DEV ? '' :
    '<p class="profile-placeholder">写真表示は開発環境で確認できます。</p>')+'</div>'
  const profileScreens = new Set<Screen>(['profileEdit','profileOwn','profilePreview','profilePeer'])
  const verificationScreens = new Set<Screen>(['ageVerification','identityVerification'])
  const confirmUnload = (event: BeforeUnloadEvent) => event.preventDefault()
  function markDirty(value:boolean) {
    dirty=value
    if(value) window.addEventListener('beforeunload',confirmUnload)
    else window.removeEventListener('beforeunload',confirmUnload)
  }
  section.addEventListener('input',()=>{if(screen==='profileEdit') markDirty(true)})
  let security: {hasPassword:boolean;emailPending:boolean;emailConfirmed:boolean;providers:Set<string>}|undefined
  const passwordReady = () => Boolean(security?.hasPassword && security.emailConfirmed)
  const exitButton = '<button type="button" class="auth-secondary" data-action="logout">ログアウト</button>'
  function securityPanel() {
    const providerStatus = (provider: OAuthProvider) => {
      const linked = security?.providers.has(provider)
      return !security ? '一時的に利用不可' : !available(provider)
        ? linked ? '連携済み・一時的に利用不可' : '利用準備中' : linked ? '連携済み' : '未連携'
    }
    const emailStatus = !security ? '一時的に利用不可' : security.emailPending ? '確認待ち'
      : passwordReady() ? '連携済み' : '未連携'
    return '<h3>ログイン方法の管理</h3><dl class="auth-methods">'+
      '<dt>メールアドレス・パスワード</dt><dd>'+emailStatus+'</dd>'+
      '<dt>Google</dt><dd>'+providerStatus('google')+'</dd>'+
      '<dt>Apple</dt><dd>'+providerStatus('apple')+'</dd>'+
      '<dt>LINE</dt><dd>利用準備中</dd></dl>'+
      '<p>認証方法の追加・解除は準備中です。最後の有効な方法は解除できません。</p>'+
      '<nav><button type="button" disabled>メールアドレス変更（準備中）</button>'+
      (passwordReady()?nav('changePassword'):'<button type="button" disabled>パスワード設定（準備中）</button>')+
      '<details><summary>アカウント復旧</summary><p>確認済みメールでパスワードを再設定できます。利用できない場合はお問い合わせをご利用ください。</p>'+nav('forgot')+'</details>'+
      '<button type="button" class="auth-secondary" data-action="logout">現在の端末からログアウト</button>'+
      '<button type="button" data-action="logout-all">すべての端末からログアウト</button></nav>'
  }
  function render(next: Screen, message = '', unverified = false) {
    unmountActivity?.()
    unmountActivity=undefined
    unmountChat?.()
    unmountChat=undefined
    unmountMatching?.()
    unmountMatching=undefined
    unmountDiscovery?.()
    unmountDiscovery=undefined
    if(isTab(next))activeTab=next
    unmountVerification?.()
    unmountVerification=undefined
    unmountPhotos?.()
    unmountPhotos=undefined
    screen = next
    const form = forms[next]
    const memberShell=isTab(next)||activityMode(next)||profileScreens.has(next)||verificationScreens.has(next)||next==='security'||next==='changePassword'||next==='matchFormation'
    const routes = next==='login'
      ? '<nav>'+nav('forgot')+nav('resend')+nav('register')+'</nav><div class="auth-providers">'+
        (available('google')
          ? '<button type="button" class="google-signin" data-provider="google"><img alt="" src="'+googleLogo+'">Googleで続ける</button>'
          : '<button type="button" disabled>Googleで続ける（利用準備中）</button>')+
        (available('apple')
          ? '<button type="button" class="apple-signin" data-provider="apple" aria-label="Appleで続ける"><img alt="" src="'+appleButton+'"></button>'
          : '<button type="button" disabled>Appleで続ける（利用準備中）</button>')+
        '<button type="button" disabled>LINEで続ける（利用準備中）</button></div>'
      : next==='changePassword' ? '<nav>'+nav('security')+'</nav>'
        : ['register','forgot','resend'].includes(next) ? '<nav>'+nav('login')+'</nav>' : ''
    section.innerHTML = (memberShell?'<div class="member-scroll">':'')+
      '<img src="./icon.svg" alt="" width="52" height="52"><h2>'+labels[next]+'</h2>'+
      '<p class="auth-feedback" aria-live="polite"></p>'+
      (form ? '<form>'+form+'<button type="submit">'+(submit[next] ?? labels[next])+'</button></form>' : '')+
      (next==='home' ? '<div class="discovery-heading"><strong>Sereness Match</strong><button type="button" disabled>通知（準備中）</button></div><p>'+
        (unverified ? '年齢確認が完了するまで、交流機能は利用できません。' : 'ログイン済みです。')+'</p>' : '')+
      (next==='home'||next==='profileBrowse'?'<div data-discovery></div>':'')+
      (next==='likes'?'<div data-like-workspace></div>':'')+
      (next==='messages'?'<div data-chat-workspace></div>':'')+
      (next==='sereness'?'<p>このオンライン機能は利用準備中です。</p>':'')+
      (next==='matchFormation' && formation?'<p>It’s a Match!</p><h3>'+escapeProfile(formation.nickname)+
        'さんとマッチングしました</h3><div class="like-formation" data-match-photos></div>'+
        '<nav><button type="button" data-room="'+escapeProfile(formation.conversation_id)+'">メッセージを送る</button>'+
        '<button type="button" data-screen="likes">マッチング一覧へ</button></nav>':'')+
      (next==='mypage' ? '<p data-member-badges></p><nav>'+nav('profileOwn')+nav('profileEdit')+nav('ageVerification')+
        nav('identityVerification')+nav('footprints')+nav('favorites')+nav('memberSettings')+nav('blocks')+nav('reportHistory')+nav('inquiries')+nav('safetyNotices')+nav('appeals')+nav('security')+nav('withdraw')+'</nav>' : '')+
      (activityMode(next)?'<div data-member-activity></div>':'')+
      (verificationScreens.has(next)?'<div data-verification></div>':'')+
      (next==='profileEdit' && profile ? profileEditor(profile,photoPanel)+
        '<nav>'+nav('profilePreview')+'</nav>' : '')+
      ((next==='profilePreview'||next==='profileOwn'||next==='profilePeer') ?
        (next==='profilePreview' && profile?.visibility==='private' ? '<p>非公開のため現在は他の会員に表示されません。</p>' : '')+
        (profile?photoPanel+profileDetail(profile):'<p>このプロフィールは閲覧できません。</p>')+'<nav>'+
        (next==='profilePeer'?'<button type="button" data-screen="'+profileOrigin+'">一覧へ戻る</button>':
          nav('profileEdit'))+'</nav>' : '')+
      (next==='profilePeer' && profile?'<div data-profile-favorite></div><div data-profile-exchange></div>':'')+
      (next==='profilePeer' && profile?'<nav><button type="button" data-action="block-peer">ブロック</button>'+
        '<button type="button" data-action="report-peer">通報</button></nav>':'')+
      (next==='suspended'?'<div data-limited-appeals></div>':'')+
      (next==='security' ? securityPanel() : '')+
      (['home','onboarding','recover','suspended','withdrawn'].includes(next)
        ? exitButton : '')+routes+notices+
      (memberShell
        ? '</div><nav class="member-tabs" aria-label="メインメニュー">'+tabs.map(item=>
          '<button type="button" data-screen="'+item+'"'+(item===activeTab?' aria-current="page"':'')+'>'+labels[item]+
          (item==='likes'?'<span class="like-unread" data-like-unread hidden></span>':'')+
          (item==='messages'?'<span class="like-unread" data-chat-unread hidden></span>':'')+'</button>').join('')+'</nav>':'')
    const unreadNode=section.querySelector<HTMLElement>('[data-like-unread]')
    const unread=(count:number)=>{
      if(!unreadNode?.isConnected)return
      unreadNode.hidden=count===0
      unreadNode.textContent=count>99?'99+':count?String(count):''
    }
    const formed=(result:Formation)=>{formation=result;likeTab='matched';render('matchFormation')}
    const likeWorkspace=section.querySelector<HTMLElement>('[data-like-workspace]')
    const exchange=section.querySelector<HTMLElement>('[data-profile-exchange]')
    const matchPhotos=section.querySelector<HTMLElement>('[data-match-photos]')
    const chat=section.querySelector<HTMLElement>('[data-chat-workspace]')
    const chatBadge=section.querySelector<HTMLElement>('[data-chat-unread]')
    const chatUnread=(count:number)=>{
      if(!chatBadge?.isConnected)return
      chatBadge.hidden=count===0
      chatBadge.textContent=count>99?'99+':count?String(count):''
    }
    if(chat)unmountChat=mountChat(chat,client,room,value=>{room=value},chatUnread)
    else if(chatBadge)void client.rpc('chat_unread_total').then(({data,error})=>{if(!error)chatUnread(Number(data))})
    if(likeWorkspace)unmountMatching=mountMatching(likeWorkspace,client,likeTab,nextTab=>{likeTab=nextTab},formed,unread)
    else if(exchange && profile)unmountMatching=mountProfileExchange(exchange,client,{...profile,purpose:profile.purpose??null,photo_id:null},
      formed,unread,()=>void route('スキップしました。',profileOrigin))
    else if(memberShell)void readLikeOverview(client).then(result=>unread(result.unread)).catch(()=>{})
    if(matchPhotos && formation) {
      const peer=formation.peer
      const photoAbort=new AbortController()
      const stops:(()=>void)[]=[]
      unmountMatching=()=>{photoAbort.abort();for(const stop of stops)stop()}
      if(import.meta.env.DEV) {
        void client.auth.getSession().then(({data:{session}})=>{
          if(!session||photoAbort.signal.aborted)return
          for(const id of [session.user.id,peer]){
            const slot=document.createElement('div')
            matchPhotos.append(slot)
            stops.push(mountProfilePhotos(slot,client,id,false,false,()=>{}))
          }
        }).catch(()=>{})
      } else matchPhotos.innerHTML='<div class="like-photo">写真</div><div class="like-photo">写真</div>'
    }
    const discovery=section.querySelector<HTMLElement>('[data-discovery]')
    const activity=section.querySelector<HTMLElement>('[data-member-activity]')
    const favorite=section.querySelector<HTMLElement>('[data-profile-favorite]')
    const limitedAppeals=section.querySelector<HTMLElement>('[data-limited-appeals]')
    if(limitedAppeals)unmountActivity=mountAccountSafety(limitedAppeals,client,'appeals',()=>{})
    if(activity && activityMode(next)){
      unmountActivity=next==='appeals'||next==='withdraw'
        ?mountAccountSafety(activity,client,next,()=>render('login','退会手続きが完了しました。'))
        :mountActivity(activity,client,next)
    }
    if(favorite && profile)unmountActivity=mountFavorite(favorite,client,profile.user_id)
    if(discovery) unmountDiscovery=mountDiscovery(discovery,client,next==='home',search,value=>{search=value},searchScroll)
    const photos=section.querySelector<HTMLElement>('[data-profile-photos]')
    const verification=section.querySelector<HTMLElement>('[data-verification]')
    if(verification) {
      if(import.meta.env.DEV) unmountVerification=mountVerification(verification,client,next==='ageVerification'?'age':'identity')
      else verification.textContent='確認書類の提出は開発環境で確認できます。'
    }
    if(import.meta.env.DEV && photos && profile) {
      const target=profile.user_id
      unmountPhotos=mountProfilePhotos(photos,client,target,next==='profileEdit',next==='profilePreview',()=>{
        void memberProfile(client,target).then(updated=>{
          const panel=section.querySelector('[data-profile-completion]')
          if (updated && panel && profile?.user_id===target) panel.innerHTML=completionPanel(updated)
        }).catch(()=>{})
      },next==='profilePeer')
    }
    feedback(message)
  }
  function feedback(text: string) {
    const el = section.querySelector('.auth-feedback')
    if (el) el.textContent = text
  }
  async function openProfile(next:Screen,target?:string) {
    pending=true
    try {
      const {data:{session}}=await client.auth.getSession()
      if (!session) { render('login'); return }
      profile=await memberProfile(client,target??session.user.id,next==='profilePreview')
      if ((await client.auth.getSession()).data.session?.access_token!==session.access_token) return
      if ((next==='profileEdit'||next==='profileOwn') && !profile) {
        await route('プロフィールを確認できませんでした。','mypage')
        return
      }
      render(next)
      if(next==='profilePeer' && target && profile && profile.user_id===target && target!==session.user.id)
        void client.rpc('record_footprint',{p_target:target}).then(()=>{})
    } catch { feedback('プロフィールを読み込めませんでした。') }
    finally { pending=false }
  }
  async function route(message = '', destination: Tab|'security'|ActivityMode = 'home') {
    const {data:{session}} = await client.auth.getSession()
    if (!session) { render('login',message); return }
    const {data,error} = await client.rpc('onboarding_status')
    if (error) { render('login','アカウント状態を確認できませんでした。'); return }
    if ((data==='home' || data==='home_unverified') && destination==='security') {
      const [{data: getUser,error: userError},{data: identity,error: identityError},{data: summary,error: summaryError}]=await Promise.all([
        client.auth.getUser(),client.auth.getUserIdentities(),client.rpc('account_security_summary'),
      ])
      security = !userError && !identityError && !summaryError && getUser.user?.id===session.user.id && summary
        ? {hasPassword:summary.has_password===true,emailPending:summary.email_change_pending===true,
          emailConfirmed:Boolean(getUser.user.email_confirmed_at),providers:new Set(identity.identities.map(item=>item.provider))}
        : undefined
      if ((await client.auth.getSession()).data.session?.user.id===session.user.id) render('security',message)
    }
    else if (data==='home' || data==='home_unverified') {
      render(destination,message,data==='home_unverified')
      const badges=section.querySelector('[data-member-badges]')
      if(badges) {
        const status=await client.from('accounts').select('age_verified_at,identity_verified_at').eq('id',session.user.id).maybeSingle()
        if(badges.isConnected && status.data) {
          badges.textContent=[status.data.age_verified_at?'年齢確認済み':'年齢未確認',
            status.data.identity_verified_at?'本人確認済み':'本人未確認'].join(' · ')
        }
      }
    }
    else if (data==='onboarding' || data==='suspended' || data==='withdrawn') render(data,message)
    else render('login','メールアドレスの確認を完了してください。')
  }
  async function logout(global = false) {
    if (signingOut) return false
    signingOut = true
    try {
      const {error} = await client.auth.signOut({scope:global?'global':'local'})
      if (error) { feedback('ログアウトできませんでした。もう一度お試しください。'); return false }
      sessionStorage.removeItem(recoveryKey)
      security = undefined
      profile = null
      search=emptyQuery()
      searchScroll=0
      formation=undefined
      room=undefined
      likeTab='received'
      markDirty(false)
      clearOAuthAttempt()
      void client.realtime.disconnect()
      return true
    } finally {
      signingOut = false
    }
  }
  section.addEventListener('click',event=>{
    const category=(event.target as HTMLElement).closest<HTMLAnchorElement>('[data-open-profile-category]')
    if(category) {
      event.preventDefault()
      const destination=section.querySelector<HTMLElement>(category.hash)
      if(destination instanceof HTMLDetailsElement) destination.open=true
      destination?.scrollIntoView()
      destination?.querySelector<HTMLElement>('summary,input,button')?.focus()
      return
    }
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button')
    if (!button || pending) return
    const next = button.dataset.screen as Screen|undefined
    if (dirty && next && !window.confirm('未保存の変更を破棄しますか？')) return
    if (next) markDirty(false)
    if(button.dataset.room) {
      const requested=button.dataset.room
      pending=true
      void client.from('conversations').select('id').eq('id',requested).maybeSingle().then(({data,error})=>{
        pending=false
        if(error||!data){feedback('この会話を利用できません。');return}
        room=data.id
        void route('','messages')
      },()=>{pending=false;feedback('会話に接続できませんでした。')})
    }
    else if (button.dataset.profilePeer) {
      profileOrigin=screen==='home'||screen==='likes'||screen==='messages'||activityMode(screen)?screen:'profileBrowse'
      if(profileOrigin==='profileBrowse')searchScroll=section.querySelector('.member-scroll')?.scrollTop??0
      history.pushState({serenessProfile:true},'',location.pathname)
      void openProfile('profilePeer',button.dataset.profilePeer)
    }
    else if (next && verificationScreens.has(next)) {
      if(screen==='mypage'||screen==='profilePeer'||screen==='likes'||screen==='messages') render(next)
    }
    else if (next && profileScreens.has(next)) void openProfile(next)
    else if (next && activityMode(next)) void route('',next)
    else if (next && (next==='security'||isTab(next))) {
      if(next==='messages')room=undefined
      void route('',next)
    }
    else if (next==='changePassword') { if (screen==='security' && passwordReady()) render(next) }
    else if (next) render(next)
    if (button.dataset.action==='show') {
      const input = section.querySelector<HTMLInputElement>('input[name="password"]')
      if (input) {
        input.type=input.type==='password'?'text':'password'
        button.textContent=input.type==='text'?'パスワードを隠す':'パスワードを表示'
      }
    }
    if (button.dataset.action==='logout') void logout().then(done=>{if(done) render('login','ログアウトしました。')})
    if (button.dataset.action==='logout-all') void logout(true).then(done=>{if(done) render('login','すべての端末からログアウトしました。')})
    if (screen==='profilePeer' && profile && (button.dataset.action==='block-peer'||button.dataset.action==='report-peer')) {
      const block=button.dataset.action==='block-peer'
      if(!block){openProfileReport(section,client,profile,()=>section.querySelector<HTMLButtonElement>('[data-action=block-peer]')?.click());return}
      if(!window.confirm('この会員をブロックすると、お互いのプロフィール閲覧や交流が制限されます。相手には通知されません。マイページから解除できます。続けますか？')) return
      pending=true
      const target=profile.user_id
      void client.rpc('block_member',{p_target:target}).then(({error})=>{
        if(error) feedback('操作できませんでした。')
        else void route('ブロックしました。',profileOrigin)
        pending=false
      },()=>{pending=false;feedback('通信できませんでした。')})
    }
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
    if(activityMode(screen)||screen==='profileBrowse'||screen==='messages'||(event.target instanceof HTMLFormElement&&event.target.hasAttribute('data-exchange-form'))) return
    if (verificationScreens.has(screen)) return
    if (pending || !(event.target instanceof HTMLFormElement)) return
    const form = event.target
    pending = true
    form.querySelector('button[type="submit"]')?.setAttribute('disabled','')
    void perform(new FormData(form)).catch(()=>feedback('通信できませんでした。もう一度お試しください。')).finally(()=>{
      pending=false
      form.querySelector('button[type="submit"]')?.removeAttribute('disabled')
    })
  })
  async function perform(form: FormData) {
    if(screen==='profileEdit' && profile?.revision!==undefined) {
      const {data,error}=await client.rpc('save_member_profile',{expected_revision:profile.revision,draft:profileDraft(form)})
      if(error) {
        feedback(error.code==='40001'?'別の操作で更新されています。入力を控え、再度編集画面を開いてください。':
          '保存できませんでした。入力内容と通信状態をご確認ください。')
        return
      }
      profile=data as MemberProfile
      markDirty(false)
      if(screen==='profileEdit') render('profileEdit','プロフィールを保存しました。')
      return
    }
    const value = (name: string) => String(form.get(name) ?? '')
    const address=value('email').trim()
    const pw=value('password')
    if ((screen==='register'||screen==='recover'||screen==='changePassword') && pw!==value('confirm')) {
      feedback('パスワードが一致しません。'); return
    }
    if (screen==='login') {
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
    } else if (screen==='changePassword' && passwordReady()) {
      const {error}=await client.auth.updateUser({password:pw,current_password:value('current')})
      if (error) { feedback('変更できませんでした。現在のパスワードと入力内容をご確認ください。'); return }
      if (await logout(true)) render('login','パスワードを変更しました。もう一度ログインしてください。')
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
        p_marital_history:value('history'),p_not_high_school:form.has('eligible'),p_single:form.has('single'),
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
  window.addEventListener('popstate',()=>{
    if(screen==='profilePeer')void route('',profileOrigin)
  })
  window.addEventListener('pageshow', event=>{
    if (!event.persisted) return
    if(activityMode(screen)) {unmountActivity?.();section.replaceChildren();void route('',screen);return}
    if(screen==='messages') {
      unmountChat?.()
      room=undefined
      section.replaceChildren()
      void route('','messages')
      return
    }
    if(screen==='matchFormation') {formation=undefined;room=undefined;void route('','likes');return}
    if (verificationScreens.has(screen)) {
      unmountVerification?.()
      section.replaceChildren()
      void route()
      return
    }
    if (profileScreens.has(screen)) {
      unmountPhotos?.()
      profile=null
      markDirty(false)
      section.replaceChildren()
      void route()
      return
    }
    const provider = clearOAuthAttempt()
    if (provider) {
      pending = false
      void route(providerName[provider]+'ログインをキャンセルしました。')
    } else if (isTab(screen)||['onboarding','security','changePassword','suspended','withdrawn'].includes(screen)) {
      unmountDiscovery?.()
      const destination=screen==='security' || screen==='changePassword' ? 'security' : isTab(screen)?screen:'home'
      security=undefined
      section.replaceChildren()
      void route('',destination)
    }
  })
  client.auth.onAuthStateChange(event=>{
    if (event==='SIGNED_OUT' && !signingOut && (screen==='matchFormation'||activityMode(screen)||isTab(screen)||profileScreens.has(screen) || verificationScreens.has(screen) ||
      ['onboarding','home','mypage','recover','suspended','withdrawn','security','changePassword'].includes(screen))) {
      sessionStorage.removeItem(recoveryKey)
      security = undefined
      profile = null
      search=emptyQuery()
      searchScroll=0
      formation=undefined
      room=undefined
      likeTab='received'
      markDirty(false)
      void client.realtime.disconnect()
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
