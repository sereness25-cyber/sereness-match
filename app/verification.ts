import type { SupabaseClient } from '@supabase/supabase-js'

export const verificationStates:Record<string,string> = {
  pending:'審査待ち',under_review:'審査中',approved:'承認済み',rejected:'否認',resubmit_required:'再提出が必要',
}
export const verificationReasons:Record<string,string> = {
  unreadable:'画像が不鮮明です',missing:'必要な記載事項を確認できません',unsupported:'対応外の確認書類です',
  expired:'書類の有効期限を確認してください',mismatch:'登録情報と書類の記載が一致しません',
  age:'年齢条件を確認できません',identity:'本人性を確認できません',side:'必要な提出面が不足しています',other:'お問い合わせください',
}
export const verificationDate=(value:string)=>new Intl.DateTimeFormat('ja-JP',{
  timeZone:'Asia/Tokyo',dateStyle:'medium',timeStyle:'short',
}).format(new Date(value))

export function verificationApi(client:SupabaseClient) {
  return async (action:string, query:Record<string,string>={}, data:Record<string,unknown>|File={}, signal?:AbortSignal) => {
    const {data:{session}}=await client.auth.getSession()
    if (!session) throw new Error('session unavailable')
    const file=data instanceof File
    const response=await fetch('/api/verification/'+action+'?'+new URLSearchParams(query),{
      method:'POST',headers:{Authorization:'Bearer '+session.access_token,
        'Content-Type':file?data.type:'application/json'},
      body:file?data:JSON.stringify(data),cache:'no-store',signal,
    })
    if(!response.ok) throw new Error('verification unavailable')
    return response
  }
}

export function mountVerification(container:HTMLElement, client:SupabaseClient, type:'age'|'identity') {
  const request=verificationApi(client)
  const controller=new AbortController()
  let preview:string|undefined
  let busy=false
  const revoke=()=>{if(preview) URL.revokeObjectURL(preview);preview=undefined}
  const heading=type==='age'?'年齢確認':'本人確認'
  async function load(message='') {
    const data=await (await request('status',{}, {},controller.signal)).json()
    if(controller.signal.aborted) return
    const entry=data.requests.find((row:{verification_type:string})=>row.verification_type===type)
    const verified=type==='age'?data.age_verified:data.identity_verified
    const canSubmit=!verified && (!entry || ['resubmit_required','rejected'].includes(entry.status))
    revoke()
    container.innerHTML='<p>'+ (type==='age'
      ? '利用資格と交流機能のため、登録した生年月日を書類と照合します。'
      : '任意の本人確認です。本人性を確認する正式な方法は検討中です。')+'</p>'+
      '<p>開発環境です。架空の画像だけを使用してください。個人番号・保険番号・実際の住所などは提出しないでください。</p>'+
      '<p data-verification-feedback aria-live="polite"></p>'+
      (canSubmit?'<form><label>書類の種類<select required name="kind"><option value="">選択してください</option>'+
        '<option value="driver_license">運転免許証（架空の画像）</option><option value="passport">パスポート（架空の画像）</option></select></label>'+
        '<label>画像を選ぶ<input required type="file" accept="image/jpeg,image/png" name="image"></label>'+
        '<img data-verification-preview hidden alt="提出予定の画像">'+
        '<p>JPEGまたはPNG、10MiB以下。審査で必要な記載が読めることを確認してください。</p>'+
        '<label class="auth-check"><input required type="checkbox">架空画像を選び、非公開の審査用保管に同意します</label>'+
        '<button type="submit">'+(entry?.status==='resubmit_required'?'再提出する':'提出する')+'</button></form>':'')+
      '<details><summary>お問い合わせ</summary>審査結果や再提出については運営窓口にお問い合わせください。正式窓口は公開前に確定します。</details>'
    const status=container.querySelector('[data-verification-feedback]')!
    const refresh=document.createElement('button')
    refresh.type='button'
    refresh.className='auth-secondary'
    refresh.textContent='申請状況を更新'
    refresh.addEventListener('click',()=>{if(!busy) void load().catch(()=>{status.textContent='申請状況を取得できませんでした。'})})
    container.prepend(refresh)
    const reason=verificationReasons[entry?.rejection_reason]??''
    status.textContent=[message,verified?heading+'済み':verificationStates[entry?.status]??'未申請',
      entry?.submitted_at?'申請日時 '+verificationDate(entry.submitted_at):'',
      entry?.reviewed_at?'審査日時 '+verificationDate(entry.reviewed_at):'',reason].filter(Boolean).join('　')
    const form=container.querySelector('form')
    const input=form?.querySelector<HTMLInputElement>('input[type=file]')
    const img=form?.querySelector<HTMLImageElement>('img')
    input?.addEventListener('change',()=>{
      revoke()
      const file=input.files?.[0]
      if(img && file && ['image/jpeg','image/png'].includes(file.type)) {
        preview=URL.createObjectURL(file);img.src=preview;img.hidden=false
      } else if(img) {img.removeAttribute('src');img.hidden=true}
    })
    form?.addEventListener('submit',event=>{
      event.preventDefault()
      const file=input?.files?.[0]
      if(busy || !file || !window.confirm(heading+'に提出しますか？')) return
      busy=true
      const button=form.querySelector('button')!
      button.disabled=true
      const kind=String(new FormData(form).get('kind')??'')
      const query:Record<string,string>={type,kind}
      if(entry?.status==='resubmit_required') query.request=entry.id
      void request('submit',query,file,controller.signal).then(()=>load('申請を受け付けました。')).catch(()=>{
        status.textContent='提出を確認できませんでした。申請状況を更新し、必要な場合に再試行してください。'
      }).finally(()=>{busy=false;button.disabled=false})
    })
  }
  void load().catch(()=>{if(!controller.signal.aborted) container.textContent='申請状況を取得できませんでした。'})
  return ()=>{controller.abort();revoke()}
}
