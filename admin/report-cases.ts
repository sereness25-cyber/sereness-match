import { createClient } from '@supabase/supabase-js'
import { escapeProfile as esc } from '../app/member-profile'

type Case={id:string;target_type:string;reason_code:string|null;status:string;assigned_admin_id:string|null;created_at:string;updated_at:string|null}

export function mountReportAdmin(root:Element,key:string) {
  const stop=new AbortController()
  root.innerHTML='<main><h1>通報ケース管理</h1><a href="#0">管理デモへ戻る</a>'+
    '<p role="status" data-case-feedback></p><div data-case-view></div></main>'
  const view=root.querySelector<HTMLElement>('[data-case-view]')!
  const notice=root.querySelector<HTMLElement>('[data-case-feedback]')!
  const say=(value:string)=>{if(!stop.signal.aborted)notice.textContent=value}
  if(!key.startsWith('sb_publishable_')){say('ローカル開発設定が必要です。');return ()=>stop.abort()}
  const client=createClient('http://127.0.0.1:54321',key,{
    auth:{persistSession:false,detectSessionInUrl:false,storageKey:'sereness-report-admin-development'},
  })
  async function call<T>(rpc:string,args:Record<string,unknown>):Promise<T>{
    const response=await client.rpc(rpc,args).abortSignal(stop.signal)
    if(response.error)throw response.error
    return response.data as T
  }
  const query:Record<string,unknown>={}
  async function list(append=false){
    const rows=await call<Case[]>('list_report_cases',query)
    if(stop.signal.aborted)return
    say(rows.length?'':'該当する通報はありません。')
    const content=view.querySelector('[data-case-rows]')!
    if(!append)content.replaceChildren()
    for(const item of rows){
      const line=document.createElement('p')
      const open=document.createElement('button')
      open.type='button';open.textContent=item.id
      open.onclick=()=>detail(item)
      line.append(document.createTextNode([item.target_type,item.reason_code,item.status,item.assigned_admin_id,item.updated_at??item.created_at].filter(Boolean).join(' · ')+' '),open)
      content.append(line)
    }
    const next=view.querySelector<HTMLButtonElement>('[data-case-next]')!
    const tail=rows.at(-1)
    next.hidden=rows.length<50
    next.onclick=()=>{if(tail){query.p_before=tail.created_at;query.p_before_id=tail.id;void list(true).catch(failed)}}
  }
  const failed=()=>say('操作できませんでした。権限または最新の状態をご確認ください。')
  function authenticator(){
    releaseEvidence()
    view.innerHTML='<h2>認証アプリ</h2><button type="button" data-mfa-enroll>認証アプリを登録</button>'+
      '<button type="button" data-mfa-remove hidden>現在の認証アプリを解除</button>'+
      '<button type="button" data-mfa-recovery>MFA復旧</button>'+
      '<button type="button" data-case-queue>通報一覧へ</button><div data-mfa-qr></div>'+
      '<form><label>認証コード<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required></label>'+
      '<button>認証する</button></form>'
    const qr=view.querySelector('[data-mfa-qr]')!
    const form=view.querySelector('form')!
    const enroll=view.querySelector<HTMLButtonElement>('[data-mfa-enroll]')!
    const remove=view.querySelector<HTMLButtonElement>('[data-mfa-remove]')!
    view.querySelector<HTMLButtonElement>('[data-mfa-recovery]')!.onclick=recovery
    let factor:string|undefined
    let pendingRemoval:{factor:string;intent:string;token:string}|undefined
    const sync=async()=>{
      const {data,error}=await client.auth.mfa.listFactors()
      if(error||!form.isConnected)return
      factor=data.totp.find(item=>item.status==='verified')?.id
      enroll.hidden=Boolean(factor)
      remove.hidden=!factor
      say(factor?'認証アプリが登録済みです。証拠取得には直近の認証コード確認が必要です。':'認証アプリを登録してください。')
    }
    void sync().catch(failed)
    remove.onclick=async()=>{
      if(!factor||remove.disabled)return
      if(!pendingRemoval&&!window.confirm('認証アプリを解除すると全端末からログアウトします。管理操作には再登録が必要です。解除しますか？'))return
      remove.disabled=true
      try {
        if(!pendingRemoval){
          const target=factor
          const intent=await call<string>('begin_admin_mfa_removal',{p_factor:target})
          const code=window.prompt('解除する認証アプリのコードを入力してください。')
          if(!code||!/^\d{6}$/.test(code)||!remove.isConnected)return
          const verified=await client.auth.mfa.challengeAndVerify({factorId:target,code})
          if(verified.error||!remove.isConnected)throw new Error('authorization unavailable')
          pendingRemoval={factor:target,intent,token:verified.data.access_token}
        }
        const {token,...request}=pendingRemoval
        const response=await fetch('/api/verification/mfa-remove',{
          method:'POST',signal:stop.signal,
          headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
          body:JSON.stringify(request),
        })
        if(response.status===401||response.status===403)pendingRemoval=undefined
        if(!response.ok)throw new Error('removal unavailable')
        pendingRemoval=undefined
        await client.auth.signOut({scope:'local'})
        renderLogin('認証アプリを解除しました。再度ログインして認証アプリを登録してください。')
      }catch{
        if(pendingRemoval)say('解除結果を確認できませんでした。同じ操作を再試行できます。')
        else failed()
      }finally{remove.disabled=false}
    }
    enroll.onclick=()=>{
      enroll.disabled=true
      void client.auth.mfa.enroll({factorType:'totp'}).then(({data,error})=>{
        if(error||!data){failed();return}
        if(!qr.isConnected)return
        factor=data.id
        const image=document.createElement('img')
        image.alt='認証アプリ登録用QRコード'
        const source=data.totp.qr_code
        if(!source.startsWith('data:image/svg+xml')){failed();return}
        image.src=source
        qr.replaceChildren(image)
        say('認証アプリでQRコードを読み取り、表示されたコードを入力してください。')
      }).catch(failed).finally(()=>{enroll.disabled=false})
    }
    form.onsubmit=event=>{
      event.preventDefault()
      const button=form.querySelector('button')!
      if(!factor||button.disabled)return
      button.disabled=true
      const code=String(new FormData(form).get('code')??'')
      void client.auth.mfa.challengeAndVerify({factorId:factor,code}).then(({error})=>{
        if(!form.isConnected)return
        form.reset()
        if(error){say('認証コードを確認できませんでした。');return}
        qr.replaceChildren()
        queue()
        say('認証アプリでの確認が完了しました。')
      }).catch(failed).finally(()=>{button.disabled=false})
    }
    view.querySelector<HTMLButtonElement>('[data-case-queue]')!.onclick=queue
  }

  function recovery(){
    releaseEvidence()
    view.innerHTML='<h2>MFA復旧</h2><p>認証端末を紛失した場合は、独立した担当者による確認が必要です。</p>'+
      '<button type="button" data-recovery-back>認証アプリへ戻る</button>'+
      '<button type="button" data-recovery-request>復旧を申請</button>'+
      '<form><label>申請ID<input name="request" required></label><label>操作<select name="action">'+
      '<option value="status">状況確認</option><option value="cancel">申請取消</option>'+
      '<option value="complete">再登録を確定</option><option value="review">本人性の確認を記録</option>'+
      '<option value="approve">承認</option><option value="deny">否認</option>'+
      '<option value="execute">復旧を実行</option></select></label><button>続ける</button></form>'
    view.querySelector<HTMLButtonElement>('[data-recovery-back]')!.onclick=authenticator
    const form=view.querySelector('form')!
    const input=form.querySelector<HTMLInputElement>('input')!
    const states:Record<string,string>={identity_pending:'本人性確認待ち',reviewed:'確認済み・承認待ち',approved:'承認済み',
      denied:'否認済み',cancelled:'取消済み',expired:'期限切れ',executing:'実行中',retry_pending:'再試行待ち',
      reenroll:'再ログインし、認証アプリを登録・確認してから再登録を確定してください。',completed:'復旧完了'}
    view.querySelector<HTMLButtonElement>('[data-recovery-request]')!.onclick=async event=>{
      const button=event.currentTarget as HTMLButtonElement
      if(button.disabled||!window.confirm('復旧を申請すると管理操作が一時停止します。申請しますか？'))return
      button.disabled=true
      try {
        const request=await call<string>('request_admin_mfa_recovery',{})
        if(!form.isConnected)return
        input.value=request
        say('復旧を申請しました。状況確認に必要な申請IDを控えてください。')
      } catch{failed()} finally{button.disabled=false}
    }
    form.onsubmit=async event=>{
      event.preventDefault()
      const button=form.querySelector('button')!
      if(button.disabled)return
      button.disabled=true
      const action=String(new FormData(form).get('action'))
      const request=input.value.trim()
      const args={p_action:action,p_request:request}
      try {
        let state:string
        if(['status','cancel','complete'].includes(action)){
          if(action==='cancel'&&!window.confirm('復旧申請を取り消しますか？'))return
          const recoveryToken=await call<string>('issue_admin_mfa_recovery_session',{p_request:request})
          state=await call('admin_mfa_recovery_status',{...args,p_recovery_token:recoveryToken})
        }else{
          if(!window.confirm('指定した申請の操作を確定しますか？'))return
          const intent=await call<string>('begin_admin_mfa_recovery_step',args)
          const factors=await client.auth.mfa.listFactors()
          const factor=factors.data?.totp.find(value=>value.status==='verified')
          if(!factor||!form.isConnected)throw new Error('authenticator unavailable')
          const code=window.prompt('この復旧操作を認可する認証コード')
          if(!code||!/^\d{6}$/.test(code))return
          const verified=await client.auth.mfa.challengeAndVerify({factorId:factor.id,code})
          if(verified.error||!form.isConnected)throw new Error('authorization unavailable')
          if(action==='execute'){
            const response=await fetch('/api/verification/mfa-recovery-execute',{
              method:'POST',signal:stop.signal,headers:{Authorization:'Bearer '+verified.data.access_token,'Content-Type':'application/json'},
              body:JSON.stringify({request,intent}),
            })
            if(!response.ok)throw new Error('recovery unavailable')
            state='reenroll'
          }else state=await call('apply_admin_mfa_recovery_step',{...args,p_intent:intent})
        }
        if(form.isConnected)say(states[state]??'状態を更新しました。')
      }catch{failed()}finally{button.disabled=false}
    }
  }

  async function inquiryQueue(){
    releaseEvidence()
    const rows=await call<{id:string;subject:string;status:string;category:string}[]>('list_support_inquiries',{})
    if(stop.signal.aborted)return
    view.innerHTML='<h2>お問い合わせ管理</h2><button type="button" data-support-back>通報へ戻る</button><div data-support-rows></div>'
    view.querySelector<HTMLButtonElement>('[data-support-back]')!.onclick=queue
    const output=view.querySelector('[data-support-rows]')!
    for(const item of rows){
      const button=document.createElement('button')
      button.type='button';button.textContent=item.subject+' · '+item.category+' · '+item.status
      button.onclick=()=>{void inquiryDetail(item.id).catch(failed)}
      output.append(button,document.createElement('br'))
    }
    say(rows.length?'':'お問い合わせはありません。')
  }
  function addAttachmentReview(target:Element,kind:'inquiry'|'appeal',caseId:string){
    const show=document.createElement('button')
    show.type='button';show.textContent='案件の添付を確認する'
    const files=document.createElement('div')
    show.onclick=()=>{
      show.disabled=true
      void call<{id:string;mime:string;bytes:number}[]>('list_assigned_safety_attachments',{p_kind:kind,p_case:caseId})
        .then(rows=>{
          if(!files.isConnected)return
          files.replaceChildren()
          if(!rows.length)files.textContent='添付はありません。'
          for(const item of rows){
            const load=document.createElement('button')
            load.type='button';load.textContent=item.mime+' · '+item.bytes+' B を表示'
            const picture=document.createElement('div')
            load.onclick=()=>{
              if(load.disabled)return
              load.disabled=true
              void (async()=>{
                const intent=await call<string>('begin_attachment_read',{p_id:item.id})
                const factors=await client.auth.mfa.listFactors()
                const factor=factors.data?.totp.find(entry=>entry.status==='verified')
                const code=factor?window.prompt('添付取得専用の認証コードを入力してください。'):null
                if(!factor||!code||!/^[0-9]{6}$/.test(code)||stop.signal.aborted)throw new Error('verification required')
                const verified=await client.auth.mfa.challengeAndVerify({factorId:factor.id,code})
                if(verified.error)throw verified.error
                const response=await fetch('/api/verification/attachment-read?'+new URLSearchParams({id:item.id}),{
                  method:'POST',body:JSON.stringify({intent}),cache:'no-store',signal:stop.signal,
                  headers:{'Content-Type':'application/json',Authorization:'Bearer '+verified.data.access_token},
                })
                if(!response.ok)throw new Error('attachment unavailable')
                const blob=await response.blob()
                if(!picture.isConnected||stop.signal.aborted)return
                releaseEvidence()
                evidenceUrl=URL.createObjectURL(blob)
                const image=document.createElement('img')
                image.src=evidenceUrl;image.alt='案件の添付画像';image.style.maxWidth='18rem'
                picture.replaceChildren(image)
              })().catch(failed).finally(()=>{load.disabled=false})
            }
            files.append(load,picture)
          }
        }).catch(failed).finally(()=>{show.disabled=false})
    }
    target.append(show,files)
  }
  async function inquiryDetail(id:string){
    const item=await call<{subject:string;body:string;status:string;replies:{staff:boolean;body:string}[]}>('read_support_inquiry',{p_inquiry:id})
    if(stop.signal.aborted)return
    view.innerHTML='<h2>'+esc(item.subject)+'</h2><p>'+esc(item.body)+'</p><p>'+esc(item.status)+'</p>'+
      '<button type="button" data-support-back>お問い合わせ一覧</button>'+
      item.replies.map(reply=>'<p><strong>'+(reply.staff?'運営':'会員')+'</strong> '+esc(reply.body)+'</p>').join('')+
      (['received','reviewing'].includes(item.status)?'<form><label>回答<textarea name="answer" required maxlength="2000"></textarea></label>'+
        '<button>回答を送信</button></form>':'')+
      (item.status==='answered'?'<button type="button" data-support-close>対応を完了</button>':'')
    view.querySelector<HTMLButtonElement>('[data-support-back]')!.onclick=()=>{void inquiryQueue().catch(failed)}
    addAttachmentReview(view,'inquiry',id)
    const close=view.querySelector<HTMLButtonElement>('[data-support-close]')
    if(close) close.onclick=()=>{
      if(close.disabled||!window.confirm('対応を完了しますか？'))return
      close.disabled=true
      void call('close_support_inquiry',{p_inquiry:id}).then(()=>inquiryDetail(id)).catch(failed).finally(()=>{close.disabled=false})
    }
    const form=view.querySelector('form')
    let operation:{body:string;id:string}|undefined
    if(form)form.onsubmit=event=>{
      event.preventDefault()
      const button=form.querySelector('button')!
      if(button.disabled||!window.confirm('この回答を送信しますか？'))return
      const body=String(new FormData(form).get('answer'))
      if(operation?.body!==body)operation={body,id:crypto.randomUUID()}
      button.disabled=true
      const first=item.replies.length===0
      void call(first?'answer_support_inquiry':'reply_to_support_inquiry',first?{p_id:id,p_answer:body}:
        {p_inquiry:id,p_operation:operation.id,p_body:body,p_as_admin:true}).then(()=>inquiryDetail(id))
        .catch(failed).finally(()=>{button.disabled=false})
    }
  }

  function penalties(){
    releaseEvidence()
    view.innerHTML='<h2>利用制限・処分</h2><button type="button" data-penalty-back>通報一覧へ</button>'+
      '<form data-penalty-issue><label>対象会員ID（新規処分）<input name="member"></label><label>訂正する処分ID（訂正のみ）<input name="prior"></label><label>訂正の監査理由（訂正のみ）<input name="correctionReason" maxlength="400"></label>'+
      '<label>処分<select name="kind"><option value="caution">注意</option><option value="warning">警告</option>'+
      '<option value="limit">機能制限</option><option value="suspend">一時停止</option><option value="ban">永久停止</option></select></label>'+
      '<label>対象機能<select name="feature"><option value="">なし</option><option value="like">いいね</option>'+
      '<option value="message_like">メッセージ付きいいね</option><option value="message">メッセージ</option>'+
      '<option value="date">デートのお誘い</option><option value="profile">プロフィール編集</option><option value="photo">写真登録</option></select></label>'+
      '<label>期限（日時）<input type="datetime-local" name="until"></label><label>会員向け理由<input name="memberReason" required maxlength="400"></label>'+
      '<label>内部理由<input name="internalReason" required maxlength="400"></label><button>処分を確認</button></form>'+
      '<form data-penalty-revoke><label>処分ID<input name="id" required></label><label>解除理由<input name="reason" required maxlength="400"></label>'+
      '<button>解除を確認</button></form>'
    view.querySelector<HTMLButtonElement>('[data-penalty-back]')!.onclick=queue
    for(const form of view.querySelectorAll('form'))form.onsubmit=event=>{
      event.preventDefault()
      const button=form.querySelector('button')!
      if(button.disabled||!window.confirm('対象と操作を確認しましたか？'))return
      const fields=new FormData(form)
      const issue=form.hasAttribute('data-penalty-issue')
      const until=String(fields.get('until')??'')
      button.disabled=true
      const execute=async()=>{
        const prior=fields.get('prior')
        const terms={p_kind:fields.get('kind'),p_member_reason:fields.get('memberReason'),
          p_internal_reason:fields.get('internalReason'),p_feature:fields.get('feature')||null,
          p_until:until?new Date(until).toISOString():null}
        if(issue&&prior){
          const intent=await call<string>('begin_penalty_correction',{p_penalty:prior})
          const factors=await client.auth.mfa.listFactors()
          const factor=factors.data?.totp.find(item=>item.status==='verified')
          const code=factor?window.prompt('この処分訂正専用の認証コードを入力してください。'):null
          if(!factor||!code||!/^[0-9]{6}$/.test(code)||stop.signal.aborted)throw new Error('verification required')
          const verified=await client.auth.mfa.challengeAndVerify({factorId:factor.id,code})
          if(verified.error)throw verified.error
          return call<string>('correct_safety_penalty',{...terms,p_penalty:prior,p_intent:intent,p_correction_reason:fields.get('correctionReason')})
        }
        if(issue)return call<string>('issue_safety_penalty',{...terms,p_member:fields.get('member'),p_confirm:true})
        return call<string>('revoke_safety_penalty',{p_id:fields.get('id'),p_reason:fields.get('reason'),p_confirm:true})
      }
      void execute()
        .then(id=>say(id?'処分ID '+id:'解除しました。')).catch(failed).finally(()=>{button.disabled=false})
    }
  }

  async function appealQueue(){
    releaseEvidence()
    const rows=await call<{id:string;state:string;kind:string;submission:string;revised_at:string;supplemental_answer:string|null}[]>('list_safety_appeals',{})
    if(stop.signal.aborted)return
    view.innerHTML='<h2>異議申し立ての再審査</h2><button type="button" data-appeal-back>通報一覧へ</button><div data-appeal-rows></div>'
    view.querySelector<HTMLButtonElement>('[data-appeal-back]')!.onclick=queue
    const target=view.querySelector('[data-appeal-rows]')!
    for(const item of rows){
      const row=document.createElement('article')
      row.innerHTML='<h3>'+esc(item.kind)+' · '+esc(item.state)+'</h3><p>'+esc(item.submission)+'</p>'+
        (item.supplemental_answer?'<p>'+esc(item.supplemental_answer)+'</p>':'')+
        '<form><label>次の状態<select name="state"><option value="reviewing">確認中</option>'+
        '<option value="awaiting_details">追加確認待ち</option><option value="accepted">認容</option>'+
        '<option value="denied">棄却</option><option value="closed">完了</option></select></label>'+
        '<label>会員向け説明<input name="message" maxlength="400" required></label>'+
        '<label>監査理由<input name="reason" maxlength="400" required></label><button>変更を確認</button></form>'
      const form=row.querySelector('form')!
      form.onsubmit=event=>{
        event.preventDefault()
        const button=form.querySelector('button')!
        if(button.disabled||!window.confirm('審査状態を変更しますか？'))return
        button.disabled=true
        const fields=new FormData(form)
        void call('review_safety_appeal',{p_id:item.id,p_expected:item.revised_at,p_state:fields.get('state'),
          p_message:fields.get('message'),p_audit_reason:fields.get('reason')}).then(()=>appealQueue())
          .catch(failed).finally(()=>{button.disabled=false})
      }
      addAttachmentReview(row,'appeal',item.id)
      target.append(row)
    }
    say(rows.length?'':'再審査の対象はありません。')
  }

  function auditQueue(){
    releaseEvidence()
    view.innerHTML='<h2>安全対策の監査ログ</h2><button type="button" data-audit-back>通報一覧へ</button>'+
      '<form><label>操作区分<input name="action"></label><label>実行者ID<input name="admin"></label>'+
      '<label>開始日<input type="date" name="from"></label><label>終了日（当日を含まない）<input type="date" name="until"></label>'+
      '<button>取得する</button></form><div data-audit-rows></div><button type="button" data-audit-more hidden>さらに表示</button>'
    view.querySelector<HTMLButtonElement>('[data-audit-back]')!.onclick=queue
    const form=view.querySelector('form')!
    const output=view.querySelector('[data-audit-rows]')!
    const more=view.querySelector<HTMLButtonElement>('[data-audit-more]')!
    async function read(append=false,cursor?:{id:string;created_at:string}){
      const fields=new FormData(form)
      const from=fields.get('from')
      const until=fields.get('until')
      const result=await call<Record<string,string>[]>('list_safety_audit',{
        p_action:fields.get('action')||null,p_admin:fields.get('admin')||null,
        p_from:from?String(from)+'T00:00:00+09:00':null,p_until:until?String(until)+'T00:00:00+09:00':null,
        p_before:cursor?.created_at??null,p_before_id:cursor?.id??null,
      })
      if(!output.isConnected)return
      if(!append)output.replaceChildren()
      for(const item of result){
        const row=document.createElement('p')
        row.textContent=[item.created_at,item.admin_id,item.action,item.report_id??item.request_key,item.outcome,item.reason].filter(Boolean).join(' · ')
        output.append(row)
      }
      say(result.length?'':'監査ログはありません。')
      more.hidden=result.length<50
      const tail=result.at(-1)
      more.onclick=()=>{if(tail)void read(true,{id:tail.id,created_at:tail.created_at}).catch(failed)}
    }
    form.onsubmit=event=>{event.preventDefault();void read().catch(failed)}
  }

  function signalQueue(){
    releaseEvidence()
    view.innerHTML='<h2>不正利用シグナル</h2><button type="button" data-signal-back>通報一覧へ</button>'+
      '<form data-signal-filter><label>種別<input name="rule"></label><label>状態<select name="state">'+
      '<option value="">すべて</option><option value="pending">未確認</option><option value="reviewing">確認中</option>'+
      '<option value="awaiting_details">追加確認待ち</option><option value="resolved">対応済み</option>'+
      '<option value="false_positive">誤検知</option><option value="dismissed">対応不要</option></select></label>'+
      '<label>開始日<input type="date" name="since"></label><button>取得する</button></form>'+
      '<div data-signal-list></div><button type="button" data-signal-more hidden>さらに表示</button>'
    view.querySelector<HTMLButtonElement>('[data-signal-back]')!.onclick=queue
    const form=view.querySelector<HTMLFormElement>('[data-signal-filter]')!
    const results=view.querySelector('[data-signal-list]')!
    const more=view.querySelector<HTMLButtonElement>('[data-signal-more]')!
    type Signal={id:string;rule_code:string;state:string;hit_count:number;user_id:string;revision:string;detected_at:string;reviewer_id:string|null}
    function card(item:Signal){
      const element=document.createElement('article')
      element.innerHTML='<h3>'+esc(item.rule_code)+' · '+esc(item.state)+'</h3><p>'+
        esc(item.user_id)+' · '+esc(item.detected_at)+' · '+esc(item.hit_count)+'</p>'+
        '<form><label>操作<select name="action"><option value="assign">担当設定・解除</option>'+
        '<option value="review">状態変更</option></select></label><label>担当者ID<input name="reviewer" value="'+esc(item.reviewer_id)+'"></label>'+
        '<label>次の状態<select name="state"><option value="reviewing">確認中</option><option value="awaiting_details">追加確認待ち</option>'+
        '<option value="resolved">対応済み</option><option value="false_positive">誤検知</option><option value="dismissed">対応不要</option></select></label>'+
        '<label>関連通報ID（任意）<input name="report"></label><label>監査理由<input name="reason" maxlength="350" required></label><button>反映</button></form>'
      const edit=element.querySelector('form')!
      edit.onsubmit=event=>{
        event.preventDefault()
        const button=edit.querySelector('button')!
        if(button.disabled)return
        button.disabled=true
        const data=new FormData(edit)
        void call('manage_signal_review',{p_id:item.id,p_expected:item.revision,p_action:data.get('action'),
          p_reason:data.get('reason'),p_reviewer:data.get('reviewer')||null,p_state:data.get('state'),
          p_report:data.get('report')||null}).then(()=>read()).catch(failed).finally(()=>{button.disabled=false})
      }
      return element
    }
    async function read(after?:Signal){
      const data=new FormData(form)
      const since=data.get('since')
      const rows=await call<Signal[]>('list_signal_reviews',{p_rule:data.get('rule')||null,p_state:data.get('state')||null,
        p_since:since?String(since)+'T00:00:00+09:00':null,p_before:after?.detected_at??null,p_cursor:after?.id??null})
      if(!results.isConnected)return
      if(!after)results.replaceChildren()
      results.append(...rows.map(card))
      more.hidden=rows.length<50
      more.onclick=()=>{const tail=rows.at(-1);if(tail)void read(tail).catch(failed)}
      say(rows.length?'':'該当するシグナルはありません。')
    }
    form.onsubmit=event=>{event.preventDefault();void read().catch(failed)}
  }

  function queue(){
    releaseEvidence()
    view.innerHTML='<button type="button" data-case-mfa>認証アプリを設定・再確認</button><button type="button" data-support-open>お問い合わせ管理</button><button type="button" data-penalty-open>利用制限・処分</button><button type="button" data-appeal-open>異議申し立て</button><button type="button" data-audit-open>監査ログ</button><button type="button" data-signal-open>不正利用シグナル</button><button type="button" data-evidence-recovery>写真証拠の整合性を確認（検出のみ）</button><pre data-evidence-findings></pre><form data-case-filter><label>状態<input name="state"></label><label>対象種別<input name="type"></label>'+
      '<label>担当者ID<input name="assignee"></label><button>絞り込む</button></form>'+
      '<div data-case-rows></div><button type="button" data-case-next hidden>さらに表示</button>'
    view.querySelector<HTMLButtonElement>('[data-case-mfa]')?.addEventListener('click',authenticator)
    view.querySelector('[data-support-open]')?.addEventListener('click',()=>void inquiryQueue().catch(failed))
    view.querySelector('[data-penalty-open]')?.addEventListener('click',penalties)
    view.querySelector('[data-appeal-open]')?.addEventListener('click',()=>void appealQueue().catch(failed))
    view.querySelector('[data-audit-open]')?.addEventListener('click',auditQueue)
    view.querySelector('[data-signal-open]')?.addEventListener('click',signalQueue)
    view.querySelector('[data-evidence-recovery]')?.addEventListener('click',()=>{
      const output=view.querySelector('[data-evidence-findings]')
      void call<unknown>('inspect_photo_evidence_recovery',{}).then(result=>{
        if(output?.isConnected)output.textContent=JSON.stringify(result,null,2)
      }).catch(failed)
    })
    const recover = document.createElement('button')
    recover.type = 'button'
    recover.textContent = '孤立ファイルの回収候補を表示'
    const candidates = document.createElement('ul')
    view.querySelector('form')!.before(recover,candidates)
    recover.onclick = async () => {
      recover.disabled = true
      candidates.replaceChildren()
      try {
        const rows = await call<{id:string;bucket_id:string;created_at:string}[]>('list_safety_orphans',{})
        if (!candidates.isConnected) return
        if (!rows.length) say('回収候補はありません。')
        for (const row of rows) {
          const item = document.createElement('li')
          const remove = document.createElement('button')
          remove.type = 'button'
          remove.textContent = '候補を回収'
          item.append(document.createTextNode([row.bucket_id,row.id,row.created_at].join(' · ')+' '),remove)
          candidates.append(item)
          remove.onclick = async () => {
            if (!window.confirm('参照のないファイルを削除します。回収を実行しますか？')) return
            remove.disabled = true
            try {
              const intent = await call<string>('begin_safety_orphan_recovery',{p_object:row.id})
              const factors = await client.auth.mfa.listFactors()
              const factor = factors.data?.totp.find(value=>value.status==='verified')
              const code = window.prompt('このファイルの回収を認可する認証コード')
              if (!factor || !code || !/^[0-9]{6}$/.test(code) || !item.isConnected) return
              const verified = await client.auth.mfa.challengeAndVerify({factorId:factor.id,code})
              if (verified.error || !item.isConnected) throw new Error('authorization unavailable')
              const response = await fetch('/api/verification/orphan-recover',{
                method:'POST',signal:stop.signal,
                headers:{Authorization:'Bearer '+verified.data.access_token,'Content-Type':'application/json'},
                body:JSON.stringify({object:row.id,intent}),
              })
              if (!response.ok) throw new Error('recovery unavailable')
              item.remove()
              say('孤立ファイルを回収しました。')
            } catch {failed()} finally {remove.disabled=false}
          }
        }
      } catch {failed()} finally {recover.disabled=false}
    }
    view.querySelector('form')!.onsubmit=event=>{
      event.preventDefault()
      const fields=new FormData(event.currentTarget as HTMLFormElement)
      Object.assign(query,{p_status:fields.get('state')||null,p_type:fields.get('type')||null,
        p_assignee:fields.get('assignee')||null,p_before:null,p_before_id:null})
      void list().catch(failed)
    }
    query.p_before=null;query.p_before_id=null
    void list().catch(failed)
  }
  let evidenceUrl:string|undefined
  const releaseEvidence=()=>{if(evidenceUrl)URL.revokeObjectURL(evidenceUrl);evidenceUrl=undefined}
  async function photoEvidence(item:Case,reason:FormDataEntryValue|null,output:HTMLElement){
    const {data:{session}}=await client.auth.getSession()
    if(!session)throw new Error('session required')
    const response=await fetch('/api/profile-photos?evidence-read=1',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token},
      body:JSON.stringify({report:item.id,reason}),cache:'no-store',signal:stop.signal,
    })
    if(!response.ok)throw new Error('evidence unavailable')
    const blob=await response.blob()
    if(!output.isConnected||stop.signal.aborted)return
    evidenceUrl=URL.createObjectURL(blob)
    const picture=document.createElement('img')
    picture.alt='保全した通報写真'
    picture.src=evidenceUrl
    output.replaceChildren(picture)
  }
  function detail(item:Case){
    releaseEvidence()
    view.innerHTML='<h2>通報 '+esc(item.id)+'</h2><button type="button" data-case-home>一覧へ戻る</button>'+
      '<form><label>操作<select name="action"><option value="assign">担当設定・解除</option>'+
      '<option value="status">状態を変更</option><option value="evidence">証拠を取得</option></select></label>'+
      '<label>担当者ID（解除は空欄）<input name="assignee"></label>'+
      '<label>変更後の状態<select name="state"><option value="reviewing">確認中</option>'+
      '<option value="awaiting_details">追加確認待ち</option><option value="resolved">対応済み</option>'+
      '<option value="dismissed">対応不要</option></select></label>'+
      '<label>操作理由<input name="reason" required maxlength="350"></label><button>実行</button></form><pre></pre>'
    view.querySelector<HTMLButtonElement>('[data-case-home]')!.onclick=queue
    view.querySelector<HTMLButtonElement>('[data-case-mfa]')?.addEventListener('click',authenticator)
    view.querySelector('[data-support-open]')?.addEventListener('click',()=>void inquiryQueue().catch(failed))
    view.querySelector('[data-penalty-open]')?.addEventListener('click',penalties)
    view.querySelector('[data-appeal-open]')?.addEventListener('click',()=>void appealQueue().catch(failed))
    view.querySelector('[data-audit-open]')?.addEventListener('click',auditQueue)
    view.querySelector('[data-signal-open]')?.addEventListener('click',signalQueue)
    view.querySelector('[data-evidence-recovery]')?.addEventListener('click',()=>{
      const output=view.querySelector('[data-evidence-findings]')
      void call<unknown>('inspect_photo_evidence_recovery',{}).then(result=>{
        if(output?.isConnected)output.textContent=JSON.stringify(result,null,2)
      }).catch(failed)
    })
    view.querySelector('form')!.onsubmit=event=>{
      event.preventDefault()
      const form=event.currentTarget as HTMLFormElement
      const button=form.querySelector('button')!
      if(button.disabled)return
      button.disabled=true
      const fields=new FormData(form)
      const action=fields.get('action')
      const reason=fields.get('reason')
      const result=view.querySelector('pre')!
      releaseEvidence()
      result.replaceChildren()
      const task=action==='evidence'&&item.target_type==='profile_photo'
        ?photoEvidence(item,reason,result)
        :action==='evidence'
        ?call<unknown>('read_report_evidence',{p_report:item.id,p_reason:reason}).then(rows=>{
          if(result.isConnected&&!stop.signal.aborted)result.textContent=JSON.stringify(rows,null,2)
        })
        :call<string>('manage_report_case',{p_id:item.id,p_action:action,p_expected:item.updated_at??item.created_at,
          p_reason:reason,p_assignee:fields.get('assignee')||null,p_status:fields.get('state')}).then(()=>{if(form.isConnected)queue()})
      void task.catch(failed).finally(()=>{button.disabled=false})
    }
  }
  function renderLogin(message=''){
    releaseEvidence()
    say(message)
    view.innerHTML='<form><label>メール<input name="email" type="email" required></label>'+
      '<label>パスワード<input name="password" type="password" required></label><button>ログイン</button></form>'
    view.querySelector('form')!.onsubmit=event=>{
      event.preventDefault()
      const form=event.currentTarget as HTMLFormElement
      const button=form.querySelector('button')!
      if(button.disabled)return
      button.disabled=true
      const fields=new FormData(form)
      void client.auth.signInWithPassword({email:String(fields.get('email')),password:String(fields.get('password'))})
        .then(({error})=>{if(stop.signal.aborted)return;if(error)failed();else queue()}).finally(()=>{button.disabled=false})
    }
  }
  renderLogin()
  return ()=>{stop.abort();releaseEvidence();void client.auth.signOut({scope:'local'})}
}

