import type { SupabaseClient } from '@supabase/supabase-js'
import { escapeProfile as esc, signupChoices } from './member-profile'

type Balance={remaining_count:number;target_date:string}
type Overview={balance:Balance;unread:number;age_verified:boolean;relationship:string;inbound:string|null;
  match_id?:string;conversation_id?:string}
type Party={user_id:string;nickname:string;prefecture:string|null;age:number|null;identity_verified:boolean;
  purpose:string|null;photo_id:string|null}
type Entry={ id:string;at:string;peer:Party;type:string|null;message:string|null;state:string;conversation_id:string|null }
type Tab='received'|'sent'|'matched'
export type Formation={peer:string;nickname:string;match_id:string;conversation_id:string}
const labels:Record<Tab,string>={received:'受け取ったいいね',sent:'送ったいいね',matched:'マッチング済み'}
const stamp=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'medium',timeStyle:'short'})
const ageLink='<button type="button" class="auth-secondary" data-screen="ageVerification">年齢確認へ進む</button>'
const nextDay='日次いいねは日本時間の午前0時に回復します。プレミアム会員には利用枠があります。追加いいねは準備中です。'
const likeLimit=100
const errorText=(code?:string)=>code==='P0001'?'いいねの残数が不足しています。'+nextDay:
  code==='23505'?'この会員にはすでにいいねを送信しています。':
  code==='42501'?'現在この操作は利用できません。年齢確認や会員状態をご確認ください。':
  code==='22023'?'入力を確認してください。':
  '処理結果を確認できませんでした。状態を更新し、必要な場合に再試行してください。'
const counter=(balance:Balance)=>'日次いいね残数 '+balance.remaining_count+'回'

export async function readLikeOverview(client:SupabaseClient,peer?:string,signal?:AbortSignal) {
  const call=client.rpc('like_overview',peer?{peer}:{})
  if(signal)call.abortSignal(signal)
  const reply=await call
  if(reply.error) throw reply.error
  return reply.data as Overview
}

