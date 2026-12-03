import type { SupabaseClient } from '@supabase/supabase-js'

const categories = {
  impersonation:'なりすまし',solicitation:'勧誘・営業',investment_fraud:'投資詐欺',
  romance_fraud:'ロマンス詐欺',inappropriate_image:'不適切な画像',
  inappropriate_message:'不適切なメッセージ',harassment:'迷惑行為',
  married:'既婚者の疑い',age_fraud:'年齢詐称',other:'その他',
}

export function openProfileReport(parent:HTMLElement,client:SupabaseClient,peer:{user_id:string;nickname:string},onBlock:()=>void) {
  if(parent.querySelector('[data-profile-report]'))return
  const dialog=document.createElement('dialog')
  dialog.dataset.profileReport=''
  dialog.innerHTML='<form><h3>プロフィールを通報</h3><p data-report-peer></p>'+
    '<p>通報した方の情報は、通報対象の会員には表示されません。</p>'+
    '<label>理由<select name="reason">'+Object.entries(categories).map(([code,label])=>
      '<option value="'+code+'">'+label+'</option>').join('')+'</select></label>'+
    '<label>詳細（任意）<input name="details" maxlength="500"></label>'+
    '<p role="status" aria-live="polite"></p><button type="submit">内容を確認する</button>'+
    '<button type="button" data-report-block>ブロックする</button>'+
    '<button type="button" data-report-close>閉じる</button></form>'
  dialog.querySelector('[data-report-peer]')!.textContent=peer.nickname
  const form=dialog.querySelector('form')!
  const status=form.querySelector('p[role=status]')!
  const submit=form.querySelector<HTMLButtonElement>('button[type=submit]')!
  const fields=form.querySelectorAll<HTMLInputElement|HTMLSelectElement>('input,select')
  const controller=new AbortController()
  let draft:{p_target:string;p_operation:string;p_code:string;p_details:string}|undefined
  dialog.addEventListener('close',()=>{controller.abort();dialog.remove()},{once:true})
  form.querySelector('[data-report-close]')!.addEventListener('click',()=>dialog.close())
  form.querySelector('[data-report-block]')!.addEventListener('click',()=>{dialog.close();onBlock()})
  form.addEventListener('submit',event=>{
    event.preventDefault()
    if(submit.disabled)return
    if(!draft){
      const data=new FormData(form)
      draft={p_target:peer.user_id,p_operation:crypto.randomUUID(),p_code:String(data.get('reason')),p_details:String(data.get('details'))}
      for(const field of fields)field.disabled=true
      status.textContent='対象と通報理由をご確認ください。'
      submit.textContent='この内容で送信する'
      return
    }
    submit.disabled=true
    void client.rpc('submit_profile_report',draft).abortSignal(controller.signal).then(({error})=>{
      if(!dialog.isConnected)return
      status.textContent=error?'送信できませんでした。同じ内容で再試行できます。':'通報を受け付けました。'
      submit.disabled=!error
    },()=>{
      if(!dialog.isConnected)return
      status.textContent='通信に失敗しました。同じ内容で再試行できます。'
      submit.disabled=false
    })
  })
  parent.append(dialog)
  dialog.showModal()
}

