import type { SupabaseClient } from '@supabase/supabase-js'
import { escapeProfile as esc, prefectureField, signupChoices } from './member-profile'

type FilterValue = string|number|boolean
export type DiscoveryQuery = {filters:Record<string,FilterValue>;ordering:string;collection:string}
export const emptyQuery=():DiscoveryQuery=>({filters:{},ordering:'recommended',collection:'all'})
type Entry={user_id:string;nickname:string;prefecture:string|null;age:number|null;identity_verified:boolean;is_new:boolean;
  purpose:string|null;common_hobby:string|null;photo_id:string|null}
type Result={items:Entry[];next_cursor:string|null;advanced:boolean}
const collections:Record<string,string>={all:'指定なし',new:'新規登録会員',region:'同じ都道府県の会員',
  hobbies:'共通の趣味がある会員',dating:'恋活を希望',marriage:'婚活を希望',remarriage:'再婚活を希望',verified:'本人確認済み会員'}
const advancedFields:Record<string,string>={height_min:'身長の下限',height_max:'身長の上限',
  body_type:'体型',occupation:'職業',income_range:'年収',days_off:'休日',drinking:'飲酒',smoking:'喫煙',
  has_children:'子どもの有無',marriage_intention:'結婚への意識',has_car:'車の有無'}
const ordering:Record<string,string>={recommended:'おすすめ順',newest:'新規登録順',region:'地域優先順'}
const choices=(values:Record<string,string>,selected:unknown)=>Object.entries(values).map(([key,label])=>
  '<option value="'+esc(key)+'"'+(key===selected?' selected':'')+'>'+esc(label)+'</option>').join('')
const selection=(key:string,label:string,values:Record<string,string>,selected:unknown)=>
  '<label>'+label+'<select name="'+key+'">'+choices(values,selected)+'</select></label>'
const input=(key:string,label:string,value:unknown,min?:number,max?:number)=>
  '<label>'+label+'<input name="'+key+'" value="'+esc(value)+'" '+(min===undefined?'maxlength="100"':
    'type="number" min="'+min+'" max="'+max+'"')+'></label>'