export function mountMatching(container:HTMLElement,client:SupabaseClient,initialTab:Tab,saveTab:(tab:Tab)=>void,
  formed:(match:Formation)=>void,unread:(count:number)=>void) {
  const controller=new AbortController()
  const imageUrls=new Set<string>()
  let tab=initialTab
  let cursor:string|null=null
  let pending=false
  let overview:Overview|undefined
  const seen=new Set<string>()
  const release=()=>{for(const url of imageUrls)URL.revokeObjectURL(url);imageUrls.clear()}
  container.innerHTML='<p data-like-balance aria-live="polite"></p><div class="like-tabs">'+
    Object.entries(labels).map(([key,title])=>'<button type="button" data-like-tab="'+key+'">'+title+'</button>').join('')+
    '</div><p data-like-status aria-live="polite"></p><div class="like-list"></div><button type="button" data-like-more hidden>さらに表示</button>'
  const status=container.querySelector('[data-like-status]')!
  const balance=container.querySelector('[data-like-balance]')!
  const list=container.querySelector('.like-list')!
  const more=container.querySelector<HTMLButtonElement>('[data-like-more]')!
  const refresh=async()=>{
    overview=await readLikeOverview(client,undefined,controller.signal)
    if(controller.signal.aborted)return
    balance.textContent=counter(overview.balance)
    unread(overview.unread)
  }
  function openPhoto(item:Entry,slot:HTMLElement) {
    if(!import.meta.env.DEV||!item.peer.photo_id)return
    void client.auth.getSession().then(async({data:{session}})=>{
      if(!session||controller.signal.aborted)return
      const image=await fetch('/api/profile-photos?'+new URLSearchParams({photo:item.peer.photo_id!}),{
        signal:controller.signal,cache:'no-store',headers:{Authorization:'Bearer '+session.access_token},
      })
      if(!image.ok)return
      const blob=await image.blob()
      if(controller.signal.aborted||!slot.isConnected)return
      const url=URL.createObjectURL(blob)
      imageUrls.add(url)
      const node=document.createElement('img')
      node.alt=''
      node.src=url
      slot.replaceChildren(node)
    }).catch(()=>{})
  }
  function add(item:Entry) {
    if(seen.has(item.id)||!item.peer)return
    seen.add(item.id)
    const row=document.createElement('article')
    row.className='like-row'
    const person=item.peer
    const year=person.age==null?'':person.age+'歳'
    row.innerHTML='<div class="like-photo">写真</div><div><button type="button" class="auth-secondary" data-profile-peer="'+esc(person.user_id)+'">'+
      esc(person.nickname)+'</button><p>'+[year,esc(person.prefecture),esc(person.purpose?signupChoices.purpose[person.purpose]:''),
        person.identity_verified?'本人確認済み':''].filter(Boolean).join(' · ')+'</p><p>'+esc(stamp.format(new Date(item.at)))+'</p>'+
      (item.type==='message'?'<p>メッセージ付きいいね</p><p class="profile-bio">'+esc(item.message)+'</p>':'')+
      (tab==='sent'&&item.state==='matched'?'<p>マッチング済み</p>':'')+
      (tab==='received'?'<div class="like-actions"><button type="button" data-like-action="thank">ありがとう</button>'+
        '<button type="button" class="auth-secondary" data-like-action="skip">スキップ</button></div>':'')+
      (tab==='matched'&&item.conversation_id?'<div class="like-actions"><button type="button" data-room="'+esc(item.conversation_id)+'">メッセージを送る</button>'+
        '<button type="button" class="auth-secondary" data-like-action="end">マッチング解除</button></div>':'')+'</div>'
    list.append(row)
    for(const button of row.querySelectorAll<HTMLButtonElement>('[data-like-action]'))button.disabled=pending
    openPhoto(item,row.querySelector('.like-photo')!)
    row.addEventListener('click',event=>{
      const button=(event.target as HTMLElement).closest<HTMLButtonElement>('[data-like-action]')
      const action=button?.dataset.likeAction
      if(!button||pending||!action)return
      if(action==='end'&&!window.confirm('この会員とのマッチングを解除しますか？'))return
      pending=true
      button.disabled=true
      status.textContent='処理中です。'
      const task=async()=>{
        if(action==='thank'){
          const {data,error}=await client.rpc('thank_like',{p_like:item.id})
          if(error)throw error
          if(!controller.signal.aborted && data?.[0])formed({peer:person.user_id,nickname:person.nickname,...data[0]})
        } else {
          const {error}=await client.rpc(action==='end'?'end_match':'skip_member',
            action==='end'?{p_match:item.id}:{p_target:person.user_id})
          if(error)throw error
          if(!controller.signal.aborted) {pending=false;await load()}
        }
      }
      void task().catch(async error=>{
        if(controller.signal.aborted)return
        await refresh().catch(()=>{})
        status.textContent=errorText(error?.code)
      }).finally(()=>{pending=false;button.disabled=false})
    })
  }
  async function load(append=false) {
    if(pending)return
    pending=true
    more.disabled=true
    if(!append){release();seen.clear();list.replaceChildren();cursor=null;more.hidden=true}
    for(const button of container.querySelectorAll<HTMLButtonElement>('[data-like-tab]')) {
      button.setAttribute('aria-pressed',String(button.dataset.likeTab===tab))
      button.disabled=true
    }
    status.textContent='読み込み中…'
    try {
      const reply=await client.rpc('list_member_likes',{tab,after_item:cursor}).abortSignal(controller.signal)
      if(reply.error)throw reply.error
      if(controller.signal.aborted)return
      const {items,next_cursor}=reply.data as {items:Entry[];next_cursor:string|null}
      cursor=next_cursor
      for(const item of items)add(item)
      more.hidden=!cursor
      status.textContent=list.children.length?'':'該当する会員はいません。'
      if(tab==='received'&&items.length)await client.rpc('mark_received_likes_seen',{like_ids:items.map(item=>item.id)}).abortSignal(controller.signal)
      await refresh()
      if(overview&&!overview.age_verified&&!container.querySelector('[data-screen="ageVerification"]'))
        balance.insertAdjacentHTML('afterend',ageLink)
    } catch(error) {
      if(!controller.signal.aborted)status.textContent=errorText((error as {code?:string}).code)
    } finally {
      pending=false
      more.disabled=false
      for(const button of container.querySelectorAll<HTMLButtonElement>('[data-like-tab]'))button.disabled=false
      for(const button of list.querySelectorAll<HTMLButtonElement>('[data-like-action]'))button.disabled=false
    }
  }
  more.addEventListener('click',()=>void load(true))
  for(const button of container.querySelectorAll<HTMLButtonElement>('[data-like-tab]')){
    button.addEventListener('click',()=>{if(!pending){tab=button.dataset.likeTab as Tab;saveTab(tab);void load()}})
  }
  void load()
  return ()=>{controller.abort();release()}
}

