import type { SupabaseClient } from '@supabase/supabase-js'

const fields = [
  ['hometown','出身地','text',30],
  ['height','身長','number',250],
  ['body_type','体型','text',30],
  ['occupation','職業','text',50],
  ['education','学歴','text',50],
  ['income_range','年収','text',30],
  ['days_off','休日','text',40],
  ['drinking','飲酒','text',40],
  ['smoking','喫煙','text',40],
  ['living_with','同居人','text',40],
  ['has_car','車の有無','boolean',0],
  ['has_children','子どもの有無','text',40],
  ['marriage_intention','結婚への意識','text',70],
  ['wants_children','子どもに対する希望','text',70],
  ['household_values','家事・育児に対する考え方','text',100],
  ['meeting_preference','出会うまでの希望','text',70],
  ['personality','性格','text',100],
  ['hobbies','趣味','text',100],
  ['interests','好きなこと','text',100],
  ['lifestyle','休日の過ごし方','text',100],
  ['short_message','ひとこと','text',50],
] as const
const sections = [
  ['基本情報',0,3], ['学歴・生活情報',3,11], ['恋愛・結婚情報',11,16],
  ['性格・趣味',16,20], ['自己紹介',20,21],
] as const
export const escapeProfile = (value: unknown) => String(value ?? '').replace(/[&<>"']/g,
  char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char] ?? char))
type Detail = string | number | boolean
export interface MemberProfile {
  user_id:string
  nickname:string
  prefecture:string|null
  bio:string
  age:number|null
  identity_verified:boolean
  visibility?:'public'|'private'
  revision?:number
  completion?:number
  public_fields?:string[]
  details:Record<string,Detail>
  signup?:{gender:string;preferred_gender:string;purpose:string;marital_history:string}
}

export async function memberProfile(client:SupabaseClient,target:string,preview=false) {
  const {data,error}=await client.rpc('read_member_profile',{target,preview})
  if (error) throw error
  return data as MemberProfile|null
}

const escaped = escapeProfile
const checked = (on:boolean) => on ? ' checked' : ''
const options = (value:unknown, choices:Record<string,string>) =>
  Object.entries(choices).map(([key,label])=>'<option value="'+key+'"'+(String(value)===key?' selected':'')+'>'+label+'</option>').join('')
const detailInput = ([key,label,type,limit]:typeof fields[number], profile:MemberProfile) => {
  const value=profile.details[key]
  const input=type==='boolean'
    ? '<select name="'+key+'">'+options(value,{'':'未設定',true:'あり',false:'なし'})+'</select>'
    : '<input name="'+key+'" value="'+escaped(value)+'" '+(type==='number' ? 'type="number" min="100" max="250"' : 'maxlength="'+limit+'"')+'>'
  return '<div class="profile-field"><label>'+label+input+'</label><label class="auth-check"><input type="checkbox" name="public_'+key+
    '"'+checked(profile.public_fields?.includes(key)===true)+'>相手に表示する</label></div>'
}

export function profileEditor(profile:MemberProfile) {
  return '<p>プロフィール完成度 <strong>'+profile.completion+'%</strong></p>'+
    '<progress max="100" value="'+profile.completion+'"></progress>'+
    '<form data-profile-editor><label>プロフィールの公開範囲<select name="visibility">'+
    options(profile.visibility,{private:'非公開',public:'会員に公開'})+'</select></label>'+
    sections.map(([title,from,to])=>'<details'+(from===0?' open':'')+'><summary>'+title+'</summary>'+
      (from===0?'<label>ニックネーム<input name="nickname" required maxlength="30" value="'+escaped(profile.nickname)+'"></label>'+
        '<label>居住地域（都道府県）<input name="prefecture" required maxlength="30" value="'+escaped(profile.prefecture)+'"></label>':'')+
      fields.slice(from,to).map(field=>detailInput(field,profile)).join('')+
      (from===20?'<label>自己紹介文<textarea name="bio" maxlength="500">'+escaped(profile.bio)+'</textarea></label>':'')+
      '</details>').join('')+
    '<button type="submit">プロフィールを保存</button></form>'
}

export function profileDraft(form:FormData) {
  const text=(name:string)=>String(form.get(name)??'').trim()
  const details:Record<string,Detail>={}
  const public_fields:string[]=[]
  for (const [key,,kind] of fields) {
    const value=text(key)
    if (!value) continue
    details[key]=kind==='number'?Number(value):kind==='boolean'?value==='true':value
    if (form.has('public_'+key)) public_fields.push(key)
  }
  return {nickname:text('nickname'),prefecture:text('prefecture'),bio:text('bio'),
    visibility:text('visibility'),details,public_fields}
}

export function profileDetail(profile:MemberProfile) {
  const facts=fields.flatMap(([key,label])=>key in profile.details ?
    ['<dt>'+label+'</dt><dd>'+escaped(typeof profile.details[key]==='boolean' ?
      profile.details[key]?'あり':'なし' :profile.details[key])+'</dd>']:[])
  return '<h3>'+escaped(profile.nickname)+'</h3>'+
    '<p>'+[profile.age===null?'':profile.age+'歳',escaped(profile.prefecture),profile.identity_verified?'本人確認済み':''].filter(Boolean).join(' · ')+'</p>'+
    (profile.bio?'<p class="profile-bio">'+escaped(profile.bio)+'</p>':'')+
    (facts.length?'<dl class="auth-methods">'+facts.join('')+'</dl>':'')
}

export async function profileDirectory(client:SupabaseClient,ownId:string) {
  const {data,error}=await client.from('profiles').select('user_id,nickname,prefecture')
    .eq('visibility','public').neq('user_id',ownId).order('nickname').order('user_id').limit(30)
  if (error) throw error
  return (data??[]).map(row=>'<li><button type="button" data-profile-peer="'+escaped(row.user_id)+'">'+
    escaped(row.nickname)+' '+escaped(row.prefecture)+'</button></li>').join('')
}
