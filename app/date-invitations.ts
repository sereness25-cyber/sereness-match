import type { SupabaseClient } from '@supabase/supabase-js'
import { escapeProfile as esc } from './member-profile'

const activities:Record<string,string>={cafe:'カフェ',lunch:'ランチ',dinner:'ディナー',film:'映画',
  walk:'お散歩',shopping:'お買い物',drinks:'お酒',other:'その他'}
const places:Record<string,string>={sereness:'Café & Bar Sereness',cafe:'その他のカフェ',restaurant:'飲食店',
  cinema:'映画館',public:'公共の場所',other:'その他'}
const states:Record<string,string>={pending:'回答待ち',held:'保留',approved:'承認済み',declined:'辞退',
  changing:'変更申請中',cancelled:'キャンセル済み',completed:'完了'}
const scopes:Record<string,string>={all:'すべて',received:'受信',sent:'送信',open:'回答待ち・保留',
  approved:'承認済み',changing:'変更申請中',history:'過去のお誘い'}
const date=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'medium',timeStyle:'short'})
const opts=(values:Record<string,string>,current='')=>Object.entries(values).map(([key,label])=>
  '<option value="'+esc(key)+'"'+(key===current?' selected':'')+'>'+esc(label)+'</option>').join('')
type Offer={activity:string;activity_other:string;place_type:string;place:string;note:string;dates:string[];at?:string}
type Invitation={id:string;thread:string;mine:boolean;status:string;revision:number;offer:Offer;confirmed:Offer|null;
  change_offer:Offer|null;change_mine:boolean;peer:{nickname:string;user_id:string}|null;unread:number}
type List={items:Invitation[];next_cursor:string|null}
const present=(offer:Offer)=>'<p>'+esc(offer.activity==='other'?offer.activity_other:activities[offer.activity])+' · '+esc(offer.place)+'</p>'+
  '<p>'+(offer.at?[offer.at]:offer.dates).map(value=>esc(date.format(new Date(value)))).join(' ／ ')+'（日本時間）</p>'+
  (offer.note?'<p class="profile-bio">'+esc(offer.note)+'</p>':'')+
  (offer.place_type==='sereness'?'<p>店舗予約は準備中です。お誘いの承認で予約は確定しません。</p>'+
    '<button type="button" class="auth-secondary" data-screen="sereness">セレネスの店舗情報・予約へ</button>':'')
const safeNote='<p>初対面では公共の場所を選び、住所・電話番号・勤務先の共有は控えてください。</p>'
const button=(label:string,kind:string)=>'<button type="button" data-date-action="'+kind+'">'+label+'</button>'
const explain=(code:string|undefined)=>code==='42501'?'現在このお誘いは利用できません。':
  code==='40001'?'お誘いが更新されました。内容を確認してから操作してください。':
  code==='22023'?'入力日時・場所・メッセージをご確認ください。':
  code==='P0001'?'未回答のお誘いがあるか、操作の上限に達しました。':
  '結果を確認できませんでした。接続を確認して再試行してください。'