export function mountProfileExchange(container:HTMLElement,client:SupabaseClient,peer:Party,formed:(match:Formation)=>void,
  unread:(count:number)=>void,skipped:()=>void) {
  const controller=new AbortController()
  let pending=false
  let retry:{id:string;kind:string;body:string|null}|undefined
  let model:Overview|undefined
  let skippedHere=false
  function render(message=''){
    if(controller.signal.aborted)return
    const can=model?.relationship==='available'
    const received=model?.relationship==='received'
    const matched=model?.relationship==='matched'
    const remaining=model?.balance.remaining_count??0
    container.innerHTML='<p data-exchange-feedback aria-live="polite"></p>'+
      (model?'<p>'+counter(model.balance)+'</p>':'')+
      (model&&!model.age_verified?'<p>交流機能を使うには年齢確認が必要です。</p>'+ageLink:'')+
      (matched?'<p>マッチング済み</p><button type="button" data-room="'+esc(model?.conversation_id)+'">メッセージを送る</button>':'')+
      (model?.relationship==='sent'?'<p>いいね済み</p>':'')+
      (model?.relationship==='unavailable'&&model.age_verified?'<p>現在この会員との交流は利用できません。</p>':'')+
      (!skippedHere&&(can||received)?'<div class="like-actions">'+
        (can?'<button type="button" data-exchange="normal"'+(remaining<1?' disabled':'')+'>いいね（1回）</button>'+
          '<button type="button" data-exchange="compose"'+(remaining<3?' disabled':'')+'>メッセージ付きいいね（3回）</button>':'')+
        (received?'<button type="button" data-exchange="thank">ありがとう</button>':'')+
        '<button type="button" class="auth-secondary" data-exchange="skip">スキップ</button></div>':'')+
      (can&&remaining<3?'<p>利用可能ないいね残数をご確認ください。'+nextDay+'</p>':'')+
      '<button type="button" class="auth-secondary" data-exchange="refresh">交流状態を更新</button>'
    container.querySelector('[data-exchange-feedback]')!.textContent=message
  }
  const refresh=async(message='')=>{
    model=await readLikeOverview(client,peer.user_id,controller.signal)
    if(controller.signal.aborted)return
    unread(model.unread)
    render(message)
  }
  const speak=(message:string)=>{const node=container.querySelector('[data-exchange-feedback]');if(node)node.textContent=message}
  const mutation=async(action:string,body:string|null=null)=>{
    if(action==='thank'){
      const {data,error}=await client.rpc('thank_like',{p_like:model?.inbound})
      if(error)throw error
      if(!controller.signal.aborted&&data?.[0])formed({peer:peer.user_id,nickname:peer.nickname,...data[0]})
      return
    }
    if(action==='skip'){
      const {error}=await client.rpc('skip_member',{p_target:peer.user_id})
      if(error)throw error
      skippedHere=true
      if(!controller.signal.aborted)skipped()
      return
    }
    if(!retry||retry.kind!==action||retry.body!==body)retry={id:crypto.randomUUID(),kind:action,body}
    const {error}=await client.rpc('send_like',{p_target:peer.user_id,p_kind:action,p_body:body,p_request:retry.id})
    if(error)throw error
    retry=undefined
    await refresh('いいねを送りました。')
  }
  const run=(action:string,button:HTMLButtonElement,body:string|null=null)=>{
    if(pending)return
    pending=true
    button.disabled=true
    speak('処理中です。')
    void (action==='refresh'?refresh():mutation(action,body)).catch(async error=>{
      if(controller.signal.aborted)return
      const message=errorText(error?.code)
      // Keep the form and its input intact. Reconcile the state explicitly when the server may have committed.
      if(action==='message')speak(message)
      else await refresh(message).catch(()=>speak(message))
    }).finally(()=>{pending=false;button.disabled=false})
  }
  container.addEventListener('click',event=>{
    const button=(event.target as HTMLElement).closest<HTMLButtonElement>('[data-exchange]')
    const action=button?.dataset.exchange
    if(!button||!action||pending)return
    if(action!=='compose'){run(action,button);return}
    if(container.querySelector('form'))return
    const form=document.createElement('form')
    form.dataset.exchangeForm=''
    form.innerHTML='<p>'+esc(peer.nickname)+'さんへのメッセージ。3回分を消費し、送信後は残り'+
      Math.max(0,(model?.balance.remaining_count??0)-3)+'回の見込みです。</p>'+
      '<label>いいねに添えるメッセージ<textarea required name="like-message"></textarea></label>'+
      '<p data-like-length aria-live="polite">0 / '+likeLimit+'</p>'+
      '<button type="submit">メッセージ付きいいねを送る</button><button type="button" data-cancel>キャンセル</button>'
    container.append(form)
    const input=form.querySelector('textarea')!
    const submit=form.querySelector('button')!
    const length=form.querySelector('[data-like-length]')!
    input.addEventListener('input',()=>{length.textContent=Array.from(input.value).length+' / '+likeLimit})
    form.querySelector('[data-cancel]')?.addEventListener('click',()=>{if(!pending)form.remove()})
    form.addEventListener('submit',event=>{
      event.preventDefault()
      const value=input.value.trim()
      if(!value||Array.from(value).length>likeLimit){speak('メッセージは1〜100文字で入力してください。');return}
      if(window.confirm('いいねを3回分使って送信しますか？'))run('message',submit,value)
    })
    input.focus()
  })
  render('交流状態を読み込んでいます…')
  void refresh().catch(()=>speak('交流状態を取得できませんでした。'))
  return ()=>controller.abort()
}
