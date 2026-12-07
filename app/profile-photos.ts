import type { SupabaseClient } from '@supabase/supabase-js'

export function mountProfilePhotos(container:HTMLElement, client:SupabaseClient, target:string, editable:boolean, preview:boolean,
  updated:()=>void, reportable=false) {
  const controller=new AbortController()
  const urls=new Set<string>()
  const request=async (params:Record<string,string>, method='GET', body?:BodyInit, mime?:string)=>{
    const {data:{session}}=await client.auth.getSession()
    if(!session) throw new Error('login required')
    const response=await fetch('/api/profile-photos?'+new URLSearchParams(params),{
      method,body,signal:controller.signal,headers:{Authorization:'Bearer '+session.access_token,
        ...(mime?{'Content-Type':mime}:{})},cache:'no-store',
    })
    if(!response.ok) throw new Error('photo request failed')
    return response
  }
  const announcement=document.createElement('p')
  announcement.setAttribute('aria-live','polite')
  const grid=document.createElement('div')
  grid.className='profile-photo-grid'
  container.append(announcement,grid)
  let busy=false
  const release=()=>{ for(const url of urls) URL.revokeObjectURL(url); urls.clear() }
  const button=(label:string,run:()=>Promise<void>)=>{
    const control=document.createElement('button')
    control.type='button'
    control.className='auth-secondary'
    control.textContent=label
    control.addEventListener('click',()=>void operation(run))
    return control
  }
  const picker=(label:string,replace?:string)=>{
    const wrapper=document.createElement('label')
    wrapper.textContent=label
    const input=document.createElement('input')
    input.type='file'
    input.accept='image/jpeg,image/png,image/webp'
    input.addEventListener('change',()=>{
      const file=input.files?.[0]
      if(file) void operation(async()=>{
        await request(replace?{replace}:{},'POST',file,file.type)
      })
      input.value=''
    })
    wrapper.append(input)
    return wrapper
  }
  async function reload() {
    const items:string[]=await (await request(preview ? {target,preview:'1'} : {target})).json()
    if(controller.signal.aborted) return
    release()
    grid.replaceChildren()
    if(!items.length) {
      const blank=document.createElement('p')
      blank.className='profile-placeholder'
      blank.textContent='写真未登録'
      grid.append(blank)
    }
    for(const [index,id] of items.entries()) {
      const figure=document.createElement('figure')
      const image=document.createElement('img')
      image.alt=index===0?'メイン写真':'サブ写真 '+index
      figure.append(image)
      grid.append(figure)
      void request({photo:id}).then(response=>response.blob()).then(blob=>{
        if(controller.signal.aborted || !figure.isConnected) return
        const url=URL.createObjectURL(blob)
        urls.add(url)
        image.src=url
      }).catch(()=>{ if(!controller.signal.aborted) image.alt='写真を読み込めませんでした' })
      if(reportable){
        let operationId:string|undefined
        const report=document.createElement('button')
        report.type='button';report.textContent='この写真を通報'
        report.onclick=()=>{
          if(report.disabled||!window.confirm('不適切な画像として運営へ通報しますか？'))return
          operationId??=crypto.randomUUID()
          report.disabled=true
          void request({photo:id,report:operationId},'POST').then(()=>{
            if(!controller.signal.aborted)announcement.textContent='写真を保全し、通報を受け付けました。'
          }).catch(()=>{
            report.disabled=false
            if(!controller.signal.aborted)announcement.textContent='写真を保全できませんでした。もう一度お試しください。'
          })
        }
        figure.append(report)
      }
      if(!editable) continue
      const reorder=async (destination:number)=>{
        const order=items.slice()
        order.splice(index,1)
        order.splice(destination,0,id)
        await request({},'PUT',JSON.stringify({order,expected:items}),'application/json')
      }
      figure.append(picker(image.alt+'を変更',id),button('写真を削除',async()=>{
        if(window.confirm('写真を削除しますか？')) await request({photo:id},'DELETE')
      }))
      if(index>0) figure.append(button('メイン写真にする',()=>reorder(0)))
      if(index>1) figure.append(button('前へ移動',()=>reorder(index-1)))
      if(index>0 && index<items.length-1) figure.append(button('後ろへ移動',()=>reorder(index+1)))
    }
    if(editable && items.length<6) grid.append(picker('写真を追加'))
  }
  async function operation(run:()=>Promise<void>) {
    if(busy) return
    busy=true
    announcement.textContent='写真を更新しています。'
    try { await run(); await reload(); updated(); announcement.textContent='写真一覧を更新しました。' }
    catch { announcement.textContent='写真を更新できませんでした。形式や同時編集の有無をご確認ください。' }
    finally { busy=false }
  }
  void reload().catch(()=>{
    if(!controller.signal.aborted) announcement.textContent='写真機能に接続できませんでした。'
  })
  return ()=>{controller.abort();release()}
}