export function mountDateInvitations(container:HTMLElement,client:SupabaseClient,thread:string|undefined,
  unreadChanged:()=>void) {
  const stop=new AbortController()
  const model=new Map<string,Invitation>()
  let scope='all'
  let loading=false
  let busy=false
  let next:string|null=null
  let priorSnapshot=''
  let request:{signature:string;id:string}|undefined
  container.innerHTML='<h3>'+(thread?'デートのお誘い':'デート予定')+'</h3>'+
    (thread?button('デートのお誘いを作る','compose'):
      '<label>表示<select data-date-scope>'+opts(scopes,'all')+'</select></label>')+
    '<p data-date-status role="status" aria-live="polite">読み込み中…</p><div data-date-editor></div>'+
    '<div data-date-cards></div>'+button('さらに表示','more')
  const cards=container.querySelector<HTMLElement>('[data-date-cards]')!
  const editor=container.querySelector<HTMLElement>('[data-date-editor]')!
  const feedback=container.querySelector<HTMLElement>('[data-date-status]')!
  const more=container.querySelector<HTMLButtonElement>('[data-date-action="more"]')!
  more.hidden=true
  const composeButton=container.querySelector<HTMLButtonElement>('[data-date-action="compose"]')
  if(composeButton)composeButton.disabled=true
  const say=(value:string)=>{if(!stop.signal.aborted)feedback.textContent=value}
  function actions(d:Invitation) {
    let html=''
    if(!d.mine&&['pending','held'].includes(d.status)){
      html+='<label>確定する日時<select data-date-candidate>'+d.offer.dates.map(value=>
        '<option value="'+esc(value)+'">'+esc(date.format(new Date(value)))+'</option>').join('')+'</select></label>'+
        button('承認','approve')+(d.status==='pending'?button('保留','hold'):'')+button('お断り','decline')
    }
    if(d.status==='approved')html+=button('日程変更を申請','edit')
    if(d.status==='changing'&&!d.change_mine&&d.change_offer)html+=
      '<label>変更後の確定日時<select data-date-candidate>'+d.change_offer.dates.map(value=>
        '<option value="'+esc(value)+'">'+esc(date.format(new Date(value)))+'</option>').join('')+'</select></label>'+
      button('変更を承認','accept_change')+button('変更をお断り','reject_change')
    if((d.mine&&['pending','held'].includes(d.status))||['approved','changing'].includes(d.status))
      html+=button(d.confirmed?'キャンセル':'お誘いを取り下げる','cancel')
    if(d.unread)html+=button('確認済みにする','seen')
    return html+button('お誘いを通報','report')+(d.peer?button('相手をブロック','block'):'')
  }
  function paint() {
    const values=Array.from(model.values())
    const snapshot=JSON.stringify(values)
    if(priorSnapshot===snapshot)return
    priorSnapshot=snapshot
    const expanded=new Set(Array.from(cards.querySelectorAll<HTMLDetailsElement>('details[open]')).map(node=>node.dataset.dateId))
    cards.innerHTML=values.map(d=>'<details class="date-card" data-date-id="'+esc(d.id)+'"'+
      (thread||expanded.has(d.id)?' open':'')+'><summary>デートのお誘い · '+esc(states[d.status])+
      (d.unread?' · 新着 '+d.unread:'')+'</summary>'+
      '<p>'+esc(d.peer?.nickname??'マッチング相手')+' · '+(d.mine?'送信':'受信')+'</p>'+
      (d.peer?'<button type="button" class="auth-secondary" data-profile-peer="'+esc(d.peer.user_id)+'">相手のプロフィール</button>':'')+
      (d.confirmed?'<strong>確定内容</strong>'+present(d.confirmed):present(d.offer))+
      (d.change_offer?'<strong>変更申請</strong>'+present(d.change_offer):'')+
      safeNote+'<div class="chat-actions">'+actions(d)+
      (!thread?'<button type="button" data-room="'+esc(d.thread)+'">チャットへ</button>':'')+'</div></details>').join('')
    more.hidden=!next
  }
  async function refresh(append=false,manual=false) {
    if(stop.signal.aborted||loading||(!manual&&document.visibilityState!=='visible'))return
    loading=true
    more.disabled=true
    const requestedScope=scope
    try{
      const args={p_thread:thread??null,p_scope:requestedScope,p_after:append?next:null}
      const response=await client.rpc('date_invitation_list',args).abortSignal(stop.signal)
      if(response.error)throw response.error
      if(stop.signal.aborted||scope!==requestedScope)return
      const result=response.data as List
      if(!append){
        const known=model.size
        let cursor=result.next_cursor
        while(cursor && result.items.length<known){
          const extra=await client.rpc('date_invitation_list',{...args,p_after:cursor}).abortSignal(stop.signal)
          if(extra.error)throw extra.error
          const page=extra.data as List
          result.items.push(...page.items)
          cursor=page.next_cursor
        }
        if(stop.signal.aborted||scope!==requestedScope)return
        result.next_cursor=cursor
        model.clear()
      }
      next=result.next_cursor
      for(const d of result.items)model.set(d.id,d)
      paint()
      more.hidden=!next
      if(composeButton)composeButton.disabled=false
      if(!feedback.textContent||feedback.textContent==='読み込み中…'||feedback.textContent.startsWith('表示できる')||
        feedback.textContent==='取得できませんでした。')say(model.size?'':'表示できるお誘いはありません。')
    }catch(error){
      if(stop.signal.aborted)return
      const code=(error as {code?:string}).code
      model.clear();paint();more.hidden=true
      if(code==='42501'||code==='PGRST301'){editor.replaceChildren();if(composeButton)composeButton.disabled=true}
      say('取得できませんでした。')
    }finally{loading=false;more.disabled=false}
  }
  async function mutate(kind:string,d:Invitation|undefined,payload:Record<string,unknown>,control:HTMLButtonElement) {
    if(busy)return false
    const targetThread=d?.thread??thread
    if(!targetThread)return false
    const args={p_thread:targetThread,p_kind:kind,p_id:d?.id??null,p_revision:d?.revision??null,p_payload:payload}
    const signature=JSON.stringify(args)
    if(!request||request.signature!==signature)request={signature,id:crypto.randomUUID()}
    busy=true;control.disabled=true
    say('処理中です…')
    try{
      const r=await client.rpc('date_invitation_action',{...args,p_request:request.id}).abortSignal(stop.signal)
      if(r.error)throw r.error
      if(stop.signal.aborted)return false
      request=undefined
      say('お誘いを更新しました。')
      await refresh(false,true)
      unreadChanged()
      return true
    }catch(error){
      const code=(error as {code?:string}).code
      if(code==='40001'||code==='42501')await refresh(false,true)
      say(explain(code))
      return false
    }finally{busy=false;control.disabled=false}
  }
  function compose(d?:Invitation) {
    const initial=d?.confirmed
    editor.innerHTML='<form data-date-form><h4>'+(d?'変更内容':'お誘い内容')+'</h4>'+safeNote+
      '<label>デート内容<select name="activity" required>'+opts(activities,initial?.activity??'cafe')+'</select></label>'+
      '<label>その他のデート内容<input name="activity_other" maxlength="50" value="'+esc(initial?.activity_other)+'"></label>'+
      '<label>場所の種類<select name="place_type" required>'+opts(places,initial?.place_type??'public')+'</select></label>'+
      '<label>店名または公共の場所<input name="place" maxlength="100" value="'+esc(initial?.place)+'"></label>'+
      '<label>候補日時1（日本時間）<input name="first" type="datetime-local" required></label>'+
      '<label>候補日時2（日本時間・任意）<input name="second" type="datetime-local"></label>'+
      '<label>候補日時3（日本時間・任意）<input name="third" type="datetime-local"></label>'+
      '<label>お誘いメッセージ<textarea name="note" maxlength="500">'+esc(initial?.note)+'</textarea></label>'+
      '<button type="submit">内容を確認する</button>'+button('入力を閉じる','close-editor')+'</form><div data-date-confirm></div>'
    const form=editor.querySelector('form')!
    const confirmation=editor.querySelector<HTMLElement>('[data-date-confirm]')!
    form.addEventListener('submit',event=>{
      event.preventDefault()
      const values=new FormData(form)
      const value=(name:string)=>String(values.get(name)??'').trim()
      const draft:Offer={activity:value('activity'),activity_other:value('activity_other'),place_type:value('place_type'),
        place:value('place'),note:value('note'),dates:['first','second','third'].map(value).filter(Boolean)}
      if((draft.activity==='other'&&!draft.activity_other)||(draft.place_type!=='sereness'&&!draft.place)){
        say('選択した内容に必要な説明・場所を入力してください。')
        return
      }
      if(draft.activity!=='other')draft.activity_other=''
      form.hidden=true
      confirmation.innerHTML='<h4>送信内容の確認</h4>'+(initial?'<strong>変更前</strong>'+present(initial):'')+
        '<strong>'+(initial?'変更後':'お誘い')+'</strong><p>'+esc(activities[draft.activity])+' '+esc(draft.activity_other)+'</p><p>'+
        esc(draft.place_type==='sereness'?places.sereness:draft.place)+'</p><p>'+esc(draft.dates.join(' ／ '))+'（日本時間）</p>'+
        '<p class="profile-bio">'+esc(draft.note)+'</p><button type="button" data-date-confirm-send>この内容で送る</button>'+
        '<button type="button" data-date-back-edit>入力に戻る</button>'
      confirmation.querySelector('[data-date-back-edit]')?.addEventListener('click',()=>{form.hidden=false;confirmation.replaceChildren()})
      const send=confirmation.querySelector<HTMLButtonElement>('[data-date-confirm-send]')!
      send.addEventListener('click',()=>{void mutate(d?'change':'create',d,draft,send).then(ok=>{if(ok)editor.replaceChildren()})})
    })
    editor.querySelector('select')?.focus()
  }
  const click=(event:Event)=>{
    const control=(event.target as HTMLElement).closest<HTMLButtonElement>('[data-date-action]')
    const action=control?.dataset.dateAction
    if(!control||!action||busy)return
    if(action==='compose'){compose();return}
    if(action==='close-editor'){editor.replaceChildren();return}
    if(action==='more'){void refresh(true,true);return}
    const card=control.closest<HTMLElement>('[data-date-id]')
    const d=model.get(card?.dataset.dateId??'')
    if(!d)return
    if(action==='edit'){compose(d);return}
    if(action==='seen'){
      void client.rpc('mark_date_invitation_seen',{p_id:d.id,p_revision:d.revision}).abortSignal(stop.signal).then(({error})=>{
        if(!error){unreadChanged();void refresh(false,true)}
      })
      return
    }
    if(action==='block'&&d.peer){
      if(!window.confirm('相手をブロックすると、お互いの交流が制限されます。相手には通知されません。続けますか？'))return
      busy=true;control.disabled=true
      void Promise.resolve(client.rpc('block_member',{p_target:d.peer.user_id}).abortSignal(stop.signal)).then(({error})=>{
        if(error){say('ブロックできませんでした。');return}
        model.clear();paint();say('ブロックしました。')
      },()=>say('通信に失敗しました。')).finally(()=>{busy=false;control.disabled=false;void refresh(false,true)})
      return
    }
    if(action==='report'){
      const reason=window.prompt('通報理由を入力してください。')?.trim()
      if(reason)void client.rpc('report_date_invitation',{p_id:d.id,p_reason:reason}).abortSignal(stop.signal).then(({error})=>
        say(error?'通報を受け付けられませんでした。':'通報を受け付けました。'))
      return
    }
    if(action==='cancel'&&!window.confirm('デートのお誘いを取り消しますか？'))return
    const at=card?.querySelector<HTMLSelectElement>('[data-date-candidate]')?.value
    void mutate(action,d,action==='approve'||action==='accept_change'?{at}:{},control)
  }
  container.addEventListener('click',click)
  container.querySelector<HTMLSelectElement>('[data-date-scope]')?.addEventListener('change',event=>{
    const field=event.target as HTMLSelectElement
    if(loading){field.value=scope;return}
    scope=field.value;model.clear();paint();next=null;more.hidden=true;say('読み込み中…')
    void refresh(false,true)
  })
  const focus=()=>void refresh()
  const timer=window.setInterval(focus,5000)
  window.addEventListener('focus',focus)
  window.addEventListener('online',focus)
  document.addEventListener('visibilitychange',focus)
  void refresh(false,true)
  return ()=>{
    stop.abort();window.clearInterval(timer)
    window.removeEventListener('focus',focus);window.removeEventListener('online',focus)
    document.removeEventListener('visibilitychange',focus)
    container.removeEventListener('click',click)
    model.clear();request=undefined
  }
}
