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
  function queue(){
    view.innerHTML='<form data-case-filter><label>状態<input name="state"></label><label>対象種別<input name="type"></label>'+
      '<label>担当者ID<input name="assignee"></label><button>絞り込む</button></form>'+
      '<div data-case-rows></div><button type="button" data-case-next hidden>さらに表示</button>'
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
  function detail(item:Case){
    view.innerHTML='<h2>通報 '+esc(item.id)+'</h2><button type="button" data-case-home>一覧へ戻る</button>'+
      '<form><label>操作<select name="action"><option value="assign">担当設定・解除</option>'+
      '<option value="status">状態を変更</option><option value="evidence">証拠を取得</option></select></label>'+
      '<label>担当者ID（解除は空欄）<input name="assignee"></label>'+
      '<label>変更後の状態<select name="state"><option value="reviewing">確認中</option>'+
      '<option value="awaiting_details">追加確認待ち</option><option value="resolved">対応済み</option>'+
      '<option value="dismissed">対応不要</option></select></label>'+
      '<label>操作理由<input name="reason" required maxlength="350"></label><button>実行</button></form><pre></pre>'
    view.querySelector<HTMLButtonElement>('[data-case-home]')!.onclick=queue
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
      result.replaceChildren()
      const task=action==='evidence'
        ?call<unknown>('read_report_evidence',{p_report:item.id,p_reason:reason}).then(rows=>{
          if(result.isConnected&&!stop.signal.aborted)result.textContent=JSON.stringify(rows,null,2)
        })
        :call<string>('manage_report_case',{p_id:item.id,p_action:action,p_expected:item.updated_at??item.created_at,
          p_reason:reason,p_assignee:fields.get('assignee')||null,p_status:fields.get('state')}).then(()=>{if(form.isConnected)queue()})
      void task.catch(failed).finally(()=>{button.disabled=false})
    }
  }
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
  return ()=>{stop.abort();void client.auth.signOut({scope:'local'})}
}

