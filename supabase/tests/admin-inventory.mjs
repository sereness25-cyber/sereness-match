import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../../',import.meta.url))
const read=file=>readFileSync(root+file,'utf8').replaceAll('\r\n','\n')
const sorted=items=>[...new Set(items)].sort()
const json=value=>JSON.stringify(value,null,2)+'\n'
const modes={
  review:['POST','server/verification.mjs'],
  legacy:['POST','server/verification.mjs'],
  photo:['POST','server/profile-photos.mjs'],
}
const states=['normal','identity_pending','reviewed','approved','executing','retry_pending','reenroll','completed','denied','cancelled','expired']
const denyStates=['identity_pending','reviewed','approved','executing','retry_pending','reenroll']
const identities=['authorized','anonymous','member','no_permission','unassigned','stopped_admin','no_mfa',
  'insufficient_aal','revoked_session','old_jwt','old_refresh','other_device','recovery_token_only']
const tokenConditions=['valid','absent','before_expiry','at_expiry','after_expiry','consumed','revoked','wrong_admin','wrong_case',
  'wrong_session','wrong_action','wrong_stage','modified','after_cancel','after_deny','after_completion','after_reactivation']
const photoOperations=['evidence-read','report']

function source(){
  const functions={},relations={},policies={},buckets={},http={},rpcCalls={}
  const register=(map,id,file,line)=>{(map[id]??=[]).push({file,line})}
  const scan=(file,pattern,map,identify)=>{
    const content=read(file)
    for(const match of content.matchAll(pattern))
      register(map,identify(match),file,content.slice(0,match.index).split('\n').length)
  }
  for(const name of readdirSync(root+'supabase/migrations').filter(n=>n.endsWith('.sql')).sort()){
    const file='supabase/migrations/'+name
    scan(file,/\bcreate\s+(?:or\s+replace\s+)?function\s+((?:public|member_private)\.\w+)\s*\(/gi,functions,m=>m[1])
    scan(file,/\bcreate\s+(?:or\s+replace\s+)?(?:table|(?:materialized\s+)?view)\s+(?:if\s+not\s+exists\s+)?((?:public|member_private)\.\w+)\b/gi,relations,m=>m[1])
    scan(file,/\bcreate policy\s+(\w+)\s+on\s+((?:public|member_private|storage)\.\w+)/gi,policies,m=>m[2]+'.'+m[1])
    scan(file,/insert into storage\.buckets\s*\([^;]*?\)\s*values\s*\(\s*'([^']+)'/gi,buckets,m=>m[1])
  }
  const file=modes.review[1]
  const routes=read(file)
  for(const [name,mode] of [['workspaceActions','review'],['actions','legacy']]){
    const pattern=new RegExp('const '+name+' = new Set\\(\\[([^\\]]+)\\]\\)')
    const found=routes.match(pattern)
    assert.ok(found,name)
    for(const m of found[1].matchAll(/'([^']+)'/g))
      register(http,mode+':POST:/api/verification/'+m[1],file,routes.slice(0,found.index).split('\n').length)
  }
  for(const name of ['assign','audit','delete','submit'])
    register(http,'review:POST:/api/verification/'+name,file,1)
  register(http,'legacy:POST:/api/verification/submit',file,1)
  for(const operation of photoOperations)
    register(http,'photo:POST:/api/profile-photos?'+operation,modes.photo[1],1)
  for(const dir of ['admin','server']){
    for(const name of readdirSync(root+dir).filter(n=>/\.(ts|mjs)$/.test(n)).sort())
      scan(dir+'/'+name,/\.rpc\(\s*['"]([a-z0-9_]+)['"]/g,rpcCalls,m=>m[1])
  }
  return {functions,relations,policies,buckets,http,rpcCalls}
}

const retired={
 'member_private.complete_onboarding':'public.complete_onboarding',
 'public.admin_mfa_session_ready_before_recovery':'public.admin_mfa_session_ready',
 'member_private.require_recent_totp_before_recovery':'member_private.require_recent_totp',
 'member_private.admin_mfa_recovery_status':'public.admin_mfa_recovery_status',
}
const sensitive=/^(admin_|.*verification|.*report|.*evidence|.*safety|.*attachment|.*inquir|.*signal|.*orphan)/
const protectedHttp=/:(?:POST):\/api\/verification\/(?!submit$|status$|attachment-upload$)/
const stages={write:'A1-①-b',boundary:'A1-①-c',browser:'A1-①-d',regression:'A1-①-e'}
function generate(inventory){
  const routes=Object.keys(inventory.http).filter(id=>protectedHttp.test(id)||id.endsWith('?evidence-read')).sort()
  const candidates=Object.keys(inventory.functions).filter(id=>id.startsWith('public.')&&sensitive.test(id.split('.')[1])).sort()
  const cases=[]
  for(const route of [...routes,...candidates]){
    for(const state of ['normal',...denyStates]){
      const expected=state==='normal'?'authorized_control':'requires_route_classification'
      cases.push({id:route+'@'+state,route,state,identity:'authorized',expected,
        implementation:'unmapped',execution:'evidence_unmapped',acceptance:'unassessed',stage:stages.boundary})
    }
  }
  for(const action of ['request','recovery_navigation','direct_url','other_tab','reload','stale_view','back','revoked','restored','cache'])
    cases.push({id:'browser:'+action,route:null,state:'normal',identity:'authorized',expected:'requires_scenario_review',
      implementation:'unmapped',execution:'evidence_unmapped',acceptance:'unassessed',stage:stages.browser})
  return {states,identities,tokenConditions,candidateRoutes:[...routes,...candidates],cases,
    totals:{candidateCases:cases.length,notClassified:cases.length}}
}

function compareCatalog(inventory,catalog){
  const missing=[]
  for(const [key,rows] of [['functions',catalog.functions],['relations',catalog.relations]]){
    for(const row of rows??[]){
      const id=row.schema+'.'+row.name
      if(!inventory[key][retired[id]??id])missing.push(id+(row.arguments==null?'':'('+row.arguments+')'))
    }
  }
  for(const bucket of catalog.buckets??[])if(!inventory.buckets[bucket.id])missing.push('bucket:'+bucket.id)
  assert.deepEqual(missing,[],'live catalog objects without a migration source')
}

const inventory=source()
const matrix=generate(inventory)
assert.deepEqual(generate(source()),matrix,'reproducible case generation')
assert.equal(new Set(matrix.cases.map(item=>item.id)).size,matrix.cases.length)
const lock='supabase/tests/admin-inventory-source.json'
if(process.argv.includes('--write-source'))writeFileSync(root+lock,json(inventory))
assert.deepEqual(inventory,JSON.parse(read(lock)),'source inventory drift; classify changes before refreshing the snapshot')
const markdown='# A1-①-a 経路棚卸し集計\n\n'+
  Object.entries(inventory).map(([name,entries])=>'- '+name+' '+Object.keys(entries).length+'件').join('\n')+
  '\n- 試験候補 '+matrix.totals.candidateCases+'件\n\n候補は経路の操作別条件・既存証跡との照合が必要。必須試験総数には含めない。\n'
if(process.argv.includes('--write-source'))writeFileSync(root+'docs/ADMIN_INVENTORY_SUMMARY.md',markdown)
assert.equal(read('docs/ADMIN_INVENTORY_SUMMARY.md'),markdown,'summary drift')
if(process.env.LOCAL_DB_URL){
  const db=new URL(process.env.LOCAL_DB_URL)
  assert.equal(db.host,'127.0.0.1:54322','isolated database required')
  const query=sql=>JSON.parse(execFileSync('psql',[db.toString(),'-X','-qAt','-v','ON_ERROR_STOP=1'],
    {input:sql,encoding:'utf8'}))
  const catalogSql=read('supabase/tests/admin-inventory.sql')
  const catalog=query(catalogSql)
  compareCatalog(inventory,catalog)
  const extra=query('begin; create function public.a1_unknown_fixture() returns integer language sql as $$ select 1 $$;\n'+
    catalogSql+'\nrollback;')
  assert.throws(()=>compareCatalog(inventory,extra),/without a migration source/)
  assert.deepEqual(query(catalogSql),catalog,'catalog stable after negative fixture rollback')
  const result=root+'admin-inventory-results/'
  mkdirSync(result,{recursive:true})
  for(const [name,data] of Object.entries({inventory,catalog,matrix}))writeFileSync(result+name+'.json',json(data))
}
console.log('A1-01 inventory: stable source snapshot and '+matrix.totals.candidateCases+' case candidates')
