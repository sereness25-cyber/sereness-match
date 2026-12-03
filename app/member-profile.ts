import type { SupabaseClient } from '@supabase/supabase-js'

const prefectures = '北海道 青森県 岩手県 宮城県 秋田県 山形県 福島県 茨城県 栃木県 群馬県 埼玉県 千葉県 東京都 神奈川県 新潟県 富山県 石川県 福井県 山梨県 長野県 岐阜県 静岡県 愛知県 三重県 滋賀県 京都府 大阪府 兵庫県 奈良県 和歌山県 鳥取県 島根県 岡山県 広島県 山口県 徳島県 香川県 愛媛県 高知県 福岡県 佐賀県 長崎県 熊本県 大分県 宮崎県 鹿児島県 沖縄県'.split(' ')
export const signupChoices: Record<'gender'|'preferred_gender'|'purpose'|'marital_history',Record<string,string>> = {
  gender:{male:'男性',female:'女性',other:'その他',undisclosed:'回答しない'},
  preferred_gender:{male:'男性',female:'女性',any:'指定しない'},
  purpose:{dating:'恋活',marriage:'婚活',remarriage:'再婚活'},
  marital_history:{never:'なし',divorced:'離婚',widowed:'死別',undisclosed:'回答しない'},
}
export const prefectureField = (value:unknown='', required=true) =>
  '<label>居住地域（都道府県）<input name="prefecture" '+(required?'required ':'')+'list="profile-prefectures" maxlength="30" '+
  'autocomplete="address-level1" value="'+escapeProfile(value)+'"></label><datalist id="profile-prefectures">'+
  prefectures.map(region=>'<option value="'+region+'"></option>').join('')+'</datalist>'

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
  age_verified?:boolean
  purpose?:string
  marital_history?:string
  gender?:string
  visibility?:'public'|'private'
  revision?:number
  completion?:number
  has_photo?:boolean
  public_fields?:string[]
  details:Record<string,Detail>
  signup?:{gender:string;preferred_gender:string;purpose:string;marital_history:string}
}

export async function memberProfile(client:SupabaseClient,target:string,preview=false) {
  const [{data,error},badges]=await Promise.all([
    client.rpc('read_member_profile',{target,preview}),client.rpc('member_verification_badges',{target}),
  ])
  if (error) throw error
  return data?{...(data as MemberProfile),age_verified:badges.data?.age_verified===true}:null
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

export function completionPanel(profile:MemberProfile) {
  const missing=sections.filter(([,from,to])=>fields.slice(from,to).some(([key])=>!(key in profile.details)) ||
    (from===20 && !profile.bio))
  return '<p>プロフィール完成度 <strong>'+profile.completion+'%</strong></p>'+
    '<progress aria-label="プロフィール完成度" max="100" value="'+profile.completion+'"></progress>'+
    (missing.length || !profile.has_photo ? '<p>任意の入力'+
      (!profile.has_photo?' <a href="#profile-photos" data-open-profile-category>写真</a>':'')+
      missing.map(([label,from])=>' <a href="#profile-section-'+from+'" data-open-profile-category>'+label+'</a>').join('')+'</p>':'')
}

export function profileEditor(profile:MemberProfile,photoPanel:string) {
  return '<div data-profile-completion>'+completionPanel(profile)+'</div>'+photoPanel+
    '<form data-profile-editor><label>プロフィールの公開範囲<select name="visibility">'+
    options(profile.visibility,{private:'非公開',public:'会員に公開'})+'</select></label>'+
    '<fieldset><legend>初回登録項目の公開</legend>'+
    ([['gender','性別'],['purpose','利用目的'],['marital_history','婚姻歴']] as const).map(([key,label])=>
      '<label class="auth-check"><input type="checkbox" name="public_'+key+'"'+
      checked(profile.public_fields?.includes(key)===true)+'>'+label+'を相手に表示し、検索やおすすめに利用する</label>').join('')+
    '</fieldset>'+
    sections.map(([title,from,to])=>'<details id="profile-section-'+from+'"'+(from===0?' open':'')+'><summary>'+title+'</summary>'+
      (from===0?'<label>ニックネーム<input name="nickname" required maxlength="30" value="'+escaped(profile.nickname)+'"></label>'+
        prefectureField(profile.prefecture):'')+
      fields.slice(from,to).map(field=>detailInput(field,profile)).join('')+
      (from===20?'<label>自己紹介文<textarea name="bio" maxlength="500">'+escaped(profile.bio)+'</textarea></label>':'')+
      '</details>').join('')+
    '<button type="submit">プロフィールを保存</button></form>'
}

export function profileDraft(form:FormData) {
  const text=(name:string)=>String(form.get(name)??'').trim()
  const details:Record<string,Detail>={}
  const public_fields:string[]=[]
  for(const key of ['gender','purpose','marital_history']) if(form.has('public_'+key)) public_fields.push(key)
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
  const initial=profile.signup ? ([
    ['gender','性別'],['preferred_gender','希望するお相手の性別'],['purpose','利用目的'],['marital_history','婚姻歴'],
  ] as const).flatMap(([key,label])=>{
    const choice=signupChoices[key][profile.signup?.[key]??'']
    return choice?['<dt>'+label+'</dt><dd>'+choice+'</dd>']:[]
  }) : []
  const shared=profile.signup?[]:([
    ['gender','性別'],['purpose','利用目的'],['marital_history','婚姻歴'],
  ] as const).flatMap(([key,label])=>{
    const value=profile[key]
    return value?['<dt>'+label+'</dt><dd>'+escaped(signupChoices[key][value])+'</dd>']:[]
  })
  return '<h3>'+escaped(profile.nickname)+'</h3>'+
    '<p>'+[profile.age===null?'':profile.age+'歳',escaped(profile.prefecture),profile.age_verified?'年齢確認済み':'',
      profile.identity_verified?'本人確認済み':''].filter(Boolean).join(' · ')+'</p>'+
    (profile.bio?'<p class="profile-bio">'+escaped(profile.bio)+'</p>':'')+
    (facts.length || initial.length || shared.length?'<dl class="auth-methods">'+[...facts,...initial,...shared].join('')+'</dl>':'')
}

