import type { SupabaseClient } from '@supabase/supabase-js'
import { escapeProfile as esc } from './member-profile'

type Appeal={id:string;kind:string;member_reason:string;appeal_id:string|null;state:string|null;member_message:string|null}

export function mountAccountSafety(root:HTMLElement,client:SupabaseClient,mode:'appeals'|'withdraw',onExit:()=>void){
  const stop=new AbortController()
  root.innerHTML='<p role="status" aria-live="polite"></p><div data-account-safety-view></div>'
  const status=root.querySelector('p')!
  const view=root.querySelector<HTMLElement>('[data-account-safety-view]')!
  const say=(value:string)=>{if(!stop.signal.aborted)status.textContent=value}
  const failed=()=>say('操作できませんでした。直近のパスワード認証と利用状態をご確認ください。')
  let busy=false

  async function appeals(){
    const result=await client.rpc('get_my_appeal_cases').abortSignal(stop.signal)
    if(result.error)throw result.error
    if(stop.signal.aborted)return
    const data=result.data as Appeal[]
    const labels:Record<string,string>={received:'受付済み',reviewing:'確認中',awaiting_details:'追加確認待ち',
      accepted:'認容',denied:'棄却',closed:'完了',caution:'注意',warning:'警告',limit:'機能制限',suspend:'一時停止',ban:'永久停止'}
    view.innerHTML=data.map(entry=>'<article><h4>'+esc(labels[entry.kind]??'利用状態')+'</h4>'+
      '<p>'+esc(entry.member_reason)+'</p><p>'+esc(entry.state?labels[entry.state]:'')+'</p>'+
      (entry.member_message?'<p>'+esc(entry.member_message)+'</p>':'')+
      (!entry.appeal_id||entry.state==='awaiting_details'?'<form data-appeal-request="'+esc(entry.appeal_id??entry.id)+
        '" data-followup="'+String(Boolean(entry.appeal_id))+'"><label>'+
        (entry.appeal_id?'追加確認への回答':'申し立て理由')+
        '<textarea name="body" maxlength="2000" required></textarea></label><button>送信する</button></form>':'')+
      (entry.appeal_id?'<div data-appeal-attachments="'+esc(entry.appeal_id)+'" data-editable="'+
        String(['received','reviewing','awaiting_details'].includes(entry.state??''))+'"></div>':'')+'</article>').join('')
    for(const slot of view.querySelectorAll<HTMLElement>('[data-appeal-attachments]')){
      mountCaseAttachments(slot,client,'appeal',slot.dataset.appealAttachments!,stop.signal,slot.dataset.editable==='true')
    }
    say(data.length?'':'申し立ての対象はありません。')
  }
  if(mode==='appeals'){
    view.innerHTML='<button type="button" data-load-appeal>異議申し立て・結果を見る</button>'+
      '<p>パスワードでログインしてから5分以内に操作してください。</p>'
    view.querySelector('[data-load-appeal]')!.addEventListener('click',()=>void appeals().catch(failed))
  }else{
    view.innerHTML='<p>退会するとプロフィールが非公開になり、すべての端末からログアウトします。'+
      '安全対策に必要な記録は保全されます。契約の確認が必要な場合は手続きが保留されます。</p>'+
      '<form><label>現在のアカウントのパスワード<input type="password" name="password" autocomplete="current-password" required></label>'+
      '<label><input type="checkbox" required>退会後の扱いを確認しました</label><button>再認証して退会する</button></form>'
  }
  view.addEventListener('submit',event=>{
    event.preventDefault()
    const form=event.target as HTMLFormElement
    if(busy||!window.confirm(mode==='withdraw'?'退会を確定しますか？':'この内容で送信しますか？'))return
    const data=new FormData(form)
    const button=form.querySelector('button')!
    busy=true;button.disabled=true
    void (async()=>{
      if(mode==='withdraw'){
        const {data:{session}}=await client.auth.getSession()
        if(!session?.user.email)throw new Error('session required')
        const password=String(data.get('password')??'')
        form.reset()
        const auth=await client.auth.signInWithPassword({email:session.user.email,password})
        if(auth.error||auth.data.user?.id!==session.user.id)throw new Error('authentication required')
        const result=await client.rpc('withdraw_my_account',{p_confirm:true})
        if(result.error)throw result.error
        await client.auth.signOut({scope:'local'})
        onExit()
      }else{
        const id=form.dataset.appealRequest
        const result=await (form.dataset.followup==='true'
          ?client.rpc('reply_to_safety_appeal',{p_appeal:id,p_body:data.get('body')})
          :client.rpc('submit_safety_appeal',{p_penalty:id,p_body:data.get('body')})).abortSignal(stop.signal)
        if(result.error)throw result.error
        await appeals()
        say('受け付けました。')
      }
    })().catch(failed).finally(()=>{busy=false;button.disabled=false})
  })
  return ()=>stop.abort()
}

import { mountCaseAttachments } from './case-attachments'