export function mountDiscovery(container:HTMLElement,client:SupabaseClient,home:boolean,
  saved:DiscoveryQuery,save:(query:DiscoveryQuery)=>void,restoreScroll:number) {
  const abort=new AbortController()
  const objectUrls=new Set<string>()
  const release=()=>{for(const url of objectUrls) URL.revokeObjectURL(url);objectUrls.clear()}
  const seen=new Set<string>()
  const display=(rows:Entry[],target:HTMLElement)=>{
    for(const item of rows) {
      if(seen.has(item.user_id) && !home) continue
      seen.add(item.user_id)
      const button=document.createElement('button')
      button.type='button'
      button.className='discovery-card'
      button.dataset.profilePeer=item.user_id
      button.innerHTML='<span class="discovery-photo">写真</span><strong>'+esc(item.nickname)+'</strong><span>'+
        [item.age===null?'':item.age+'歳',esc(item.prefecture),item.purpose?esc(signupChoices.purpose[item.purpose]):'']
          .filter(Boolean).join(' · ')+'</span><span class="discovery-badges">'+
        [item.identity_verified?'本人確認済み':'',item.is_new?'新規':'',esc(item.common_hobby)].filter(Boolean).join(' · ')+'</span>'
      target.append(button)
      if(import.meta.env.DEV && item.photo_id) {
        const slot=button.querySelector('.discovery-photo')!
        const id=item.photo_id
        const loadPhoto=async()=>{
          const {data:{session}}=await client.auth.getSession()
          if(!session || abort.signal.aborted) return
          const response=await fetch('/api/profile-photos?'+new URLSearchParams({photo:id}),{
            signal:abort.signal,cache:'no-store',headers:{Authorization:'Bearer '+session.access_token},
          })
          if(!response.ok) return
          const blob=await response.blob()
          if(abort.signal.aborted||!slot.isConnected) return
          const url=URL.createObjectURL(blob)
          objectUrls.add(url)
          const image=document.createElement('img')
          image.alt=''
          image.src=url
          slot.replaceChildren(image)
        }
        void loadPhoto().catch(()=>{})
      }
    }
  }
  const request=async(query:DiscoveryQuery,cursor:string|null=null,pageSize=12)=>{
    const {data,error}=await client.rpc('discover_members',{
      ...query,page_size:pageSize,cursor_token:cursor,
    }).abortSignal(abort.signal)
    if(error) throw error
    return data as Result
  }
  if(home) {
    const features: [string,string][]=[['おすすめ','all'],['新規登録会員','new'],['同じ都道府県の会員','region'],
      ['共通の趣味がある会員','hobbies']]
    for(const [label,collection] of features) {
      const group=document.createElement('section')
      group.className='discovery-group'
      group.innerHTML='<h3>'+label+'</h3><p aria-live="polite">読み込み中…</p><div class="discovery-grid"></div>'
      container.append(group)
      const status=group.querySelector('p')!
      void request({...emptyQuery(),collection},null,4).then(result=>{
        if(abort.signal.aborted) return
        status.textContent=result.items.length?'':'表示できる会員はいません。'
        display(result.items,group.querySelector('.discovery-grid')!)
      }).catch(()=>{if(!abort.signal.aborted)status.textContent='読み込みに失敗しました。'})
    }
    container.insertAdjacentHTML('beforeend','<section><h3>最近ログインした会員</h3><p>利用準備中</p></section>')
  } else {
    let query=saved
    let next:string|null=null
    let busy=false
    container.innerHTML='<form data-discovery-form>'+
      '<details open><summary>基本検索・地域検索</summary><div class="discovery-fields">'+
      input('age_min','年齢の下限',query.filters.age_min,18,130)+input('age_max','年齢の上限',query.filters.age_max,18,130)+
      prefectureField(query.filters.prefecture,false)+
      selection('purpose','利用目的',{'':'指定なし',...signupChoices.purpose},query.filters.purpose)+
      input('hobbies','趣味',query.filters.hobbies)+
      selection('marital_history','婚姻歴',{'':'指定なし',...signupChoices.marital_history},query.filters.marital_history)+
      selection('verified','本人確認',{'':'指定なし',true:'確認済み',false:'未確認'},String(query.filters.verified))+
      '</div></details><details><summary>詳細検索</summary><p data-discovery-entitlement>権限を確認中…</p>'+
      '<fieldset disabled data-discovery-advanced><div class="discovery-fields">'+Object.entries(advancedFields).map(([key,label])=>
        key.startsWith('height_')?input(key,label,query.filters[key],100,250):key==='has_car'?
          selection(key,label,{'':'指定なし',true:'あり',false:'なし'},String(query.filters[key])):input(key,label,query.filters[key])).join('')+
      '</div></fieldset><p>最終ログインの条件は利用準備中です。</p></details>'+
      '<div class="discovery-fields">'+selection('collection','特集検索',collections,query.collection)+
      selection('ordering','並び替え',ordering,query.ordering)+'</div>'+
      '<button type="submit">検索する</button><button type="button" data-discovery-reset>条件をリセット</button></form>'+
      '<p data-discovery-summary></p><p data-discovery-status aria-live="polite"></p><div class="discovery-grid"></div>'+
      '<button type="button" data-discovery-more hidden>さらに表示</button>'
    const form=container.querySelector('form')!
    const status=container.querySelector('[data-discovery-status]')!
    const target=container.querySelector<HTMLElement>('.discovery-grid')!
    const more=container.querySelector<HTMLButtonElement>('[data-discovery-more]')!
    const entitlement=container.querySelector('[data-discovery-entitlement]')!
    const advanced=container.querySelector<HTMLFieldSetElement>('[data-discovery-advanced]')!
    const summary=container.querySelector('[data-discovery-summary]')!
    async function search(append=false) {
      if(busy) return
      busy=true
      more.disabled=true
      status.textContent=append?'追加読み込み中…':'検索中…'
      if(!append){next=null;more.hidden=true;seen.clear();release();target.replaceChildren()}
      try {
        const result=await request(query,append?next:null)
        if(abort.signal.aborted) return
        next=result.next_cursor
        advanced.disabled=!result.advanced
        entitlement.textContent=result.advanced?'詳細検索を利用できます。':'詳細検索には対象の会員権限が必要です。プレミアム会員向け機能です。'
        display(result.items,target)
        more.hidden=!next
        status.textContent=target.childElementCount?(next?'':'すべて表示しました。'):'条件に合う会員が見つかりません。'
        summary.textContent='適用中 '+[ordering[query.ordering],collections[query.collection],...Object.values(query.filters)].join(' · ')
      } catch {
        if(!abort.signal.aborted)status.textContent='検索結果を取得できませんでした。入力や権限をご確認のうえ、再検索してください。'
      } finally {busy=false;more.disabled=false}
    }
    form.addEventListener('submit',event=>{
      event.preventDefault()
      if(busy) return
      const fields=new FormData(form)
      const filters:Record<string,FilterValue>={}
      for(const [key,raw] of fields) {
        const value=String(raw).trim()
        if(!value || key==='ordering'||key==='collection')continue
        filters[key]=key.startsWith('age_')||key.startsWith('height_')?Number(value):
          key==='verified'||key==='has_car'?value==='true':value
      }
      query={filters,ordering:String(fields.get('ordering')),collection:String(fields.get('collection'))}
      save(query)
      void search()
    })
    more.addEventListener('click',()=>void search(true))
    container.querySelector('[data-discovery-reset]')?.addEventListener('click',()=>{
      if(busy)return
      query=emptyQuery();save(query)
      for(const field of Array.from(form.elements)) {
        if(field instanceof HTMLInputElement) field.value=''
        if(field instanceof HTMLSelectElement)field.selectedIndex=0
      }
      void search()
    })
    void search().then(()=>{if(!abort.signal.aborted&&restoreScroll>0)container.closest('.member-scroll')?.scrollTo(0,restoreScroll)})
  }
  return ()=>{abort.abort();release()}
}
