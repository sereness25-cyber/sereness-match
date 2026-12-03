import type { SupabaseClient } from '@supabase/supabase-js'
import { escapeProfile as esc } from './member-profile'
import { mountDateInvitations } from './date-invitations'

type Thread={id:string;at:string;peer:{nickname:string}|null;unread:number;preview:string|null}
type Message={id:string;mine:boolean;at:string;body:string}
type History={items:Message[];next_cursor:string|null;peer_id:string;match_id:string;peer:{nickname:string}|null}
const stamp=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'medium',timeStyle:'short'})
const messageLimit=1000
const refreshMs=5000
type Pending={id:string;body:string}
const messageError=(code?:string)=>code==='42501'?'この会話は利用できません。':
  code==='P0001'?'送信回数の上限に達しました。少し待ってから再試行してください。':
  code==='22023'?'メッセージの内容をご確認ください。':'通信に失敗しました。接続を確認して再試行してください。'

export function mountChat(container:HTMLElement,client:SupabaseClient,initialRoom:string|undefined,
  selected:(id:string|undefined)=>void,onUnread:(count:number)=>void) {
  let room=initialRoom
  let datesOnly=false
  let stopDates:(()=>void)|undefined
  let view=new AbortController()
  let epoch=0
  let focused=true
  let sending=false
  let loading=false
  let failing=false
  let pending:Pending|undefined
  let next:string|null=null
  let threadCursor:string|null=null
  let historyData:History|undefined
  const messages=new Map<string,Message>()
  const threads=new Map<string,Thread>()
  const confirmed=new Set<string>()
  let receiptBusy=false
  const root=container.closest('.member-scroll')
  const visible=()=>document.visibilityState==='visible'&&focused&&container.isConnected
  const setStatus=(message:string)=>{
    const status=container.querySelector('[data-chat-status]')
    if(status)status.textContent=message
  }
  const invoke=async<T>(fn:string,args:Record<string,unknown>={},signal=view.signal):Promise<T>=>{
    const r=await client.rpc(fn,args).abortSignal(signal)
    if(r.error)throw r.error
    return r.data as T
  }
  const updateUnread=async()=>{
    const current=epoch
    const count=await invoke<number>('chat_unread_total')
    if(epoch===current){
      onUnread(count)
      const total=container.querySelector('[data-chat-total]')
      if(total)total.textContent='未読 '+count+'件'
    }
  }
  function buttons() {
    const submit=container.querySelector<HTMLButtonElement>('[data-chat-send]')
    const retry=container.querySelector<HTMLButtonElement>('[data-chat-retry]')
    if(submit)submit.disabled=sending||failing
    if(retry){retry.hidden=!pending;retry.disabled=sending||failing}
  }
  function reset(id?:string,showDates=false) {
    stopDates?.()
    stopDates=undefined
    view.abort();view=new AbortController();epoch++;room=id;selected(id)
    datesOnly=showDates
    messages.clear();threads.clear();confirmed.clear()
    next=null;threadCursor=null;historyData=undefined;pending=undefined
    loading=false;sending=false;failing=false;receiptBusy=false
    const base='<p data-chat-status role="status" aria-live="polite">読み込み中…</p>'
    if(id){
      container.innerHTML=base+'<button type="button" class="auth-secondary" data-chat-back>会話一覧へ</button>'+
        '<h3 data-chat-name>会話</h3><button type="button" data-chat-older hidden>過去のメッセージを表示</button>'+
        '<button type="button" class="auth-secondary" data-chat-peer hidden>相手のプロフィール</button>'+
        '<ol class="chat-log" aria-label="メッセージ履歴"></ol><form data-chat-form>'+
        '<label>メッセージ<textarea required name="message"></textarea></label><p data-chat-length>0 / 1000</p>'+
        '<div class="chat-actions"><button type="submit" data-chat-send disabled>送信</button>'+
        '<button type="button" data-chat-retry hidden>再送する</button></div></form>'+
        '<div data-chat-dates></div><div class="chat-actions"><button type="button" data-chat-block>ブロック</button>'+
        '<button type="button" data-chat-end>マッチング解除</button></div>'+
        '<p>写真・スタンプ・リアクション・送信取り消し・相手の既読確認は利用準備中です。</p>'
      container.querySelector('textarea')?.addEventListener('input',event=>{
        const node=event.target as HTMLTextAreaElement
        const counter=container.querySelector('[data-chat-length]')
        if(counter)counter.textContent=Array.from(node.value).length+' / '+messageLimit
      })
    }else if(showDates){
      container.innerHTML=base+'<button type="button" class="auth-secondary" data-chat-back>会話一覧へ</button>'+
        '<p data-chat-total></p><div data-chat-dates></div>'
      setStatus('')
    }else{
      container.innerHTML=base+'<button type="button" data-chat-dates-list>デート予定を開く</button>'+
        '<p data-chat-total></p><div class="chat-threads"></div>'+
        '<button type="button" data-chat-more hidden>さらに表示</button>'+
        '<button type="button" data-chat-refresh>更新</button>'
    }
    const invitationPanel=container.querySelector<HTMLElement>('[data-chat-dates]')
    if(invitationPanel)stopDates=mountDateInvitations(invitationPanel,client,id,()=>void updateUnread().catch(()=>{}))
    root?.scrollTo(0,0)
    void refresh()
  }
  function privacyClear() {
    stopDates?.()
    stopDates=undefined
    failing=true
    pending=undefined
    historyData=undefined
    messages.clear();threads.clear();confirmed.clear()
    container.querySelector('.chat-log, .chat-threads')?.replaceChildren()
    container.querySelector('[data-chat-dates]')?.replaceChildren()
    const input=container.querySelector('textarea')
    if(input){input.value='';input.disabled=true}
    const name=container.querySelector('[data-chat-name]')
    if(name)name.textContent='会話'
    const profileButton=container.querySelector<HTMLButtonElement>('[data-chat-peer]')
    if(profileButton){profileButton.hidden=true;delete profileButton.dataset.profilePeer}
    buttons()
    onUnread(0)
    setStatus('この会話は利用できません。年齢確認や会話・ログイン状態をご確認ください。')
    if(!container.querySelector('[data-chat-age]'))
      container.insertAdjacentHTML('beforeend','<button type="button" data-chat-age data-screen="ageVerification">年齢確認へ進む</button>')
  }
  function paintList() {
    const target=container.querySelector('.chat-threads')!
    target.innerHTML=Array.from(threads.values()).sort((a,b)=>b.at.localeCompare(a.at)||b.id.localeCompare(a.id)).map(t=>
      '<article class="chat-thread"><button type="button" data-room="'+esc(t.id)+'"><strong>'+esc(t.peer?.nickname??'マッチング相手')+
      '</strong><span>'+esc(stamp.format(new Date(t.at)))+'</span><span>'+
      esc(t.preview??'まだメッセージはありません。')+'</span>'+ (t.unread?'<span>未読 '+(t.unread>99?'99+':t.unread)+'</span>':'')+
      '</button></article>').join('')
  }
  function paintHistory(older:boolean) {
    const log=container.querySelector<HTMLOListElement>('.chat-log')!
    const previous=log.scrollHeight
    const priorTop=log.scrollTop
    const nearEnd=previous-log.clientHeight-priorTop<64
    log.innerHTML=Array.from(messages.values()).sort((a,b)=>a.at.localeCompare(b.at)||a.id.localeCompare(b.id)).map(m=>
      '<li '+(m.mine?'class="mine"':'')+' data-chat-id="'+esc(m.id)+'"><p>'+esc(m.body)+'</p><small>'+
      esc(stamp.format(new Date(m.at)))+(m.mine?' · サーバーで受付済み':'')+'</small>'+
      (!m.mine?'<button type="button" data-chat-report="'+esc(m.id)+'">通報</button>':'')+'</li>').join('')
    if(older)log.scrollTop=priorTop+log.scrollHeight-previous
    else if(nearEnd)log.scrollTop=log.scrollHeight
    void confirmVisible()
  }
  async function confirmVisible() {
    if(!room||receiptBusy||failing||!visible())return
    const log=container.querySelector('.chat-log')
    if(!log)return
    const box=log.getBoundingClientRect()
    const frame=root?.getBoundingClientRect()
    const low=Math.max(box.top,frame?.top??0,0)
    const high=Math.min(box.bottom,frame?.bottom??window.innerHeight,window.innerHeight)
    const ids=Array.from(log.querySelectorAll<HTMLElement>('[data-chat-id]:not(.mine)')).filter(el=>{
      const r=el.getBoundingClientRect()
      return r.bottom>low && r.top<high && !confirmed.has(el.dataset.chatId!)
    }).slice(0,50).map(el=>el.dataset.chatId!)
    if(!ids.length)return
    const current=epoch
    receiptBusy=true
    try{
      await invoke('mark_chat_seen',{thread:room,message_ids:ids})
      if(epoch===current){for(const id of ids)confirmed.add(id);await updateUnread()}
    }catch(error){
      if(epoch===current&&(error as {code?:string}).code==='42501')privacyClear()
    }finally{if(epoch===current)receiptBusy=false}
  }
  async function refresh(older=false) {
    if(!visible()||loading||failing)return
    if(datesOnly){await updateUnread().catch(()=>{});return}
    const current=epoch
    loading=true
    try {
      if(room){
        const previousSize=messages.size
        const result=await invoke<History>('chat_history',{thread:room,before_message:older?next:null})
        if(epoch!==current)return
        historyData=result
        if(older||previousSize===0)next=result.next_cursor
        for(const item of result.items)messages.set(item.id,item)
        container.querySelector('[data-chat-name]')!.textContent=result.peer?.nickname??'マッチング相手'
        const peer=container.querySelector<HTMLButtonElement>('[data-chat-peer]')!
        peer.hidden=!result.peer
        if(result.peer)peer.dataset.profilePeer=result.peer_id
        else delete peer.dataset.profilePeer
        container.querySelector<HTMLButtonElement>('[data-chat-older]')!.hidden=!next
        if(older||previousSize!==messages.size)paintHistory(older)
        else void confirmVisible()
        buttons()
        setStatus(messages.size?'':'まだメッセージはありません。')
      } else {
        const result=await invoke<{items:Thread[];next_cursor:string|null}>('chat_threads',{after_thread:older?threadCursor:null})
        if(epoch!==current)return
        if(!older){
          // Revalidate previously displayed pages when activity changes the ordering.
          const known=threads.size
          if(known>result.items.length){
            let cursor=result.next_cursor
            while(cursor && result.items.length<known){
              const extra=await invoke<typeof result>('chat_threads',{after_thread:cursor})
              result.items.push(...extra.items)
              cursor=extra.next_cursor
            }
            result.next_cursor=cursor
          }
          if(epoch!==current)return
          threads.clear()
        }
        threadCursor=result.next_cursor
        for(const item of result.items)threads.set(item.id,item)
        paintList()
        container.querySelector<HTMLButtonElement>('[data-chat-more]')!.hidden=!threadCursor
        setStatus(threads.size?'':'会話はまだありません。')
      }
      await updateUnread()
    } catch(error) {
      if(epoch!==current)return
      const code=(error as {code?:string}).code
      if(code==='42501'||code==='PGRST301'||code==='PGRST303')privacyClear()
      else {
        messages.clear();threads.clear()
        container.querySelector('.chat-log, .chat-threads')?.replaceChildren()
        setStatus('最新情報を取得できませんでした。接続を確認しています。')
      }
    } finally{if(epoch===current)loading=false}
  }
  async function send(body?:string) {
    if(sending||failing||!room||!historyData)return
    if(body!==undefined&&(!body||Array.from(body).length>messageLimit)){
      setStatus('メッセージは1〜1000文字で入力してください。')
      return
    }
    if(body!==undefined&&pending?.body!==body)pending={id:crypto.randomUUID(),body}
    if(!pending)return
    const current=epoch
    sending=true;buttons();setStatus('送信中です…')
    try{
      await invoke('send_text_message',{p_thread:room,p_body:pending.body,p_request:pending.id})
      if(epoch!==current)return
      pending=undefined
      const input=container.querySelector<HTMLTextAreaElement>('textarea')
      if(input)input.value=''
      const length=container.querySelector('[data-chat-length]')
      if(length)length.textContent='0 / 1000'
      setStatus('送信を受け付けました。')
      await refresh()
    }catch(error) {
      if(epoch!==current)return
      const code=(error as {code?:string}).code
      if(code==='42501')privacyClear()
      else setStatus(messageError(code))
    }finally{if(epoch===current){sending=false;buttons()}}
  }
  const submit=(event:Event)=>{
    const form=event.target
    if(!(form instanceof HTMLFormElement)||!form.hasAttribute('data-chat-form'))return
    event.preventDefault()
    void send(String(new FormData(form).get('message')??'').trim())
  }
  const click=(event:Event)=>{
    const button=(event.target as HTMLElement).closest<HTMLButtonElement>('button')
    if(!button)return
    if(button.hasAttribute('data-chat-back'))reset()
    if(button.hasAttribute('data-chat-dates-list'))reset(undefined,true)
    if(button.hasAttribute('data-chat-refresh'))void refresh()
    if(button.hasAttribute('data-chat-more')||button.hasAttribute('data-chat-older'))void refresh(true)
    if(button.hasAttribute('data-chat-retry'))void send()
    const current=epoch
    if(!historyData||!room||failing)return
    const detail=historyData
    if(button.dataset.chatReport){
      const reason=window.prompt('通報理由を入力してください。')?.trim()
      if(reason)void invoke('submit_report',{p_target:detail.peer_id,p_message:button.dataset.chatReport,p_reason:reason})
        .then(()=>{if(epoch===current)setStatus('通報を受け付けました。')})
        .catch(()=>{if(epoch===current)setStatus('通報を受け付けられませんでした。')})
    }
    const block=button.hasAttribute('data-chat-block')
    if((block||button.hasAttribute('data-chat-end'))&&window.confirm(block?'この会員をブロックしますか？':'マッチングを解除しますか？')){
      button.disabled=true
      void invoke(block?'block_member':'end_match',block?{p_target:detail.peer_id}:{p_match:detail.match_id})
        .then(()=>{if(epoch===current)reset()})
        .catch(()=>{if(epoch===current){button.disabled=false;setStatus('操作を完了できませんでした。')}})
    }
  }
  const focus=()=>{focused=true;void refresh();void confirmVisible()}
  const scroll=()=>void confirmVisible()
  const blur=()=>{focused=false}
  const visibility=()=>{if(document.visibilityState==='visible')focus()}
  container.addEventListener('submit',submit)
  container.addEventListener('click',click)
  container.addEventListener('scroll',()=>void confirmVisible(),{capture:true})
  root?.addEventListener('scroll',scroll,{passive:true})
  window.addEventListener('focus',focus)
  window.addEventListener('blur',blur)
  window.addEventListener('online',focus)
  document.addEventListener('visibilitychange',visibility)
  const timer=window.setInterval(()=>void refresh(),refreshMs)
  reset(initialRoom)
  return ()=>{
    stopDates?.()
    window.clearInterval(timer);epoch++;view.abort()
    window.removeEventListener('focus',focus);window.removeEventListener('blur',blur)
    window.removeEventListener('online',focus)
    document.removeEventListener('visibilitychange',visibility)
    root?.removeEventListener('scroll',scroll)
    messages.clear();threads.clear();confirmed.clear();pending=undefined
  }
}
