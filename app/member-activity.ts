import type { SupabaseClient } from '@supabase/supabase-js'
import { escapeProfile as esc } from './member-profile'

export type ActivityMode='footprints'|'favorites'|'memberSettings'|'blocks'|'reportHistory'|'inquiries'|'safetyNotices'|'appeals'|'withdraw'
type Peer={user_id:string;nickname:string;prefecture?:string;age?:number;photo_id?:string}
type Entry={peer:Peer;at?:string}
type Page={items:Entry[];cursor:{at:string;user:string}|null;unlimited?:boolean}
type Settings={leave_footprints:boolean;show_last_active:boolean}
const stamp=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'medium',timeStyle:'short'})

export function mountActivity(root:HTMLElement,client:SupabaseClient,mode:ActivityMode) {
  const controller=new AbortController()
  const urls=new Set<string>()
  const rows=new Map<string,Entry>()
  let inquiryRequest:{fingerprint:string;id:string}|undefined
  const blocked=new Map<string,string>()
  let cursor:Page['cursor']=null
  let pending=false
  let refreshQueued=false
  const release=()=>{for(const url of urls)URL.revokeObjectURL(url);urls.clear()}
  root.innerHTML='<p data-activity-status role="status" aria-live="polite">読み込み中…</p>'+
    '<div data-activity-content></div><button type="button" data-activity-more hidden>さらに表示</button>'
  const content=root.querySelector<HTMLElement>('[data-activity-content]')!
  const status=root.querySelector<HTMLElement>('[data-activity-status]')!
  const more=root.querySelector<HTMLButtonElement>('[data-activity-more]')!
  const call=async<T>(name:string,args:Record<string,unknown>={}):Promise<T>=>{
    const response=await client.rpc(name,args).abortSignal(controller.signal)
    if(response.error)throw response.error
    return response.data as T
  }
  const paint=(unlimited?:boolean)=>{
    release()
    content.innerHTML=(mode==='footprints'&&!unlimited?
      '<p>直近5人まで表示します。無制限閲覧の会員プラン・ポイント連携は準備中です。</p>':'')+
      '<div class="discovery-grid">'+Array.from(rows.values()).map(({peer,at})=>'<article class="activity-row">'+
        '<button type="button" class="discovery-card" data-profile-peer="'+esc(peer.user_id)+'">'+
        '<span class="discovery-photo" data-activity-photo="'+esc(peer.photo_id)+'">写真</span><strong>'+esc(peer.nickname)+'</strong><span>'+
        [peer.age==null?'':peer.age+'歳',esc(peer.prefecture)].filter(Boolean).join(' · ')+'</span>'+
        (at?'<small>'+esc(stamp.format(new Date(at)))+'</small>':'')+'</button>'+
        (mode==='favorites'?'<button type="button" data-activity-remove="'+esc(peer.user_id)+'">お気に入りを解除</button>':'')+
        '</article>').join('')+'</div>'
    if(!import.meta.env.DEV)return
    for(const slot of content.querySelectorAll<HTMLElement>('[data-activity-photo]')){
      const id=slot.dataset.activityPhoto
      if(!id)continue
      void client.auth.getSession().then(async({data:{session}})=>{
        if(!session||controller.signal.aborted)return
        const response=await fetch('/api/profile-photos?'+new URLSearchParams({photo:id}),{
          headers:{Authorization:'Bearer '+session.access_token},cache:'no-store',signal:controller.signal,
        })
        if(!response.ok)return
        const photo=await response.blob()
        if(!slot.isConnected||controller.signal.aborted)return
        const url=URL.createObjectURL(photo);urls.add(url)
        const node=document.createElement('img');node.alt='';node.src=url;slot.replaceChildren(node)
      }).catch(()=>{})
    }
  }
  async function load(append=false){
    if(pending||controller.signal.aborted)return
    pending=true;more.disabled=true
    status.textContent='読み込み中…'
    try{
      if(mode==='memberSettings'){
        const settings=await call<Settings>('get_user_settings')
        if(controller.signal.aborted)return
        content.innerHTML='<form data-activity-settings><label class="auth-check"><input name="leave" type="checkbox"'+
          (settings.leave_footprints?' checked':'')+'>足あとを残す</label>'+
          '<p>オフにすると新しい足あとは残りません。過去の足あとは保持されます。</p>'+
          '<button type="submit">設定を保存</button></form>'
        status.textContent=''
        return
      }
      if(mode==='safetyNotices'){
        const items=await call<{kind:string;member_reason:string;feature?:string}[]>('get_my_safety_notices')
        if(controller.signal.aborted||refreshQueued)return
        const labels:Record<string,string>={warning:'警告',caution:'注意',limit:'機能制限'}
        content.innerHTML=items.length?items.map(item=>'<article><h4>'+esc(labels[item.kind]??'利用状態')+
          '</h4><p class="profile-bio">'+esc(item.member_reason)+'</p></article>').join(''):'<p>現在のお知らせはありません。</p>'
        status.textContent=''
        return
      }

      if(mode==='inquiries'){
        const items=await call<{id:string;subject:string;status:string;answer:string|null;replies?:{staff:boolean;at:string;body:string}[]}[]>('get_my_support_inquiries')
        if(controller.signal.aborted)return
        const labels:Record<string,string>={received:'受付済み',reviewing:'対応中',answered:'回答済み',closed:'完了'}
        const options={account:'アカウント',age:'年齢確認',identity:'本人確認',payment:'決済',points:'ポイント',
          matching:'マッチング',messages:'メッセージ',booking:'店舗予約',events:'イベント',support:'婚活サポート',abuse:'不正利用',other:'その他'}
        content.innerHTML='<form data-support-inquiry><label>カテゴリー<select name="category">'+
          Object.entries(options).map(([code,label])=>'<option value="'+code+'">'+label+'</option>').join('')+
          '</select></label><label>件名<input required maxlength="100" name="subject"></label>'+
          '<label>お問い合わせ内容<textarea required maxlength="2000" name="body"></textarea></label>'+
          '<button>送信を確認する</button></form><h3>お問い合わせ履歴</h3>'+
          (items.length?items.map(item=>'<article><h4>'+esc(item.subject)+'</h4><p>'+
            esc(labels[item.status]??'受付済み')+'</p>'+
            (item.replies?.length?item.replies.map(reply=>'<p><strong>'+(reply.staff?'運営':'あなた')+'</strong> '+
              esc(stamp.format(new Date(reply.at)))+'</p><p class="profile-bio">'+esc(reply.body)+'</p>').join(''):
              item.answer?'<p>'+esc(item.answer)+'</p>':'')+
            (item.status==='answered'?'<form data-inquiry-reply="'+esc(item.id)+'"><label>追加返信<textarea name="body" required maxlength="2000"></textarea></label><button>返信する</button></form>':'')+
            '<div data-inquiry-attachments="'+esc(item.id)+'" data-editable="'+String(item.status!=='closed')+'"></div></article>').join(''):
            '<p>お問い合わせはありません。</p>')
        for(const slot of content.querySelectorAll<HTMLElement>('[data-inquiry-attachments]')){
          mountCaseAttachments(slot,client,'inquiry',slot.dataset.inquiryAttachments!,controller.signal,slot.dataset.editable==='true')
        }
        status.textContent=''
        return
      }
      if(mode==='reportHistory'){
        const items=await call<{at:string;type:string;status:string}[]>('get_my_report_history')
        if(controller.signal.aborted||refreshQueued)return
        const kinds:Record<string,string>={profile:'プロフィール',member:'会員',message:'メッセージ',date_invitation:'デートのお誘い'}
        const states:Record<string,string>={pending:'未対応',reviewing:'確認中',resolved:'対応済み',dismissed:'対応不要',awaiting_details:'追加確認待ち'}
        content.innerHTML=items.map(item=>'<p>'+esc(stamp.format(new Date(item.at)))+' · '+
          esc(kinds[item.type]??'通報')+' · '+esc(states[item.status]??'受付済み')+'</p>').join('')
        status.textContent=items.length?'':'通報履歴はありません。'
        return
      }
      if(mode==='blocks'){
        const page=await call<{items:{user:string;at:string}[];cursor:Page['cursor']}>('get_my_blocks',
          append&&cursor?{p_before:cursor.at,p_before_user:cursor.user}:{})
        if(controller.signal.aborted||refreshQueued)return
        if(!append)blocked.clear()
        for(const row of page.items)blocked.set(row.user,row.at)
        cursor=page.cursor;more.hidden=!cursor
        content.innerHTML=Array.from(blocked,([id,at])=>'<p>ブロック日時 '+esc(stamp.format(new Date(at)))+
          ' <small>'+esc(id.slice(0,8))+'</small> <button type="button" data-activity-unblock="'+esc(id)+'">解除する</button></p>').join('')
        status.textContent=blocked.size?'':'ブロック中の会員はいません。'
        return
      }
      const page=await call<Page>(mode==='favorites'?'get_favorites':'get_footprints',
        append&&cursor?{p_before:cursor.at,p_before_user:cursor.user}:{})
      if(controller.signal.aborted||refreshQueued)return
      if(!append||(mode==='footprints'&&!page.unlimited))rows.clear()
      for(const item of page.items)if(item.peer)rows.set(item.peer.user_id,item)
      cursor=page.cursor;more.hidden=!cursor;paint(page.unlimited)
      status.textContent=rows.size?'':mode==='favorites'?'お気に入りはまだありません。':'足あとはまだありません。'
    }catch{
      rows.clear();release();content.replaceChildren();more.hidden=true
      status.textContent='情報を取得できませんでした。ログイン状態をご確認ください。'
    }finally{
      pending=false;more.disabled=false
      if(refreshQueued){refreshQueued=false;void load()}
    }
  }
  const refresh=()=>{
    if(mode==='memberSettings'||mode==='inquiries')return
    rows.clear();cursor=null;release();content.replaceChildren();more.hidden=true
    if(pending){refreshQueued=true;return}
    void load()
  }
  more.addEventListener('click',()=>void load(true))
  root.addEventListener('submit',event=>{
    const form=event.target
    if(form instanceof HTMLFormElement&&form.hasAttribute('data-inquiry-reply')){
      event.preventDefault()
      if(pending||!window.confirm('追加返信を送信しますか？'))return
      const details={p_inquiry:form.dataset.inquiryReply,p_body:String(new FormData(form).get('body'))}
      const fingerprint=JSON.stringify(details)
      if(inquiryRequest?.fingerprint!==fingerprint)inquiryRequest={fingerprint,id:crypto.randomUUID()}
      const button=form.querySelector('button')!
      pending=true;button.disabled=true
      void call('reply_to_support_inquiry',{...details,p_operation:inquiryRequest.id}).then(()=>{
        pending=false;inquiryRequest=undefined
        return load()
      }).catch(()=>{pending=false;button.disabled=false;status.textContent='返信できませんでした。同じ内容で再試行できます。'})
      return
    }

    if(form instanceof HTMLFormElement&&form.hasAttribute('data-support-inquiry')){
      event.preventDefault()
      if(pending||!window.confirm('この内容でお問い合わせを送信しますか？'))return
      const values=new FormData(form)
      const button=form.querySelector('button')!
      const details={p_category:String(values.get('category')),p_subject:String(values.get('subject')),p_body:String(values.get('body'))}
      const fingerprint=JSON.stringify(details)
      if(inquiryRequest?.fingerprint!==fingerprint)inquiryRequest={fingerprint,id:crypto.randomUUID()}
      pending=true;button.disabled=true
      void call('submit_support_inquiry',{...details,p_operation:inquiryRequest.id}).then(()=>{
        pending=false;inquiryRequest=undefined
        return load().then(()=>{if(!controller.signal.aborted)status.textContent='お問い合わせを受け付けました。'})
      }).catch(()=>{
        pending=false;button.disabled=false
        if(!controller.signal.aborted)status.textContent='送信できませんでした。同じ内容で再試行できます。'
      })
      return
    }
    if(!(form instanceof HTMLFormElement)||!form.hasAttribute('data-activity-settings'))return
    event.preventDefault()
    if(pending)return
    pending=true
    const button=form.querySelector('button')!;button.disabled=true
    void call('update_user_settings',{p_patch:{leave_footprints:new FormData(form).has('leave')}})
      .then(()=>{status.textContent='設定を保存しました。'})
      .catch(()=>{status.textContent='設定を保存できませんでした。'})
      .finally(()=>{pending=false;button.disabled=false})
  })
  root.addEventListener('click',event=>{
    const target=event.target as HTMLElement
    const unblock=target.closest<HTMLButtonElement>('[data-activity-unblock]')
    if(unblock){
      if(pending||!window.confirm('ブロックを解除しますか？以前の関係は自動では復元されません。'))return
      pending=true;unblock.disabled=true
      void call('unblock_member',{p_target:unblock.dataset.activityUnblock}).then(()=>{
        pending=false;refreshQueued=false;void load()
      }).catch(()=>{
        pending=false;refreshQueued=false;void load().then(()=>{status.textContent='ブロックを解除できませんでした。'})
      })
      return
    }
    const button=target.closest<HTMLButtonElement>('[data-activity-remove]')
    if(!button||pending)return
    pending=true;button.disabled=true
    void call('remove_favorite',{p_target:button.dataset.activityRemove}).then(()=>{
      pending=false;refreshQueued=false;void load()
    }).catch(()=>{pending=false;refreshQueued=false;void load().then(()=>{if(!controller.signal.aborted)status.textContent='解除できませんでした。'})})
  })
  window.addEventListener('focus',refresh)
  void load()
  return ()=>{controller.abort();window.removeEventListener('focus',refresh);release();rows.clear()}
}

