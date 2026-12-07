import { createClient } from '@supabase/supabase-js'
import { escapeProfile as esc } from '../app/member-profile'
import { verificationApi, verificationDate as date, verificationReasons, verificationStates } from '../app/verification'

const typeLabel=(type:string)=>type==='age'?'年齢確認':'本人確認'
const dateLabel=(value?:string)=>value?date(value):'—'
const options=(values:Record<string,string>)=>Object.entries(values).map(([key,label])=>
  '<option value="'+esc(key)+'">'+esc(label)+'</option>').join('')
const idPattern=/^[a-f0-9-]{36}$/i
type RequestRow = {id:string;user_id:string;nickname:string|null;verification_type:string;document_type:string;
  status:string;assigned_admin_id:string|null;submitted_at:string;updated_at:string}
type Queue = { reviewer:string;can_assign:boolean;counts:Record<string,number>;requests:RequestRow[] }
type Detail = { id:string;user_id:string;type:string;status:string;submitted_at:string;document_type:string;birth_date:string|null;
  documents:string[];deletable:string[];history:{created_at:string;after_status:string;member_reason:string|null;internal_code:string|null}[] }

export function mountVerificationAdmin(root:Element,key:string,goBack:()=>void) {
  if(!key.startsWith('sb_publishable_')) {
    root.innerHTML='<main><h1>審査ワークスペース</h1><p>ローカル開発設定が必要です。</p><a href="#0">管理デモへ戻る</a></main>'
    return ()=>{}
  }
  const client=createClient('http://127.0.0.1:54321',key,{auth:{
    persistSession:false,detectSessionInUrl:false,storageKey:'sereness-admin-development',
  }})
  const request=verificationApi(client)
  const controller=new AbortController()
  let viewEpoch=0
  const ask=(action:string,query:Record<string,string>={},data:Record<string,unknown>={})=>
    request(action,query,data,controller.signal)
  const get=async(action:string,query:Record<string,string>={},data:Record<string,unknown>={})=>
    (await ask(action,query,data)).json()
  let filters:Record<string,string>={}
  let queue:Queue|undefined
  let imageUrl:string|undefined
  const clear=()=>{if(imageUrl) URL.revokeObjectURL(imageUrl);imageUrl=undefined}
  const show=(title:string,body:string)=>{
    if(controller.signal.aborted) return
    viewEpoch++
    clear()
    root.innerHTML='<header><strong>Sereness Match</strong><span>非本番・架空書類専用</span></header>'+
      '<div class="layout"><nav aria-label="審査メニュー"><a href="#0">管理デモ</a>'+
      '<button type="button" data-review-queue>審査一覧</button><button type="button" data-review-audit>監査ログ</button>'+
      '<button type="button" data-review-logout>ログアウト</button></nav><main><h1>'+title+
      '</h1><p data-review-status aria-live="polite"></p>'+body+'</main></div>'
  }
  const say=(message:string)=>{ const notice=root.querySelector('[data-review-status]');if(notice) notice.textContent=message }
  const rowButton=(id:string,label:string)=>'<button type="button" data-review-request="'+esc(id)+'">'+label+'</button>'
  async function list() {
    queue=await get('queue',{},filters) as Queue
    const countNames={age:'年齢確認待ち',identity:'本人確認待ち',review:'審査中',resubmit:'再提出待ち',
      approved_today:'本日の承認',rejected_today:'本日の否認',unassigned:'未割り当て'}
    const rows=queue.requests
    show('審査ダッシュボード','<dl class="review-counts">'+Object.entries(countNames).map(([code,label])=>
      '<div><dt>'+label+'</dt><dd>'+esc(queue?.counts[code])+'</dd></div>').join('')+'</dl>'+
      '<form data-review-filter><label>種別<select name="type">'+options({'':'すべて',age:'年齢確認',identity:'本人確認'})+
      '</select></label><label>状態<select name="status">'+options({'':'すべて',...verificationStates})+'</select></label>'+
      '<label>担当<select name="assignee">'+options({'':'すべて',mine:'自分',unassigned:'未割り当て',
        ...Object.fromEntries(rows.filter(row=>row.assigned_admin_id).map(row=>[row.assigned_admin_id,row.assigned_admin_id]))})+
      '</select></label><label>会員ID<input name="member" value="'+esc(filters.member)+'"></label>'+
      '<label>開始日<input type="date" name="from" value="'+esc(filters.from)+'"></label>'+
      '<label>終了日<input type="date" name="to" value="'+esc(filters.to)+'"></label><button>絞り込む</button></form>'+
      '<div class="review-table"><table><thead><tr>'+['申請ID','会員ID','ニックネーム','種別','書類','申請日時','状態','担当者','更新日時','操作']
        .map(label=>'<th>'+label+'</th>').join('')+'</tr></thead><tbody>'+rows.map(row=>'<tr>'+
        [row.id,row.user_id,row.nickname,typeLabel(row.verification_type),row.document_type,dateLabel(row.submitted_at),
          verificationStates[row.status],row.assigned_admin_id??'未割り当て',dateLabel(row.updated_at)]
          .map(value=>'<td>'+esc(value)+'</td>').join('')+'<td>'+rowButton(row.id,'開く')+'</td></tr>').join('')+'</tbody></table></div>')
    const form=root.querySelector<HTMLFormElement>('[data-review-filter]')
    for(const name of ['type','status','assignee']) {
      const field=form?.elements.namedItem(name)
      if(field instanceof HTMLSelectElement) field.value=filters[name]??''
    }
  }
  async function open(id:string) {
    const row=queue?.requests.find(item=>item.id===id)
    if(!row) return
    const mine=row.assigned_admin_id===queue?.reviewer
    const [detail, reviewers]=await Promise.all([
      mine ? get('detail',{request:id}) as Promise<Detail> : Promise.resolve(null),
      queue?.can_assign && ['pending','under_review'].includes(row.status)
        ? get('reviewers') as Promise<{id:string;name:string}[]> : Promise.resolve([]),
    ])
    const assignment=reviewers.length?'<form data-review-mutation="assign" data-request="'+esc(id)+'">'+
      '<label>担当者<select name="admin" required>'+options({'':'選択してください',...Object.fromEntries(reviewers.map(r=>[r.id,r.name]))})+
      '</select></label><button>担当に設定</button></form>'+
      (row.assigned_admin_id?'<form data-review-mutation="unassign" data-request="'+esc(id)+'"><button>担当を解除</button></form>':''):''
    show('審査詳細','<p>申請 '+esc(id)+'</p><p>'+esc(typeLabel(row.verification_type))+' · '+
      esc(verificationStates[row.status])+'</p>'+assignment+(detail?
      '<p>会員 '+esc(detail.user_id)+'</p><p>申請日時 '+esc(dateLabel(detail.submitted_at))+'</p>'+
      (detail.type==='age'?'<p>登録生年月日 '+esc(detail.birth_date??'未登録')+'</p>':'')+
      '<div>'+detail.documents.map(doc=>'<button type="button" data-review-image="'+esc(doc)+'" data-request="'+esc(id)+'">書類を表示</button>')
        .join('')+'</div><div data-review-image-panel></div>'+
      detail.deletable.map(doc=>'<form data-review-mutation="delete" data-request="'+esc(id)+'" data-document="'+esc(doc)+'">'+
        '<button>架空書類を削除・再試行 '+esc(doc)+'</button></form>').join('')+
      (row.status==='under_review'?'<form data-review-mutation="decision" data-request="'+esc(id)+'">'+
        '<label>審査結果<select name="status" required>'+options({'':'選択してください',approved:'承認',rejected:'否認',resubmit_required:'再提出依頼'})+
        '</select></label><label>会員向け理由<select name="member_reason">'+options({'':'選択してください',...verificationReasons})+
        '</select></label><label>内部記録<select name="internal_code">'+options({'':'なし',document_checked:'書類照合済み',manual_followup:'追加確認'})+
        '</select></label><label><input type="checkbox" name="checks">架空書類の判読性・有効性・登録情報との整合性を確認しました</label>'+
        '<button>審査結果を記録</button></form>':'')+
      '<h2>審査履歴</h2><ul>'+detail.history.map(event=>'<li>'+esc(dateLabel(event.created_at))+' '+esc(verificationStates[event.after_status])+
        ' '+esc(verificationReasons[event.member_reason??''])+' '+esc(event.internal_code)+'</li>').join('')+'</ul>':
      '<p>書類は案件の担当者が閲覧できます。</p>'))
  }
  async function audit() {
    const entries=await get('audit') as {created_at:string;verification_request_id:string;action:string;outcome:string}[]
    show('審査監査ログ','<ul>'+entries.map(entry=>'<li>'+esc(dateLabel(entry.created_at))+' '+esc(entry.verification_request_id)+
      ' '+esc(entry.action)+' '+esc(entry.outcome)+'</li>').join('')+'</ul>')
  }
  function login(message='') {
    show('管理者ログイン','<p>架空の開発用管理者だけで操作してください。</p>'+
      '<form data-review-login><label>メールアドレス<input name="email" type="email" required autocomplete="username"></label>'+
      '<label>パスワード<input name="password" type="password" required autocomplete="current-password"></label><button>ログイン</button></form>')
    say(message)
  }
  const click=(event:Event)=>{
    const button=(event.target as HTMLElement).closest('button')
    if(!button || !queue) return
    if(button.hasAttribute('data-review-logout')) {
      queue=undefined;void client.auth.signOut({scope:'local'}).then(()=>goBack());return
    }
    const epoch=viewEpoch
    if(button.dataset.reviewImage && button.dataset.request) {
      const panel=root.querySelector('[data-review-image-panel]')
      panel?.replaceChildren()
      clear()
      const query={request:button.dataset.request,document:button.dataset.reviewImage}
      void stepUp('verification.view',query.document).then(intent=>ask('view',query,{intent})).then(response=>response.blob()).then(blob=>{
        if(epoch!==viewEpoch || !panel?.isConnected) return
        clear()
        imageUrl=URL.createObjectURL(blob)
        const image=document.createElement('img')
        image.alt='審査対象の確認書類'
        image.src=imageUrl
        panel.replaceChildren(image)
      }).catch(()=>say('書類を表示できませんでした。担当と権限をご確認ください。'))
    } else if(button.dataset.reviewRequest) {
      void open(button.dataset.reviewRequest).catch(()=>say('詳細へのアクセスが拒否されました。'))
    } else if(button.hasAttribute('data-review-audit')) {
      void audit().catch(()=>say('監査ログへのアクセスが拒否されました。'))
    } else if(button.hasAttribute('data-review-queue')) {
      void list().catch(()=>say('一覧を取得できませんでした。'))
    }
  }
  let busy=false
  const stepUp=async(operation:string,target:string,payload?:Record<string,unknown>)=>{
    const request=payload
      ?client.rpc('begin_verification_mutation',{p_action:operation,p_request:target,p_payload:payload})
      :client.rpc('begin_verification_step_up',{p_operation:operation,p_document:target})
    const started=await request.abortSignal(controller.signal)
    if(started.error)throw started.error
    const factors=await client.auth.mfa.listFactors()
    const factor=factors.data?.totp.find(item=>item.status==='verified')
    if(!factor){say('通報ケース管理で認証アプリを登録してください。');throw new Error('authenticator required')}
    const code=window.prompt('この操作用の認証コードを入力してください。')
    if(!code||!/^\d{6}$/.test(code)||controller.signal.aborted)throw new Error('verification cancelled')
    const verified=await client.auth.mfa.challengeAndVerify({factorId:factor.id,code})
    if(verified.error)throw verified.error
    return started.data as string
  }

  const submit=(event:Event)=>{
    const form=event.target
    if(!(form instanceof HTMLFormElement)) return
    event.preventDefault()
    if(busy) return
    const data=Object.fromEntries(new FormData(form)) as Record<string,string>
    const operation=form.dataset.reviewMutation
    if(operation && !window.confirm('この審査操作を確定しますか？')) return
    busy=true
    const button=form.querySelector('button')
    if(button) button.disabled=true
    const task=async()=>{
      if(form.hasAttribute('data-review-login')) {
        const {error}=await client.auth.signInWithPassword({email:data.email,password:data.password})
        if(error) throw error
        try { await list() }
        catch { await client.auth.signOut({scope:'local'});login('審査権限を確認できませんでした。') }
      } else if(form.hasAttribute('data-review-filter')) {
        filters=data
        await list()
      } else if(operation && form.dataset.request && idPattern.test(form.dataset.request)) {
        const query:Record<string,string>={request:form.dataset.request}
        if(form.dataset.document) query.document=form.dataset.document
        const payload={
          ...data,reason:operation==='delete'?'retention':'queue_assignment',checks:data.checks==='on',
          internal_code:data.internal_code||null,
        }
        const intent=operation==='delete'&&query.document
          ? await stepUp('verification.delete',query.document)
          : await stepUp(operation,query.request,payload)
        await get(operation,query,{...payload,intent})
        await list()
        say('審査操作を記録しました。')
      }
    }
    void task().catch(()=>say('操作できませんでした。入力、権限、最新の審査状態をご確認ください。')).finally(()=>{
      busy=false
      if(button) button.disabled=false
    })
  }
  root.addEventListener('click',click)
  root.addEventListener('submit',submit)
  login()
  return ()=>{
    controller.abort()
    clear()
    root.removeEventListener('click',click)
    root.removeEventListener('submit',submit)
    void client.auth.signOut({scope:'local'})
  }
}