export function mountFavorite(root:HTMLElement,client:SupabaseClient,target:string){
  const controller=new AbortController()
  let pending=false
  let saved=false
  root.innerHTML='<button type="button" disabled aria-pressed="false">お気に入りを確認中</button>'+
    '<p role="status" aria-live="polite"></p>'
  const button=root.querySelector('button')!
  const status=root.querySelector('p')!
  const refresh=async()=>{
    const reply=await client.rpc('favorite_status',{p_target:target}).abortSignal(controller.signal)
    if(reply.error)throw reply.error
    saved=reply.data===true
    button.textContent=saved?'お気に入り登録済み・解除する':'お気に入りに登録'
    button.setAttribute('aria-pressed',String(saved))
  }
  button.addEventListener('click',()=>{
    if(pending)return
    pending=true;button.disabled=true
    void (async()=>{
      const reply=await client.rpc(saved?'remove_favorite':'add_favorite',{p_target:target}).abortSignal(controller.signal)
      if(reply.error)throw reply.error
      await refresh()
      status.textContent=saved?'お気に入りに登録しました。':'お気に入りを解除しました。'
    })().catch(()=>{status.textContent='お気に入りを更新できませんでした。'}).finally(()=>{pending=false;button.disabled=false})
  })
  void refresh().then(()=>{button.disabled=false}).catch(()=>{button.textContent='お気に入りは現在利用できません'})
  return ()=>controller.abort()
}
import { mountCaseAttachments } from './case-attachments'
