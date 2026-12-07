import {buildDefinitionReview,checkDefinitionReviewFailures} from './admin-inventory-definition-review.mjs'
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

function source(readSource=read){
  const functions={},relations={},policies={},buckets={},http={},rpcCalls={},dispatchConditions={},serviceCalls={},workspaceExceptions={}
  const register=(map,id,file,line)=>{(map[id]??=[]).push({file,line})}
  const scan=(file,pattern,map,identify)=>{
    const content=readSource(file)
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
  const routes=readSource(file)
  for(const [name,mode] of [['workspaceActions','review'],['actions','legacy']]){
    const pattern=new RegExp('const '+name+' = new Set\\(\\[([^\\]]+)\\]\\)')
    const found=routes.match(pattern)
    assert.ok(found,name)
    for(const m of found[1].matchAll(/'([^']+)'/g))
      register(http,mode+':POST:/api/verification/'+m[1],file,routes.slice(0,found.index).split('\n').length)
  }
  // The compatibility endpoint and workspace share a handler but have different dispatch modes.
  scan(file, /\baction\s*===\s*(['"])([a-z-]+)\1/g, dispatchConditions, m=>m[2])
  scan(file, /workspaceActions\.has\(action\)\s*\|\|\s*\[([^\]]+)\]\.includes\(action\)/g,
    workspaceExceptions, m=>m[1])
  for(const [list, locations] of Object.entries(workspaceExceptions)){
    for(const m of list.matchAll(/'([a-z-]+)'/g))
      for(const {line} of locations) register(http,'review:POST:/api/verification/'+m[1],file,line)
  }
  assert.ok(dispatchConditions.submit,'shared verification submit dispatch')
  for(const {line} of dispatchConditions.submit){
    register(http,'review:POST:/api/verification/submit',file,line)
    register(http,'legacy:POST:/api/verification/submit',file,line)
  }
  const photoFile=modes.photo[1]
  scan(photoFile, /request\.method\s*===\s*'([A-Z]+)'[^\n]*?searchParams\.has\('([a-z-]+)'\)/g,
    http,m=>'photo:'+m[1]+':/api/profile-photos?'+m[2])
  scan(photoFile, /request\.method\s*===\s*'(GET|DELETE|PUT)'/g,http,m=>'photo:'+m[1]+':/api/profile-photos')
  scan(photoFile, /request\.method\s*!==\s*'POST'/g,http,()=> 'photo:POST:/api/profile-photos')
  for (const serverFile of [file,photoFile]){
    scan(serverFile, /\bserver\.rpc\(\s*['"]([a-z0-9_]+)['"]/g,serviceCalls,m=>m[1])
  }
  for(const dir of ['admin','server']){
    for(const name of readdirSync(root+dir).filter(n=>/\.(ts|mjs)$/.test(n)).sort())
      scan(dir+'/'+name,/\.rpc\(\s*['"]([a-z0-9_]+)['"]/g,rpcCalls,m=>m[1])
  }
  return {functions,relations,policies,buckets,http,rpcCalls,dispatchConditions,serviceCalls}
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
const verifiedReads=new Set(['list_report_cases','list_safety_signals','list_signal_reviews','list_safety_appeals',
  'list_safety_audit','list_support_inquiries','list_safety_orphans'])
const history={commit:'05aea20b2fee5f820fb23128acfe8fbee2ec787b',file:'supabase/tests/admin-mfa-recovery-integration.mjs',
  url:'https://github.com/sereness25-cyber/sereness-match/actions/runs/47521590569/job/145678937696'}
const identityPendingEvidence = {
  workspace: ['queue','reviewers','detail','view','assign','unassign','decision','audit','delete'],
  legacy: ['list','sign','decide','resubmit','audit','delete'],
  rest: ['verification_documents','report_evidence','audit_logs'],
  storage: ['verification-documents','report-photo-evidence','safety-case-attachments'],
}

function existingEvidence() {
  const suite = read(history.file)
  const reports = []
  for (const [category, entries] of Object.entries(identityPendingEvidence)) {
    for (const name of entries) {
      assert.ok(suite.includes("'" + name + "'"), 'missing existing fixture: ' + name)
      const route = category === 'rest' ? 'rest:public.' + name + ':SELECT' :
        category === 'storage' ? 'storage:' + name + ':download' :
        (category === 'workspace' ? 'review' : 'legacy') + ':POST:/api/verification/' + name
      const assertion = category === 'rest' ? 'PostgREST returned an error' :
        category === 'storage' ? 'download returned an error and null data; service control read 3 bytes' :
        'handler returned 403'
      reports.push({route, state:'identity_pending', assertion, history, acceptance:'unassessed'})
    }
  }
  return reports
}
function generate(inventory,catalog){
  const routes=Object.keys(inventory.http).filter(id=>protectedHttp.test(id)||id.endsWith('?evidence-read')).sort()
  const candidates=catalog
    ? catalog.functions.filter(row=>row.schema==='public'&&sensitive.test(row.name))
      .map(row=>row.schema+'.'+row.name+'('+row.arguments+')').sort()
    : Object.keys(inventory.functions).filter(id=>id.startsWith('public.')&&sensitive.test(id.split('.')[1])).sort()
  const cases=[]
  for(const route of [...routes,...candidates]){
    for(const state of ['normal',...denyStates]){
      const mapped=verifiedReads.has(route.replace(/^public\./,'').split('(')[0])&&state!=='retry_pending'
      const expected=state==='normal'?'authorized_control':mapped?'no_data':'requires_route_classification'
      cases.push({id:route+'@'+state,route,state,identity:'authorized',expected,
        implementation:mapped?'implemented':'unmapped',execution:mapped?'previous_commit_pass':'evidence_unmapped',
        evidence:mapped?history:null,acceptance:'unassessed',stage:stages.boundary})
    }
  }
  for(const action of ['request','recovery_navigation','direct_url','other_tab','reload','stale_view','back','revoked','restored','cache'])
    cases.push({id:'browser:'+action,route:null,state:'normal',identity:'authorized',expected:'requires_scenario_review',
      implementation:'unmapped',execution:'evidence_unmapped',acceptance:'unassessed',stage:stages.browser})
  return {states,identities,tokenConditions,candidateRoutes:[...routes,...candidates],cases,existingEvidence:existingEvidence(),
    totals:{candidateCases:cases.length,unmappedCases:cases.filter(item=>item.execution==='evidence_unmapped').length,
      previousCommitCases:cases.filter(item=>item.execution==='previous_commit_pass').length}}
}


const legacyMfa = {
  route:'public.admin_mfa_session_ready_before_recovery()',
  caller:'public.admin_mfa_session_ready()',
  source:'supabase/migrations/20261205070000_admin_mfa_recovery.sql',
}

function reconcileCandidates(sourceMatrix, liveMatrix, catalog, exposedSchemas) {
  const sourceRoutes = new Set(sourceMatrix.candidateRoutes)
  const matches = new Map()
  for (const route of liveMatrix.candidateRoutes) {
    const name = route.startsWith('public.') ? route.split('(')[0] : route
    if (!sourceRoutes.has(name)) continue
    assert.ok(!matches.has(name), 'ambiguous source route signatures: ' + name)
    matches.set(name, route)
  }

  const liveCases = new Map(liveMatrix.cases.map(item => [item.id, item]))
  const paired = sourceMatrix.cases.map(item => {
    const liveId = item.route === null ? item.id : matches.get(item.route) + '@' + item.state
    const live = liveCases.get(liveId)
    assert.ok(live, 'missing live counterpart: ' + item.id)
    assert.deepEqual({...live,id:item.id,route:item.route},item,'candidate definition drift: '+item.id)
    liveCases.delete(liveId)
    return {sourceId:item.id,liveId}
  })

  const expected = ['normal',...denyStates].map(state=>legacyMfa.route+'@'+state).sort()
  assert.deepEqual([...liveCases.keys()].sort(), expected, 'unclassified live-only candidates')
  const legacy = catalog.functions.find(row=>row.schema+'.'+row.name+'('+row.arguments+')'===legacyMfa.route)
  assert.ok(legacy?.definer && legacy.anon===false && legacy.authenticated===false && legacy.service_role===false,
    'legacy MFA client execution or definer attributes drifted')
  const migration = read(legacyMfa.source)
  const revocation = 'revoke all on function '+legacyMfa.route+' from public,anon,authenticated,service_role;'
  const wrapper = 'select not member_private.recovery_blocks_admin(auth.uid()) and '+legacyMfa.route
  assert.ok(migration.includes(revocation) && migration.includes(wrapper),'legacy MFA source boundary drifted')
  return {
    paired,
    liveOnly: [...liveCases.values()].map(item=>({
      id:item.id, state:item.state, classification:'internal_privileged',
      directClientExecution:false, exposedSchema:exposedSchemas.includes(legacy.schema),
      function:legacy, caller:legacyMfa.caller, source:legacyMfa.source,
      revokeLine:migration.slice(0,migration.indexOf(revocation)).split('\n').length,
      callerLine:migration.slice(0,migration.indexOf(wrapper)).split('\n').length,
      requiredCoverage:['direct_execution_denial','wrapper_recovery_state_isolation'],
    })),
    totals:{source:sourceMatrix.cases.length,live:liveMatrix.cases.length,paired:paired.length,
      liveOnly:liveCases.size},
  }
}
const restReadPolicyGroups = [
  ['member_own_read', {
    account_private:['private_read_own'], accounts:['accounts_read_own'], blocks:['blocks_owner_read'],
    entitlements:['entitlements_read_own'], reports:['reports_owner_read'], skips:['skips_owner_read'],
    verification_requests:['verification_read_own'],
  }],
  ['member_participant_read', {
    conversation_members:['conversation_members_party_read'], conversations:['conversations_party_read'],
    likes:['likes_party_read'], matches:['matches_party_read'], messages:['messages_party_read'],
  }],
  ['member_visibility_read', {profiles:['profiles_active_session','profiles_read']}],
  ['administrator_own_assignment_read', {admins:['admin_assignment_current_session','admin_read_own_assignment']}],
]

function reviewRestRead(relation, operation, policies) {
  if (relation.schema !== 'public' || operation !== 'SELECT' || !relation.relrowsecurity) return null
  for (const [classification, tables] of restReadPolicyGroups) {
    const policyNames = tables[relation.name]
    if (!policyNames) continue
    assert.deepEqual(sorted(policies.map(policy=>policy.policyname)),sorted(policyNames),
      'REST policy set changed: '+relation.name)
    assert.ok(policies.every(policy=>policy.qual && policy.roles.includes('authenticated')),
      'REST policy predicates or role changed: '+relation.name)
    return {
      classification,
      authorization: classification === 'administrator_own_assignment_read'
        ? {actor:'active administrator reading own assignment', liveSession:true, mfaReadiness:true,
          recoveryGate:'admin_mfa_session_ready', requiresAcceptanceCases:true}
        : {actor:'member under row policy', administratorPrivilege:false},
      evidence:'PostgreSQL RLS policy predicates and role grants',
    }
  }
  return null
}
function classifyDataRoutes(catalog, exposedSchemas) {
  const rest = catalog.relations.flatMap(relation => {
    const target = relation.schema + '.' + relation.name
    const schema = catalog.schemas.find(item => item.name === relation.schema)
    assert.ok(schema, 'missing REST schema evidence: ' + target)
    const policies = (catalog.policies ?? []).filter(policy =>
      policy.schemaname === relation.schema && policy.tablename === relation.name)
    return ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'UPSERT'].map(operation => {
      const requirements = operation === 'UPSERT' ? ['INSERT', 'UPDATE'] : [operation]
      const policyCommands = operation === 'UPSERT' ? ['INSERT', 'UPDATE', 'SELECT'] : [operation, 'SELECT']
      const exposed = exposedSchemas.includes(relation.schema)
      const grants = Object.fromEntries(['anon', 'authenticated'].map(role => [role,
        requirements.every(cmd => relation.operations[cmd][role] ||
          relation.operations[cmd][role + '_columns'] === true),
      ]))
      const canReach = ['anon','authenticated'].some(role=>schema[role+'_usage'] && grants[role])
      const candidates = policies.filter(policy=>policy.cmd==='ALL' || policyCommands.includes(policy.cmd))
      const classification = !exposed ? {classification:'internal_schema'} :
        !canReach ? {classification:'no_client_grant'} :
          reviewRestRead(relation,operation,candidates) ?? {classification:'policy_review_required'}
      return {
        id: 'rest:' + target + ':' + operation, target, operation, exposed, grants,
        roleEvidence: Object.fromEntries(['anon', 'authenticated'].map(role => [role, {
          schemaUsage: schema[role + '_usage'],
          requiredPrivileges: requirements.map(command => ({
            command,
            relationGrant: relation.operations[command][role],
            anyColumnGrant: relation.operations[command][role + '_columns'] ?? null,
          })),
          membership: (catalog.role_members ?? []).filter(item => item.member === role || item.role === role),
        }])),
        relationKind: relation.relkind,
        relationAcl: relation.acl,
        columnAcls: relation.columns,
        rls: relation.relrowsecurity, forcedRls: relation.relforcerowsecurity,
        policies: policies.filter(policy => policy.cmd === 'ALL' || policyCommands.includes(policy.cmd)),
        ...classification,
      }
    })
  })
  return rest
}


const storageHandlers = {
  'profile-photos': ['server/profile-photos.mjs', ['download', 'upload', 'remove']],
  'verification-documents': ['server/verification.mjs', ['download', 'upload', 'remove', 'createSignedUrl']],
  'report-photo-evidence': ['server/profile-photos.mjs', ['download', 'upload', 'remove']],
  'safety-case-attachments': ['server/verification.mjs', ['download', 'upload', 'remove']],
}
const storageOperations = {
  listBuckets: ['buckets', ['SELECT']],
  list: ['objects', ['SELECT']],
  download: ['objects', ['SELECT']],
  upload: ['objects', ['INSERT']],
  update: ['objects', ['SELECT', 'UPDATE']],
  upsert: ['objects', ['SELECT', 'INSERT', 'UPDATE']],
  move: ['objects', ['SELECT', 'UPDATE']],
  copy: ['objects', ['SELECT', 'INSERT']],
  remove: ['objects', ['SELECT', 'DELETE']],
  createSignedUrl: ['objects', ['SELECT']],
}

const storageExclusions = {
  'verification-documents': {objects:'verification_objects_deny',buckets:'verification_bucket_deny'},
  'report-photo-evidence': {objects:'report_photo_evidence_private'},
  'safety-case-attachments': {objects:'safety_case_attachments_deny'},
}

const storageMutationChecks = {
  upload:['new_object_absent'],
  update:['original_hash_unchanged','metadata_unchanged'],
  upsert:['new_object_absent_or_original_hash_unchanged','metadata_unchanged'],
  move:['source_present','destination_unchanged'],
  copy:['source_unchanged','destination_unchanged'],
  remove:['source_present','original_hash_unchanged'],
}

const storageServerControls = {
  'profile-photos': {
    download:[['member_photo_download',["call('download'"]],['report_source_copy',["rpc('begin_photo_report'"]]],
    upload:[['member_photo_upload',["call('reserve'","call('finalize'"]]],
    remove:[['member_photo_removal',["call('retire'","call('cleanup'"]]],
  },
  'verification-documents': {
    download:[['workspace_document_view',["authorizeDocument('verification.view')","rpc('check_verification_view'"]]],
    upload:[['member_document_submission',["storage.upload(reserved.path"]]],
    remove:[['workspace_document_delete',["authorizeDocument('verification.delete')","call('delete_result'"]],
      ['legacy_document_delete',["requireData(await call('delete'"]],
      ['member_document_cleanup',["call('cancel'","call('cancel_done'"]]],
    createSignedUrl:[['legacy_document_sign',["call('authorize_sign'","call('sign_result'"]]],
  },
  'report-photo-evidence': {
    download:[['administrator_evidence_download',["rpc('authorize_photo_evidence'","rpc('admin_mfa_session_ready'"]],
      ['report_destination_integrity',["rpc('claim_photo_evidence'","rpc('finish_photo_evidence'"]]],
    upload:[['report_destination_creation',["rpc('claim_photo_evidence'","rpc('finish_photo_evidence'"]]],
    remove:[['orphan_recovery',["rpc('claim_safety_orphan'","rpc('finish_safety_orphan'"]]],
  },
  'safety-case-attachments': {
    download:[['administrator_attachment_read',['authorize_attachment_read','complete_attachment_read']],
      ['member_attachment_read',['read_my_safety_attachment']],['duplicate_upload_check',['attachments.download(id)']]],
    upload:[['member_case_attachment_upload',["rpc('prepare_safety_attachment'","rpc('finish_safety_attachment'"]]],
    remove:[['orphan_recovery',["rpc('claim_safety_orphan'","rpc('finish_safety_orphan'"]]],
  },
}


const storageServerScenarios = {
  member_photo_download:['photo:GET:/api/profile-photos','member','visible_photo',['profile_photo_action:download'],['photo_bytes']],
  report_source_copy:['photo:POST:/api/profile-photos?report','member','reportable_photo',['begin_photo_report','claim_photo_evidence','finish_photo_evidence'],['source_hash_preserved','evidence_hash_matches']],
  member_photo_upload:['photo:POST:/api/profile-photos','member','own_profile',['profile_photo_action:reserve','profile_photo_action:finalize'],['new_photo','ready_reference','reclaimable_failed_upload']],
  member_photo_removal:['photo:DELETE:/api/profile-photos','member','own_photo',['profile_photo_action:retire','profile_photo_action:cleanup'],['photo_retired','removed_or_tracked_for_cleanup']],
  workspace_document_view:['review:POST:/api/verification/view','administrator','assigned_ready_document_with_verification_view_intent',['consume_verification_step_up','verification_action:authorize_sign','check_verification_view','verification_workspace:read_result'],['document_bytes','read_audit','intent_consumed']],
  member_document_submission:['review:POST:/api/verification/submit','member','own_eligible_request',['verification_workspace:status','verification_action:check_upload','verification_action:reserve','verification_action:finalize'],['new_document','ready_reference']],
  member_document_cleanup:['review:POST:/api/verification/submit','member','own_failed_reservation',['verification_action:cancel','verification_action:cancel_done'],['ready_document_preserved','abandoned_object_removed_or_tracked','other_member_object_unchanged','other_application_object_unchanged','reference_matches_object','failed_cleanup_keeps_reservation']],
  workspace_document_delete:['review:POST:/api/verification/delete','administrator','document_delete_permission_and_verification_delete_intent',['consume_verification_step_up','verification_action:delete','verification_action:delete_result'],['object_removed','document_state_updated','delete_audit','intent_consumed']],
  legacy_document_delete:['legacy:POST:/api/verification/delete','administrator','legacy_document_delete_permission',['verification_action:delete','verification_action:delete_result'],['object_removed','document_state_updated','delete_audit']],
  legacy_document_sign:['legacy:POST:/api/verification/sign','administrator','assigned_ready_document',['verification_action:authorize_sign','verification_action:sign_result'],['new_expiring_url','sign_audit']],
  administrator_evidence_download:['photo:POST:/api/profile-photos?evidence-read','administrator','assigned_ready_report_with_evidence_permission',['authorize_photo_evidence','admin_mfa_session_ready'],['evidence_hash_matches','read_audit']],
  report_destination_integrity:['photo:POST:/api/profile-photos?report','member','report_reservation_and_current_lease',['begin_photo_report','claim_photo_evidence','finish_photo_evidence'],['evidence_hash_matches','ready_reference']],
  report_destination_creation:['photo:POST:/api/profile-photos?report','member','report_reservation_and_current_lease',['begin_photo_report','claim_photo_evidence','finish_photo_evidence'],['new_evidence','evidence_hash_matches','ready_reference']],
  orphan_recovery:['review:POST:/api/verification/orphan-recover','administrator','unreferenced_object_and_storage_orphan_recover_intent',['claim_safety_orphan','finish_safety_orphan'],['object_removed','processing_state_finalized','claim_and_result_audit','intent_consumed']],
  administrator_attachment_read:['review:POST:/api/verification/attachment-read','administrator','assigned_ready_attachment_with_attachment_read_intent',['authorize_attachment_read','complete_attachment_read','record_safety_attachment_download'],['attachment_hash_matches','read_audit','intent_consumed']],
  member_attachment_read:['review:POST:/api/verification/attachment-read','member','own_ready_attachment',['read_my_safety_attachment'],['attachment_hash_matches']],
  duplicate_upload_check:['review:POST:/api/verification/attachment-upload','member','authorized_duplicate_attachment_reservation',['prepare_safety_attachment','finish_safety_attachment'],['single_object','stored_hash_matches','ready_reference']],
  member_case_attachment_upload:['review:POST:/api/verification/attachment-upload','member','own_eligible_case_or_reply',['prepare_safety_attachment','finish_safety_attachment'],['new_attachment','ready_reference','stored_hash_matches']],
}

function storageServerContract(use,bucket,operation) {
  const scenario=storageServerScenarios[use]
  assert.ok(scenario,'Storage server acceptance scenario missing: '+use)
  const [http,actor,fixture,rpcs,successChecks]=scenario
  const mutation=Boolean(storageMutationChecks[operation])
  // Each test ID identifies the HTTP request; several Storage uses can assert effects on that request.
  const scenarioId=http+'@'+use.replace(/^report_(source_copy|destination_integrity|destination_creation)$/,'member_photo_report')
  const stage=mutation||scenarioId.endsWith('@member_photo_report')?stages.write:stages.boundary
  const denialChecks=['no_protected_bytes','no_signed_url',...(storageMutationChecks[operation]??[])]
  if(mutation) denialChecks.push('no_unauthorized_reference_change')
  const conditions=['no_current_session',actor==='administrator'?'missing_operation_permission':'actor_fixture_unauthorized']
  if(actor==='administrator') conditions.push('recovery_blocks_administration','mfa_not_ready')
  if(fixture.includes('assigned_')) conditions.push('not_assigned')
  if(fixture.includes('_intent')) conditions.push('invalid_or_expired_intent')
  return {
    id:'storage:server:'+bucket+':'+operation+':'+use,http,actor,fixture,rpcs,successChecks,
    currentSessionRequired:true,
    cases:[{id:scenarioId+':control',expected:'allow',stage},
      ...conditions.map(condition=>({
        id:scenarioId+':'+condition,condition,expected:'deny',control:scenarioId+':control',
        stage,checks:denialChecks,
      }))],
    execution:'evidence_unmapped',acceptance:'unassessed',
  }
}


function storageServerEvidence(bucket,operation,source) {
  const entries=storageServerControls[bucket][operation]
  assert.ok(entries?.length,'Storage service operation has no recorded controls: '+bucket+':'+operation)
  const contents=read(source)
  return entries.map(([use,markers])=>({
    use,
    ...storageServerContract(use,bucket,operation),
    controls:markers.map(marker=>{
      const offset=contents.indexOf(marker)
      assert.ok(offset>=0,'Storage handler control changed: '+source+' '+marker)
      return {marker,line:contents.slice(0,offset).split('\n').length}
    }),
    verification:'source_reference_only',
  }))
}

function storageDirectRule(bucket, table, policies) {
  const name = storageExclusions[bucket]?.[table]
  if (!name) {
    return policies.some(item=>item.permissive==='PERMISSIVE')
      ? {classification:'policy_review_required'}
      : {classification:'direct_client_denial',policy:'RLS default denial without a permissive policy'}
  }
  const policy = policies.find(item=>item.policyname===name)
  assert.ok(policy?.cmd==='ALL' && policy.permissive==='RESTRICTIVE' &&
    ['anon','authenticated'].every(role=>policy.roles.includes(role)),
    'Storage restrictive policy drift: '+name)
  const column = table==='buckets' ? 'id' : 'bucket_id'
  const exclusion = '('+column+" <> '"+bucket+"'::text)"
  assert.equal(policy.qual,exclusion,'Storage USING predicate drift: '+name)
  assert.equal(policy.with_check,exclusion,'Storage CHECK predicate drift: '+name)
  return {classification:'direct_client_denial',policy:name}
}

function classifyStorageRoutes(catalog) {
  return catalog.buckets.flatMap(bucket => {
    const handler = storageHandlers[bucket.id]
    assert.ok(handler, 'storage handler review missing for ' + bucket.id)
    assert.equal(bucket.public,false,'Storage bucket exposure drift: '+bucket.id)
    return Object.entries(storageOperations).map(([operation, [table, commands]]) => {
      const id = 'storage:'+bucket.id+':'+operation
      const candidatePolicies=(catalog.policies ?? []).filter(policy=>
        policy.schemaname==='storage' && policy.tablename===table &&
        (policy.cmd==='ALL' || commands.includes(policy.cmd)))
      assert.equal(catalog.storage_rls[table],true,'Storage RLS disabled: '+table)
      const direct=storageDirectRule(bucket.id,table,candidatePolicies)
      const server=handler[1].includes(operation) ? {
        source: operation === 'remove' && ['report-photo-evidence', 'safety-case-attachments'].includes(bucket.id)
          ? 'server/verification.mjs' : handler[0],
        credential:'service_role',
      } : null
      if (server) server.uses=storageServerEvidence(bucket.id,operation,server.source)
      const denialChecks=['no_protected_data',...(storageMutationChecks[operation] ?? []),
        ...(operation==='createSignedUrl' ? ['no_new_signed_url'] : [])]
      const requiredCases=direct.classification==='direct_client_denial' ? ['anon','authenticated'].map(role=>({
        id:id+'@direct_client_denial:'+role, role, stage:storageMutationChecks[operation] ? stages.write : stages.boundary,
        expected:'deny', checks:denialChecks, acceptance:'unassessed',
        control:table==='buckets' ? 'fixture bucket exists in catalog' : 'service fixture can read the existing object',
        existingEvidence:role==='authenticated' && operation==='download'
          ? existingEvidence().filter(item=>item.route===id) : [],
      })) : []
      const signedUrlBoundary=bucket.id==='verification-documents' && operation==='createSignedUrl'
        ? ['new_issuance_during_recovery','issued_before_recovery','immediately_before_expiry',
          'at_expiry','after_expiry'].map(boundary=>({
          id:id+'@legacy:'+boundary,boundary,stage:stages.boundary,acceptance:'unassessed',
          expected:boundary==='new_issuance_during_recovery' || boundary==='after_expiry' ? 'deny' : 'requires_boundary_evidence',
          checks:boundary==='new_issuance_during_recovery' ? ['no_new_signed_url'] : ['observe_access_without_issuing_new_url'],
        })) : []
      return {id,bucket:bucket.id,operation,publicBucket:bucket.public,candidatePolicies,server,direct,requiredCases,signedUrlBoundary}
    })
  })
}

function storageServerCaseIndex(storage,inventory) {
  const cases=new Map()
  const uses=storage.flatMap(route=>route.server?.uses??[])
  assert.equal(new Set(uses.map(use=>use.id)).size,uses.length,'duplicate Storage service use ID')
  for (const use of uses) {
    assert.ok(inventory.http[use.http],'Storage use references an unknown HTTP route: '+use.http)
    for (const {checks,...definition} of use.cases) {
      const existing=cases.get(definition.id)
      const assertion={use:use.id,checks:checks??use.successChecks}
      if (existing) {
        assert.deepEqual(existing.definition,definition,'conflicting shared Storage test: '+definition.id)
        existing.assertions.push(assertion)
      } else cases.set(definition.id,{definition,assertions:[assertion],acceptance:'unassessed'})
    }
  }
  for(const {definition} of cases.values()){
    if(definition.control) assert.equal(cases.get(definition.control)?.definition.expected,'allow',
      'missing Storage positive control: '+definition.id)
  }
  return [...cases.values()]
}


const storageEvidenceSource = {
  photo:'supabase/tests/integration.mjs',
  member:'supabase/tests/member-features-integration.mjs',
  document:'supabase/tests/verification-integration.mjs',
}
const storageEvidenceAssertions = [
  ['photo:POST:/api/profile-photos?evidence-read@administrator_evidence_download:control','photo',
    "assert.deepEqual(Buffer.from(await evidence.arrayBuffer()),preserved.bytes)",'returned_bytes_match_preserved_bytes'],
  ['photo:POST:/api/profile-photos?evidence-read@administrator_evidence_download:recovery_blocks_administration','photo',
    "assert.match(denied.headers.get('content-type'),/^application\\/json/)",'recovery_rejection_returns_json'],
  ['review:POST:/api/verification/attachment-read@administrator_attachment_read:control','member',
    'assert.deepEqual(storedAttachmentBytes,Buffer.from(await memberImage.arrayBuffer()))','administrator_bytes_match_member_bytes'],
  ['review:POST:/api/verification/attachment-read@administrator_attachment_read:control','member',
    "request_key=\"+id(downloadIntent)),'1')",'attachment_read_audit_once'],
  ['review:POST:/api/verification/attachment-read@administrator_attachment_read:recovery_blocks_administration','member',
    "Object.keys(await deniedImage.json()).sort(),['error','requestId']",'recovery_rejection_has_no_attachment_bytes'],
  ['review:POST:/api/verification/attachment-read@administrator_attachment_read:recovery_blocks_administration','member',
    "id(blockedAttachmentIntent)),'true')",'recovery_rejection_does_not_consume_intent'],
  ['review:POST:/api/verification/attachment-read@administrator_attachment_read:recovery_blocks_administration','member',
    "request_key=\"+id(blockedAttachmentIntent)),'0')",'recovery_rejection_has_no_success_audit'],
  ['review:POST:/api/verification/attachment-read@member_attachment_read:actor_fixture_unauthorized','member',
    "useAttachment(favoriteTarget,'attachment-read',{id:attachedId},{})).status,403",'other_member_receives_403'],
  ['review:POST:/api/verification/attachment-upload@duplicate_upload_check:control','member',
    'assert.equal((await duplicateAttachment.json()).id,attachedId)','duplicate_upload_reuses_attachment_id'],
  ['review:POST:/api/verification/orphan-recover@orphan_recovery:control','member',
    "select count(*) from storage.objects where id='+id(orphanId)),'0')",'photo_orphan_object_removed'],
  ['review:POST:/api/verification/view@workspace_document_view:control','document',
    "send(viewAuth.admin,'view'+documentQuery,{intent:viewAuth.intent})).status,200)",'valid_intent_returns_200'],
  ['review:POST:/api/verification/view@workspace_document_view:invalid_or_expired_intent','document',
    "'consumed approval cannot be reused'",'used_intent_receives_403'],
  ['legacy:POST:/api/verification/sign@legacy_document_sign:control','document',
    "expect(sign(reviewer), 200, 'assigned signing')",'assigned_reviewer_receives_url'],
  ['storage:verification-documents:createSignedUrl@legacy:after_expiry','document',
    "'expired signed URL'",'signed_url_denied_after_expiry'],
]



function adapterInventory(inventory,catalog,exposedSchemas) {
  const gate=read('server/verification.mjs').match(/actions\.has\(action\)\s*\|\|\s*\[([^\]]+)\]\.includes\(action\)/)
  assert.ok(gate,'verification common MFA gate not found')
  const additionalGateActions=[...gate[1].matchAll(/'([a-z-]+)'/g)].map(match=>match[1])
  const legacyActions=new Set(Object.keys(inventory.http).filter(id=>id.startsWith('legacy:')&&!id.endsWith('/submit'))
    .map(id=>id.split('/').at(-1)))
  const http=Object.entries(inventory.http).map(([id,locations])=>{
    const [mode,method,path]=id.split(':')
    const action=path.split('/').at(-1)
    const commonMfaGate=mode!=='photo' && (legacyActions.has(action)||additionalGateActions.includes(action))
    const boundary=commonMfaGate?'common_administrator_gate':
      path.endsWith('?evidence-read')?'post_fetch_administrator_gate':'operation_specific_review'
    return {id,mode,method,path,locations,legacy:mode==='legacy',boundary,currentSessionGate:true}
  })
  const service=Object.entries(inventory.serviceCalls).map(([name,callSites])=>{
    const signatures=catalog.functions.filter(row=>row.schema==='public'&&row.name===name)
    assert.ok(signatures.length,'missing service signature: '+name)
    return {name,callSites,signatures:signatures.map(row=>({
      id:row.schema+'.'+name+'('+row.arguments+')',
      exposedSchema:exposedSchemas.includes(row.schema),roles: {
        anonymous:row.anon,authenticated:row.authenticated,service:row.service_role,
      },acl:row.acl,settings:row.settings,definer:row.definer,
    })),authorizationPathReview:signatures.length===1?'call_site_review_required':'overload_resolution_required'}
  })
  return {http,service,commonHttpGateCount:http.filter(item=>item.boundary==='common_administrator_gate').length}
}


const writeRestOperations = new Set(['INSERT','UPDATE','DELETE','UPSERT'])
function restAcceptanceCases(routes) {
  return routes.flatMap(route=>{
    const cases=[]
    const stage=writeRestOperations.has(route.operation)?stages.write:stages.boundary
    const control=route.id+'@authorized_control'
    const add=(condition,expected,checks,needsControl=false)=>cases.push({
      id:route.id+'@'+condition, route:route.id,stage,condition,expected,checks,
      control:needsControl?control:null,
    })
    const denial=['no_restricted_rows',...(writeRestOperations.has(route.operation)
      ? ['target_rows_unchanged','related_rows_unchanged','no_unauthorized_audit_or_notification'] : [])]
    if (['internal_schema','no_client_grant'].includes(route.classification)) {
      const reason=route.classification==='internal_schema'?'schema_not_exposed':'client_grant_missing'
      for(const role of ['anon','authenticated']) add(reason+':'+role,'deny',denial)
    } else if (route.classification==='administrator_own_assignment_read') {
      add('authorized_control','allow',['only_own_active_assignment'])
      for(const condition of ['another_administrator','no_live_session','old_jwt','mfa_not_ready',
        'inactive_administrator','recovery_authorization_only',...denyStates])
        add(condition,'deny',denial,true)
    } else if (route.classification.startsWith('member_')) {
      add('authorized_control','allow',['only_policy_permitted_rows'])
      add('outside_row_policy','deny',denial,true)
      add('recovery_member_without_admin_privileges','allow',['only_policy_permitted_rows'],true)
    }
    return cases
  })
}


const reviewedReportRpc = {
  manage_report_case:['report_case','report_audit'],
  manage_signal_review:['signal_review','signal_audit'],
  issue_safety_penalty:['penalty','member_notice','penalty_audit'],
  revoke_safety_penalty:['penalty','revoke_audit'],
  correct_safety_penalty:['penalty','correction_audit','operation_intent'],
  review_safety_appeal:['appeal','appeal_audit'],
  inspect_photo_evidence_recovery:[],
  list_assigned_safety_attachments:[],
  claim_safety_orphan:['orphan_claim','storage_object','operation_intent','orphan_audit'],
  begin_safety_orphan_recovery:['operation_intent'],
}

function reportRpcDefinitions(matrix,inventory) {
  const gateFile='supabase/migrations/20261205090000_admin_recovery_access_gate.sql'
  const gate=read(gateFile)
  assert.ok(gate.includes('if member_private.recovery_blocks_admin(actor)'),'report authorization gate source changed')
  return matrix.cases.filter(item=>item.route?.startsWith('public.') &&
    Object.hasOwn(reviewedReportRpc,item.route.slice(7).split('(')[0])).map(item=>{
    const name=item.route.slice(7).split('(')[0]
    const effects=reviewedReportRpc[name]
    const locations=inventory.functions['public.'+name]
    const source=locations.at(-1)
    const body=read(source.file).split('\n').slice(source.line-1).join('\n').split(/\n\$\$;/)[0]
    assert.ok(body.includes('member_private.report_operator('),'reviewed RPC no longer calls report_operator: '+name)
    const allowed=item.state==='normal'
    return {
      id:item.id,route:item.route,stage:effects.length?stages.write:stages.boundary,condition:item.state,
      expected:allowed?'allow':'deny',control:allowed?null:item.route+'@normal',
      checks:allowed?['valid_assigned_fixture_and_operation_permission',...effects.map(effect=>'expected_'+effect)]:
        ['sqlstate_42501','no_privileged_data',...effects.map(effect=>'unchanged_'+effect)],
      prerequisites:['current_admin_session','valid_operation_input','required_permission','operation_specific_fixture',
        ...(allowed?['recovery_gate_open']:['blocking_recovery_state','otherwise_authorized'])],
      gateSource:[source,{file:gateFile,guard:'recovery_blocks_admin'}],
    }
  })
}



const reviewedMemberReads = {
  get_my_report_history:['settings_actor()','reporter_id=actor','own_report_history_only'],
  get_my_support_inquiries:['settings_actor()','i.owner_id=actor','own_inquiries_and_replies_only'],
  get_my_safety_notices:['settings_actor()','member_id=actor','own_member_visible_notices_only'],
  list_my_safety_attachments:['attachment_owner(','owner_id=actor','own_ready_attachment_metadata_only'],
  read_my_safety_attachment:['attachment_owner(','owner_id=auth.uid()','own_ready_attachment_integrity_metadata_only'],
  member_verification_badges:['read_member_profile(target) is not null','a.id=target','visible_target_badges_only'],
}

function memberReadDefinitions(matrix,inventory) {
  return matrix.cases.filter(item=>item.route?.startsWith('public.') &&
    Object.hasOwn(reviewedMemberReads,item.route.slice(7).split('(')[0])).map(item=>{
    const name=item.route.slice(7).split('(')[0]
    const [gate,predicate,projection]=reviewedMemberReads[name]
    const source=inventory.functions['public.'+name].at(-1)
    const body=read(source.file).split('\n').slice(source.line-1).join('\n').split(/\n\$\$;/)[0]
    assert.ok(body.includes(gate)&&body.includes(predicate),'reviewed member RPC predicate changed: '+name)
    return {
      id:item.id,route:item.route,stage:stages.boundary,condition:item.state,
      expected:'allow',control:item.state==='normal'?null:item.route+'@normal',
      prerequisites:['otherwise_eligible_member','live_auth_session','valid_owner_or_visible_target_fixture',
        ...(item.state==='normal'?[]:['recovery_state_without_member_session_revocation'])],
      checks:[projection,'no_administrator_projection','no_business_mutation'],
      gateSource:[source],
    }
  })
}



const reviewedDelegatingRpc = {
  answer_support_inquiry:['support_operator(',['inquiry_answer','inquiry_assignment']],
  close_support_inquiry:['support_operator(',['inquiry_status']],
  read_support_inquiry:['support_operator(',[]],
  begin_verification_step_up:['verification_operation_admin(',['new_operation_intent']],
  consume_verification_step_up:['verification_operation_admin(',['operation_intent']],
  check_verification_view:['verification_operation_admin(',[]],
  begin_verification_mutation:['verification_mutation_operator(',['new_operation_intent']],
  execute_verification_mutation:['verification_mutation_operator(',['review_state','operation_intent','review_audit']],
  begin_attachment_read:['attachment_reviewer(',['new_operation_intent']],
  authorize_attachment_read:['attachment_reviewer(',['operation_intent']],
  complete_attachment_read:['attachment_reviewer(',[]],
  read_report_evidence:['require_recent_totp(',['evidence_audit']],
  authorize_photo_evidence:['public.read_report_evidence(',['evidence_audit']],
}

function delegatedRpcDefinitions(matrix,inventory) {
  return matrix.cases.filter(item=>item.route?.startsWith('public.') &&
    Object.hasOwn(reviewedDelegatingRpc,item.route.slice(7).split('(')[0])).map(item=>{
    const name=item.route.slice(7).split('(')[0]
    const [gate,effects]=reviewedDelegatingRpc[name]
    const source=inventory.functions['public.'+name].at(-1)
    const body=read(source.file).split('\n').slice(source.line-1).join('\n').split(/\n\$\$;/)[0]
    assert.ok(body.includes(gate),'reviewed delegated RPC gate changed: '+name)
    const allowed=item.state==='normal'
    return {
      id:item.id,route:item.route,stage:effects.length?stages.write:stages.boundary,condition:item.state,
      expected:allowed?'allow':'deny',control:allowed?null:item.route+'@normal',
      prerequisites:['current_admin_session','valid_resource_and_input','required_permission_and_assignment',
        'operation_specific_mfa_or_intent_if_required',...(allowed?[]:['otherwise_authorized','blocking_recovery_state'])],
      checks:allowed?['authorized_rpc_result',...effects.map(effect=>'expected_'+effect)]:
        ['no_privileged_result',...effects.map(effect=>'unchanged_'+effect)],
      gateSource:[{...source,gate}],
    }
  })
}



const reviewedMemberMutations = {
  begin_photo_report:['settings_actor()','exchange_profile_visible(actor,target)','report_reservation'],
  prepare_safety_attachment:['attachment_owner(','owner_id=actor','attachment_reservation'],
  reply_to_safety_appeal:['recent_member_password()','member_id=actor','appeal_supplement'],
  report_date_invitation:['chat_session_valid()','me not in (d.sender_id,d.receiver_id)','date_report_and_evidence'],
  submit_profile_report:['lock_activity_session(actor)','reporter_id=actor','profile_report_and_evidence'],
  submit_safety_appeal:['recent_member_password()','member_id=actor','appeal_submission'],
  submit_support_inquiry:['lock_activity_session(actor)','owner_id=actor','inquiry_submission'],
}

function memberMutationDefinitions(matrix,inventory) {
  return matrix.cases.filter(item=>item.route?.startsWith('public.') &&
    Object.hasOwn(reviewedMemberMutations,item.route.slice(7).split('(')[0])).map(item=>{
    const name=item.route.slice(7).split('(')[0]
    const [authScope,objectScope,effect]=reviewedMemberMutations[name]
    const source=inventory.functions['public.'+name].at(-1)
    const body=read(source.file).split('\n').slice(source.line-1).join('\n').split(/\n\$\$;/)[0]
    assert.ok(body.includes(authScope)&&body.includes(objectScope),'reviewed member mutation predicate changed: '+name)
    return {
      id:item.id,route:item.route,stage:stages.write,condition:item.state,expected:'allow',
      control:item.state==='normal'?null:item.route+'@normal',
      prerequisites:['otherwise_eligible_member','valid_operation_fixture','live_member_session',
        'operation_specific_member_authentication',...(item.state==='normal'?[]:['recovery_state_without_member_session_revocation'])],
      checks:['expected_'+effect,'unrelated_fixture_unchanged','no_administrator_privilege_used'],
      gateSource:[{...source,authScope,objectScope}],
    }
  })
}



function splitRpcDefinitions(matrix,inventory) {
  const specs={
    admin_mfa_recovery_status:['grant_row.expires_at','member_private.admin_mfa_recovery_status('],
    submit_report:['if p_message is not null then','c.user_id=actor'],
    reply_to_support_inquiry:["if p_as_admin then moderator:=member_private.support_operator","request.owner_id is distinct from actor"],
  }
  return matrix.cases.flatMap(item=>{
    const name=item.route?.startsWith('public.')?item.route.slice(7).split('(')[0]:null
    if(!Object.hasOwn(specs,name)) return []
    const source=inventory.functions['public.'+name].at(-1)
    const body=read(source.file).split('\n').slice(source.line-1).join('\n').split(/\n\$\$;/)[0]
    assert.ok(specs[name].every(marker=>body.includes(marker)),'reviewed RPC split changed: '+name)
    const recovering=item.state!=='normal'
    const base={route:item.route,condition:item.state,gateSource:[source]}
    if(name==='admin_mfa_recovery_status') {
      const scope=item.state==='reenroll'?'reenroll':'manage_request'
      return [{
        ...base,id:item.id,stage:stages.boundary,expected:recovering?'allow':'deny',
        control:recovering?null:item.route+'@identity_pending',
        prerequisites:recovering?['live_applicant_session','own_unexpired_recovery_request','matching_unrevoked_recovery_grant',scope,'status_action']:
          ['live_applicant_session','no_active_recovery_request','status_action'],
        checks:recovering?['returns_request_state_only','grant_last_used_recorded','ordinary_admin_access_unchanged']:
          ['sqlstate_42501','no_recovery_state_disclosed','no_grant_update'],
      }]
    }
    if(name==='submit_report') return ['member','message'].map(branch=>({
      ...base,id:branch==='member'?item.id:item.id+':message',stage:stages.write,expected:'allow',
      control:recovering?item.route+'@normal'+(branch==='message'?':message':''):null,
      prerequisites:['eligible_member','live_member_session','valid_report_reason',
        branch==='message'?'historical_conversation_membership_and_target_sender':'valid_member_target_and_no_message',
        ...(recovering?['recovery_state_without_member_session_revocation']:[])],
      checks:branch==='message'?['report_owned_by_caller','message_evidence_linked','unrelated_rows_unchanged']:
        ['report_owned_by_caller','no_message_evidence_created','unrelated_rows_unchanged'],
    }))
    return ['member','administrator'].map(branch=>{
      const admin=branch==='administrator'
      const allowed=!admin||!recovering
      return {
        ...base,id:admin?item.id+':administrator':item.id,stage:stages.write,expected:allowed?'allow':'deny',
        control:recovering?item.route+'@normal'+(admin?':administrator':''):null,
        prerequisites:['live_session','valid_reply_body_and_operation',
          admin?'p_as_admin_true_assigned_reviewer_with_answer_permission':'p_as_admin_false_inquiry_owner',
          admin?'inquiry_reviewing':'inquiry_answered',...(recovering?['otherwise_eligible_during_recovery']:[])],
        checks:allowed?['one_reply_attributed_to_caller',admin?'inquiry_becomes_answered':'inquiry_becomes_reviewing']:
          ['sqlstate_42501','no_reply_inserted','inquiry_unchanged'],
      }
    })
  })
}



const reviewedHttpBranches={
  'legacy:POST:/api/verification/delete':['verification',"if (action === 'delete')",['document_record','document_object']],
  'legacy:POST:/api/verification/sign':['verification',"if (action === 'sign')",['signed_url']],
  'photo:POST:/api/profile-photos?evidence-read':['profile-photos',"route.searchParams.has('evidence-read')",['evidence_bytes']],
  'review:POST:/api/verification/attachment-read':['verification',"'authorize_attachment_read':'read_my_safety_attachment'",['attachment_bytes','read_intent']],
  'review:POST:/api/verification/delete':['verification',"authorizeDocument('verification.delete')",['document_record','document_object','delete_intent']],
  'review:POST:/api/verification/mfa-recovery-execute':['verification',"if (action === 'mfa-recovery-execute')",['subject_factor','subject_sessions','execution_intent','recovery_state']],
  'review:POST:/api/verification/mfa-remove':['verification',"if (action === 'mfa-remove')",['actor_factor','actor_sessions','removal_intent']],
  'review:POST:/api/verification/orphan-recover':['verification',"if (action === 'orphan-recover')",['orphan_object','orphan_claim','recovery_intent']],
  'review:POST:/api/verification/view':['verification',"if (action === 'view')",['document_bytes','read_intent']],
}

function httpBranchDefinitions(matrix,server) {
  const cases=[]
  const links=new Map()
  for(const item of matrix.cases){
    if(!Object.hasOwn(reviewedHttpBranches,item.route)) continue
    const [handler,marker,effects]=reviewedHttpBranches[item.route]
    const file='server/'+handler+'.mjs'
    const contents=read(file)
    const offset=contents.indexOf(marker)
    assert.ok(offset>=0,'reviewed HTTP branch disappeared: '+item.route)
    const normal=item.state==='normal'
    const candidates=server.filter(entry=>entry.route===item.route&&entry.expected==='allow' &&
      !entry.id.includes('@member_')&&!entry.id.includes('@duplicate_'))
    const ownControl=item.route+'@state-control'
    const control=candidates[0]?.id??ownControl
    const executor=item.route.endsWith('/mfa-recovery-execute')
    const prerequisites=['valid_http_input','current_auth_session','operation_specific_scope_and_permission',
      executor?'isolated_mode_enabled_and_distinct_eligible_executor_for_approved_subject':'eligible_actor_and_target_record',
      ...(item.route.endsWith('/attachment-read')?['administrator_intent_branch']:[])]
    if(normal&&candidates.length){
      links.set(item.id,control)
      continue
    }
    const id=normal?ownControl:item.id
    cases.push({id,route:item.route,condition:item.state,
      stage:item.state==='normal'&&effects.some(effect=>effect.endsWith('_object')||effect.endsWith('_factor'))
        ?stages.write:stages.boundary,expected:normal?'allow':'deny',control:normal?null:control,
      prerequisites:[...prerequisites,...(normal?[]:['otherwise_authorized_actor_in_blocking_recovery_state'])],
      checks:normal?effects.map(effect=>'authorized_'+effect):
        ['no_protected_response',...effects.map(effect=>effect.endsWith('_bytes')||effect==='signed_url'?'no_'+effect:'unchanged_'+effect)],
      gateSource:[{file,line:contents.slice(0,offset).split('\n').length,marker}],
    })
    links.set(item.id,id)
  }
  return {cases,links}
}



const reviewedServiceBoundaries={
  admin_mfa_recovery_auth_work:['verification','apply_admin_mfa_recovery_step','administrator','approved_request_distinct_executor_with_valid_lease',
    ['executor_identity_and_session_checked','only_authorized_subject_factors_selected']],
  claim_photo_evidence:['profile-photos','begin_photo_report','member','caller_owns_reported_photo_evidence',
    ['claim_only_caller_evidence','valid_lease_created']],
  finish_photo_evidence:['profile-photos','claim_photo_evidence','member','current_evidence_lease_and_matching_object',
    ['only_claimed_record_finalized','object_and_reference_consistent']],
  finish_safety_attachment:['verification','prepare_safety_attachment','member','caller_owned_reservation_and_matching_object',
    ['only_callers_attachment_finalized','reference_matches_stored_object']],
  finish_safety_orphan:['verification','claim_safety_orphan','administrator','authorized_active_orphan_claim',
    ['result_matches_object_presence','authorized_claim_audit_recorded']],
  record_safety_attachment_download:['verification','complete_attachment_read','administrator','authorized_read_intent_and_verified_attachment',
    ['only_matching_read_audited','no_duplicate_success_audit']],
}

function serviceBoundaryDefinitions(matrix,adapters) {
  return matrix.cases.flatMap(item=>{
    const group=adapters.service.find(entry=>entry.signatures.some(sig=>sig.id===item.route))
    if(!group||!Object.hasOwn(reviewedServiceBoundaries,group.name)) return []
    const [handler,priorGuard,actor,fixture,successChecks]=reviewedServiceBoundaries[group.name]
    const site=group.callSites.find(location=>location.file==='server/'+handler+'.mjs')
    assert.ok(site,'reviewed service RPC call missing: '+group.name)
    const source=read(site.file).split('\n')
    assert.ok(source[site.line-1].includes(group.name)&&source.slice(0,site.line-1).some(line=>line.includes(priorGuard)),
      'reviewed service RPC upstream control changed: '+group.name)
    const normal=item.state==='normal'
    const allowed=normal||actor==='member'
    return [{
      id:item.id,route:item.route,stage:stages.boundary,condition:item.state,expected:allowed?'allow':'deny',
      control:normal?null:item.route+'@normal',
      prerequisites:['valid_current_session_and_request',fixture,actor,
        ...(normal?[]:[actor==='member'?'recovery_state_without_member_session_revocation':'otherwise_eligible_actor_in_blocking_recovery_state'])],
      checks:allowed?successChecks:['privileged_service_step_not_reached','protected_data_not_returned','target_business_state_unchanged'],
      gateSource:[{...site,priorGuard}],
    }]
  })
}



const verificationServiceOperations={
  verification_action:{
    file:'supabase/migrations/20261129030000_verification_storage.sql',variable:'p_action',
    member:['check_upload','reserve','finalize','cancel','cancel_done'],
    administrator:['list','assign','authorize_sign','sign_result','decide','resubmit','delete','delete_result','audit'],
  },
  verification_workspace:{
    file:'supabase/migrations/20261130080000_verification_workspace.sql',variable:'operation',
    member:['status'],administrator:['queue','reviewers','detail','read_result','unassign','decision'],
  },
}
const verificationServiceWrites=new Set(['reserve','finalize','cancel','cancel_done','assign','sign_result',
  'decide','resubmit','delete','delete_result','read_result','unassign','decision'])

function verificationServiceDefinitions(matrix,adapters) {
  const definitions=[]
  const links=new Map()
  for(const [name,spec] of Object.entries(verificationServiceOperations)){
    const sql=read(spec.file)
    assert.ok(sql.includes('member_private.verification_admin('),'verification service administrator gate missing: '+name)
    const adapter=adapters.service.find(item=>item.name===name)
    assert.ok(adapter?.callSites.length&&adapter.signatures.length===1,'verification service signature needs review: '+name)
    const signature=adapter.signatures[0]
    assert.ok(signature.roles.service&&!signature.roles.anonymous&&!signature.roles.authenticated,
      'verification service roles changed: '+name)
    for(const item of matrix.cases.filter(candidate=>candidate.route===signature.id)){
      const children=[]
      for(const actor of ['member','administrator']){
        const normal=item.state==='normal'
        const allowed=normal||actor==='member'
        for(const operation of spec[actor]){
          const marker=actor==='member'?operation:'when \''+operation+'\''
          assert.ok(sql.includes(marker),'verification service operation missing: '+operation)
          const id=item.id+':'+operation
          children.push(id)
          definitions.push({
            id,route:item.route,stage:verificationServiceWrites.has(operation)?stages.write:stages.boundary,
            condition:item.state,actor,operation,expected:allowed?'allow':'deny',
            control:normal?null:item.route+'@normal:'+operation,
            prerequisites:['isolated_service_fixture_for_'+operation,'explicit_actor',
              actor==='member'?'own_record_and_active_member':'otherwise_eligible_actor_with_operation_permission',
              ...(normal?[]:[actor==='member'?'recovery_state_without_member_session_revocation':'blocking_recovery_state'])],
            checks:allowed?['expected_result_for_'+operation,'unrelated_record_unchanged']:
              ['returns_null','no_protected_result','no_unauthorized_business_mutation'],
            gateSource:[{file:spec.file,operation,variable:spec.variable},...adapter.callSites],
          })
        }
      }
      links.set(item.id,children)
    }
  }
  return {definitions,links}
}


function inventoryAcceptance(matrix,inventory,storageServerCases,storageEvidence,adapters) {
  const evidence=new Map(storageEvidence.entries.map(entry=>[entry.id,entry]))
  const storage=matrix.storage.flatMap(route=>[...route.requiredCases,...route.signedUrlBoundary]
    .map(({control,...item})=>({...item,controlFixture:control??null,route:route.id})))
  const server=storageServerCases.map(({definition,assertions})=>({
    ...definition,route:definition.id.split('@')[0],checks:assertions,
  }))
  const httpBranches=httpBranchDefinitions(matrix,server)
  const rest=restAcceptanceCases(matrix.rest)
  const storageHttp=new Set(server.map(item=>item.route))
  const http=adapters.http.filter(route=>route.boundary==='common_administrator_gate'&&!storageHttp.has(route.id))
    .flatMap(route=>{
      const control=route.id+'@authorized_fixture'
      return [{id:control,route:route.id,stage:stages.boundary,condition:'authorized_fixture',
        expected:'allow',checks:['valid_operation_fixture_reaches_operation']},
      ...denyStates.map(state=>({id:route.id+'@recovery:'+state,route:route.id,stage:stages.boundary,
        condition:state,expected:'deny',control,checks:['no_privileged_result','no_privileged_side_effect']}))]
    })
  const legacyDirect=['anonymous','member','administrator','recovering_administrator','insufficient_role'].map(actor=>({
    id:legacyMfa.route+'@direct_denial:'+actor,route:legacyMfa.route,stage:stages.boundary,
    condition:actor,expected:'deny',checks:['no_function_result','no_side_effect'],
  }))

  const verifiedRpcCases=matrix.cases.filter(item=>
    item.route?.startsWith('public.')&&verifiedReads.has(item.route.slice(7).split('(')[0]))
    .map(item=>({
      id:item.id,route:item.route,stage:item.stage,condition:item.state,
      expected:item.state==='normal'?'allow':'deny',
      control:item.state==='normal'?null:item.route+'@normal',
      checks:item.state==='normal'?['authorized_rpc_succeeds']:['rpc_rejected','no_privileged_data'],
      historicalEvidence:item.evidence?[item.evidence]:[],
    }))
  const browserExpected = {
    request:'accepted request enters recovery-only UI',
    recovery_navigation:'recovery-only UI is accessible from a valid recovery context',
    direct_url:'ordinary administration stays inaccessible by direct URL',
    other_tab:'another tab cannot continue ordinary administration during recovery',
    reload:'reload restores only the allowed recovery context',
    stale_view:'stale controls cannot submit ordinary privileged operations',
    back:'back navigation does not restore privileged controls or protected data',
    revoked:'session revocation removes access and clears protected views',
    restored:'new session and new MFA are required before normal administration resumes',
    cache:'protected cached views are not shown to recovery-only users',
  }
  const browser=matrix.cases.filter(item=>item.id.startsWith('browser:')).map(item=>{
    const scenario=item.id.split(':')[1]
    assert.ok(browserExpected[scenario],'browser acceptance expectation missing: '+scenario)
    return {id:item.id,route:'administration-ui',stage:stages.browser,condition:scenario,
      expected:'state_isolation',checks:[browserExpected[scenario]]}
  })


  const verificationService=verificationServiceDefinitions(matrix,adapters)
  const serviceBoundaries=serviceBoundaryDefinitions(matrix,adapters)
  const splitRpc=splitRpcDefinitions(matrix,inventory)
  const delegatedRpc=delegatedRpcDefinitions(matrix,inventory)
  const memberMutations=memberMutationDefinitions(matrix,inventory)
  const memberReads=memberReadDefinitions(matrix,inventory)
  const reportRpc=reportRpcDefinitions(matrix,inventory)
  const wrapperControl=legacyMfa.caller+'@recovery-wrapper:normal'
  const legacyWrapper=['normal',...denyStates].map(state=>({
    id:legacyMfa.caller+'@recovery-wrapper:'+state,route:legacyMfa.caller,
    stage:stages.boundary,condition:state,expected:state==='normal'?'allow':'deny',
    control:state==='normal'?null:wrapperControl,
    checks:[state==='normal'?'readiness_true_for_current_aal2_administrator':'readiness_false_despite_current_aal2',
      'no_session_or_factor_mutation'],
  }))
  const serviceDirectDenials=adapters.service.flatMap(group=>group.signatures
    .filter(signature=>signature.roles.service&&!signature.roles.anonymous&&!signature.roles.authenticated)
    .flatMap(signature=>['anon','authenticated'].map(role=>({
      id:signature.id+'@service_boundary:'+role,route:signature.id,stage:stages.boundary,
      condition:'client_role:'+role,expected:'deny',
      checks:['no_privileged_result','no_unauthorized_business_mutation'],
    }))))
  const finalRegression=[
    ['auth_recovery','previous and re-enrolled sessions follow the full recovery boundary'],
    ['database_acl','clean and forward catalogs agree on protected routes and privileges'],
    ['storage_http','service boundaries and rejected operations preserve protected data'],
    ['browser_recovery','browser isolation passes on the final commit'],
  ].map(([scenario,check])=>({id:'regression:'+scenario,route:'final-regression',stage:stages.regression,
    condition:'final_commit_isolated_ci',expected:'regression_pass',checks:[check]}))

  const retiredPhotoCandidates=matrix.cases.filter(item=>item.route?.startsWith('public.photo_evidence_storage('))
  const retiredPhotoRoute=retiredPhotoCandidates[0]?.route
  const retiredPhotoCase=retiredPhotoRoute ? {
    id:retiredPhotoRoute+'@direct_execute_denied',route:retiredPhotoRoute,stage:stages.boundary,
    condition:'no_execute_grant_for_client_or_service_roles',expected:'deny',
    checks:['anon_execute_denied','authenticated_execute_denied','service_execute_denied','no_evidence_mutation'],
    source:'supabase/migrations/20261204290000_photo_evidence_recovery.sql',
  } : null
  if(retiredPhotoCase){
    assert.equal(new Set(retiredPhotoCandidates.map(item=>item.route)).size,1,'retired photo function overload needs review')
    const migration=read(retiredPhotoCase.source)
    assert.ok(migration.includes('revoke all on function public.photo_evidence_storage(')&&!inventory.rpcCalls.photo_evidence_storage&&
      !inventory.serviceCalls.photo_evidence_storage,'retired photo evidence route needs review')
  }
  const routeIds=new Set([...matrix.rest.map(item=>item.id),...matrix.storage.map(item=>item.id),
    ...Object.keys(inventory.http),...verifiedRpcCases.map(item=>item.route),...reportRpc.map(item=>item.route),...memberReads.map(item=>item.route),...delegatedRpc.map(item=>item.route),...memberMutations.map(item=>item.route),...splitRpc.map(item=>item.route),...serviceBoundaries.map(item=>item.route),...verificationService.definitions.map(item=>item.route),legacyMfa.route,legacyMfa.caller,retiredPhotoRoute,...serviceDirectDenials.map(item=>item.route),'final-regression','administration-ui'])
  const definitions=[...storage,...server,...rest,...http,...legacyDirect,...browser,...verifiedRpcCases,...legacyWrapper,...serviceDirectDenials,...finalRegression,...reportRpc,...memberReads,...delegatedRpc,...memberMutations,...splitRpc,...serviceBoundaries,...verificationService.definitions,...httpBranches.cases,...(retiredPhotoCase?[retiredPhotoCase]:[])].map(item=>{
    const linked=evidence.get(item.id)?.assertions??item.historicalEvidence??[]
    return {...item,linkedAssertions:linked,implementation:linked.length?'partial':'unimplemented_or_unlinked',
      execution:linked.length?'case_level_evidence_missing':'no_case_execution_record',
      acceptance:'unassessed'}
  })
  const ids=new Map(definitions.map(item=>[item.id,item]))
  assert.equal(ids.size,definitions.length,'duplicate acceptance case ID')
  for(const entry of definitions){
    assert.ok(routeIds.has(entry.route),'acceptance case references unknown route: '+entry.id)
    assert.ok(Object.values(stages).includes(entry.stage),'acceptance case missing valid stage: '+entry.id)
    if(entry.control) assert.ok(ids.get(entry.control)?.expected==='allow','invalid acceptance control: '+entry.id)
  }
  const byStage=Object.fromEntries(Object.values(stages).map(stage=>[
    stage,definitions.filter(item=>item.stage===stage).length,
  ]))
  assert.equal(Object.values(byStage).reduce((sum,count)=>sum+count,0),definitions.length,'acceptance stage totals')
  const candidateDecisions=matrix.cases.map(item=>{
    const mapped=ids.get(item.id)??ids.get(httpBranches.links.get(item.id))??ids.get(item.route+(item.state==='normal'?'@authorized_fixture':'@recovery:'+item.state))
    const wrapper=[legacyMfa.route,legacyMfa.caller].includes(item.route)?ids.get(legacyMfa.caller+'@recovery-wrapper:'+item.state):null
    const retiredPhoto=item.route===retiredPhotoRoute?retiredPhotoCase:null
    const relatedCases=verificationService.links.get(item.id)??[]
    for(const id of relatedCases) assert.ok(ids.has(id),'verification operation points to unknown acceptance case: '+id)
    return {id:item.id,definedCase:mapped?.id??wrapper?.id??retiredPhoto?.id??relatedCases[0]??null,relatedCases,
      classification:mapped?'defined':wrapper?'legacy_wrapper_coverage':retiredPhoto?'same_acl_across_recovery_states':relatedCases.length?'split_by_service_operation':'route_specific_review_required'}
  })
  const pendingCandidateClassification=candidateDecisions.filter(item=>!item.definedCase).length
  return {definitions,byStage,candidateDecisions,coverage:{
    finalizedRequiredTotal:null,
    defined:definitions.length,
    storageDirectAndLegacy:storage.length,storageServer:server.length,rest:rest.length,httpCommonGate:http.length,legacyDirect:legacyDirect.length,browser:browser.length,rpc:verifiedRpcCases.length,legacyWrapper:legacyWrapper.length,
    verificationService:verificationService.definitions.length,serviceBoundaries:serviceBoundaries.length,httpBranches:httpBranches.cases.length,splitRpc:splitRpc.length,memberMutations:memberMutations.length,delegatedRpc:delegatedRpc.length,memberReads:memberReads.length,reportRpc:reportRpc.length,serviceDirect:serviceDirectDenials.length,finalRegression:finalRegression.length,
    partialAssertions:definitions.filter(item=>item.implementation==='partial').length,
    withoutLinkedAssertions:definitions.filter(item=>item.implementation==='unimplemented_or_unlinked').length,
    unassessed:definitions.length,
    pendingCandidateClassification,
    restRowsWithoutCases:matrix.rest.filter(route=>!rest.some(item=>item.route===route.id)).map(item=>item.id),
  }}
}



function candidateReviewLedger(matrix,inventory,adapters,catalog,reconciliation,acceptance) {
  const decisions=new Map(acceptance.candidateDecisions.map(item=>[item.id,item]))
  const functions=new Map(catalog.functions.map(row=>[row.schema+'.'+row.name+'('+row.arguments+')',row]))
  const http=new Map(adapters.http.map(item=>[item.id,item]))
  const serviceIds=new Set(adapters.service.flatMap(item=>item.signatures.map(signature=>signature.id)))
  const added=new Map(reconciliation.liveOnly.map(item=>[item.id,item]))
  for(const item of acceptance.candidateDecisions.filter(entry=>entry.classification==='same_acl_across_recovery_states')){
    const candidate=matrix.cases.find(test=>test.id===item.id)
    const rpc=functions.get(candidate.route)
    assert.ok(rpc && !rpc.anon && !rpc.authenticated && !rpc.service_role,
      'retired photo evidence execute grants changed')
  }
  const work=matrix.cases.filter(item=>!decisions.get(item.id)?.definedCase).map(item=>{
    const route=http.get(item.route)
    const rpc=functions.get(item.route)
    assert.ok(route||rpc,'unresolved candidate route missing from source and catalog: '+item.id)
    const catalogName=rpc?rpc.schema+'.'+rpc.name:null
    const source=route?.locations??inventory.functions[retired[catalogName]??catalogName]
    assert.ok(source?.length,'unresolved candidate has no source location: '+item.id)
    const basis=added.get(item.id)
    const cannotExecuteDirectly=rpc&&!rpc.anon&&!rpc.authenticated
    const primaryReason=route?'http_operation_conditions':
      basis?'legacy_wrapper_path':
      serviceIds.has(item.route)?'service_call_authorization':
      cannotExecuteDirectly?'indirect_reachability':
      'rpc_role_and_operation_conditions'
    const relatedReasons=item.state==='normal'?['positive_control','side_effects']:
      ['recovery_state_conditions','denial_side_effects']
    return {
      id:item.id,route:item.route,state:item.state,kind:route?'http':'rpc',source,
      catalogEvidence:rpc??null,primaryReason,relatedReasons,
      existingTrialIds:acceptance.definitions.filter(test=>test.route===item.route).map(test=>test.id),
      proposedStage:item.stage,status:'requires_route_specific_review',
    }
  })
  assert.equal(new Set(work.map(item=>item.id)).size,work.length,'duplicate unresolved candidate')
  assert.equal(work.length,acceptance.coverage.pendingCandidateClassification,'unresolved candidate totals differ')
  const byReason={}
  for(const {primaryReason} of work) byReason[primaryReason]=(byReason[primaryReason]??0)+1
  assert.equal(Object.values(byReason).reduce((sum,count)=>sum+count,0),work.length,'candidate reason totals differ')
  const baseline=JSON.parse(read('supabase/tests/admin-inventory-review-baseline.json'))
  assert.equal(baseline.ids.length,336,'starting review candidate total changed')
  const baselineIds=new Set(baseline.ids)
  assert.equal(baselineIds.size,baseline.ids.length,'duplicate starting review ID')
  for(const id of baselineIds) assert.ok(decisions.has(id),'starting candidate disappeared: '+id)
  const pendingIds=new Set(work.map(item=>item.id))
  const start=baseline.ids.map(id=>({
    id, status:pendingIds.has(id)?'pending':'defined', definedCase:decisions.get(id).definedCase,
  }))
  const pendingFromStart=start.filter(item=>item.status==='pending').length
  const newlyPending=work.filter(item=>!baselineIds.has(item.id)).map(item=>item.id)
  assert.equal(pendingFromStart+newlyPending.length,work.length,'starting candidate reconciliation totals')
  return {work,byReason,total:work.length,start,baselineCommit:baseline.commit,
    baselineTotals:{initial:start.length,defined:start.length-pendingFromStart,pending:pendingFromStart,
      newlyPending:newlyPending.length},newlyPending}
}


function documentCleanupOrder(source) {
  const markers=["await call('reserve'",'storage.upload(reserved.path',"await call('finalize'",
    "if (await call('cancel', {}, reserved.request, reserved.document))",
    'storage.remove([reserved.path])',"await call('cancel_done'"]
  const from=source.indexOf("if (action === 'submit')")
  const until=source.indexOf('let data',from)
  assert.ok(from>=0&&until>from,'document submission branch missing')
  const branch=source.slice(from,until)
  let previous=-1
  for(const marker of markers){
    const position=branch.indexOf(marker)
    assert.ok(position>previous,'document cleanup order changed: '+marker)
    previous=position
  }
  return markers.map(marker=>({marker,line:source.slice(0,from+branch.indexOf(marker)).split('\n').length}))
}

function storageEvidenceRegister(matrix,serverCases) {
  const cases=new Map()
  for(const route of matrix.storage){
    for(const item of [...route.requiredCases,...route.signedUrlBoundary])
      cases.set(item.id,{id:item.id,assertions:item.existingEvidence??[]})
  }
  for(const {definition} of serverCases) {
    assert.ok(!cases.has(definition.id),'duplicate Storage evidence target: '+definition.id)
    cases.set(definition.id,{id:definition.id,assertions:[]})
  }
  const workflow=read('.github/workflows/phase2-supabase.yml')
  for(const [id,suite,anchor,observed] of storageEvidenceAssertions){
    const entry=cases.get(id)
    assert.ok(entry,'Storage assertion references an unknown case: '+id)
    const file=storageEvidenceSource[suite]
    const contents=read(file)
    const position=contents.indexOf(anchor)
    assert.ok(position>=0,'Storage assertion anchor missing: '+id+' '+observed)
    assert.ok(workflow.includes('node '+file),'Storage assertion suite not registered in CI: '+file)
    entry.assertions.push({
      file,line:contents.slice(0,position).split('\n').length,observed,
      historicalRun:'https://github.com/sereness25-cyber/sereness-match/actions/runs/47640054169',
      historicalCommit:'539495624f25561b42b2c0e5080c054c35c50b06',
    })
  }
  const entries=[...cases.values()].map(entry=>({...entry,
    coverage:entry.assertions.length?'partial_assertions_linked':'no_assertion_linked',
    currentExecution:'case_level_evidence_missing',acceptance:'unassessed',
  }))
  return {entries,documentCleanupSource:documentCleanupOrder(read('server/verification.mjs')),totals:{definitions:entries.length,
    withPartialAssertions:entries.filter(entry=>entry.assertions.length).length,
    withoutLinkedAssertions:entries.filter(entry=>!entry.assertions.length).length}}
}


function dataRoutes(catalog, schemas) {
  const rest = classifyDataRoutes(catalog, schemas)
  const storage = classifyStorageRoutes(catalog)
  const ids = [...rest, ...storage].map(route => route.id)
  assert.equal(new Set(ids).size, ids.length, 'duplicate data route ID')
  const definitions=storage.flatMap(route=>[...route.requiredCases,...route.signedUrlBoundary])
  assert.equal(new Set(definitions.map(item=>item.id)).size,definitions.length,'duplicate Storage case ID')
  const byStage={}
  for(const {stage} of definitions) byStage[stage]=(byStage[stage]??0)+1
  return {rest,storage,storageSummary:{
    operationRows:storage.length,
    directClientDenialRows:storage.filter(route=>route.direct.classification==='direct_client_denial').length,
    pendingDirectPolicyRows:storage.filter(route=>route.direct.classification==='policy_review_required').length,
    directCaseDefinitions:storage.flatMap(route=>route.requiredCases).length,
    legacyBoundaryDefinitions:storage.flatMap(route=>route.signedUrlBoundary).length,
    referencedServerUses:storage.flatMap(route=>route.server?.uses??[]).length,
    byStage,
  }}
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
  for(const policy of catalog.policies??[]){
    const id=[policy.schemaname,policy.tablename,policy.policyname].join('.')
    if(!inventory.policies[id])missing.push('policy:'+id)
  }
  assert.deepEqual(missing,[],'live catalog objects without a migration source')
  for(const [name, locations] of Object.entries(inventory.serviceCalls)){
    const matches=catalog.functions.filter(row=>row.name===name&&row.schema==='public'&&row.service_role)
    assert.ok(matches.length, 'service RPC missing from the exposed catalog: '+name)
    for(const {file,line} of locations) assert.ok(read(file).split('\n')[line-1].includes(name))
  }
  const stateCheck=catalog.recovery_constraints.find(check=>check.includes('state = ANY'))
  assert.ok(stateCheck,'live recovery state check')
  assert.deepEqual(sorted([...stateCheck.matchAll(/'([a-z_]+)'::text/g)].map(m=>m[1])),
    sorted(states.filter(state=>state!=='normal'&&state!=='expired')),'live recovery states drift')
}

function validateMatrix(value,expected){
  assert.equal(new Set(value.candidateRoutes).size,value.candidateRoutes.length,'duplicate route ID')
  assert.equal(new Set(value.cases.map(item=>item.id)).size,value.cases.length,'duplicate case ID')
  const routes=new Set(value.candidateRoutes)
  const knownStates=new Set(states)
  const knownIdentities=new Set(identities)
  for(const item of value.cases){
    assert.ok(item.route===null&&item.id.startsWith('browser:') || routes.has(item.route),'unknown case route: '+item.id)
    assert.ok(knownStates.has(item.state),'unknown recovery state: '+item.id)
    assert.ok(knownIdentities.has(item.identity),'unknown identity: '+item.id)
  }
  for(const item of value.notApplicable??[]){
    assert.ok(routes.has(item.route)&&item.reason?.trim()&&item.source?.file&&item.source?.line>0,
      'missing not-applicable basis')
  }
  assert.deepEqual(value,expected,'case or total drift')
}

const inventory=source()
const withoutHttp=structuredClone(inventory)
  delete withoutHttp.http[Object.keys(withoutHttp.http)[0]]
  assert.throws(()=>assert.deepEqual(inventory,withoutHttp,'HTTP inventory drift'),/HTTP inventory drift/)
  const changedHttp=source(file=>file===modes.review[1]
    ? read(file).replace("new Set(['status'", "new Set(['a1-fixture','status'") : read(file))
  assert.ok(changedHttp.http['review:POST:/api/verification/a1-fixture'])
  assert.throws(()=>assert.deepEqual(changedHttp,inventory,'HTTP inventory drift'),/HTTP inventory drift/)
const matrix=generate(inventory)
assert.deepEqual(generate(source()),matrix,'reproducible case generation')
validateMatrix(matrix,generate(inventory))
const allRoutes = new Set(matrix.candidateRoutes)
for (const entry of matrix.existingEvidence) {
  if (entry.route.startsWith('review:') || entry.route.startsWith('legacy:'))
    assert.ok(allRoutes.has(entry.route), 'existing evidence references a missing HTTP route: ' + entry.route)
}
const altered=structuredClone(matrix)
altered.cases.push(altered.cases[0])
assert.throws(()=>validateMatrix(altered,matrix),/duplicate case ID/)
assert.throws(()=>validateMatrix({...matrix,cases:matrix.cases.slice(1)},matrix),/case or total drift/)
assert.throws(()=>validateMatrix({...matrix,totals:{candidateCases:0}},matrix),/case or total drift/)
const withChangedCase = fields=>({...matrix,cases:[{...matrix.cases[0],...fields},...matrix.cases.slice(1)]})
assert.throws(()=>validateMatrix(withChangedCase({route:'missing'}),matrix),/unknown case route/)
assert.throws(()=>validateMatrix(withChangedCase({state:'unexpected'}),matrix),/unknown recovery state/)
assert.throws(()=>validateMatrix(withChangedCase({identity:'unexpected'}),matrix),/unknown identity/)
assert.throws(()=>validateMatrix({...matrix,candidateRoutes:[...matrix.candidateRoutes,matrix.candidateRoutes[0]]},matrix),
  /duplicate route ID/)
assert.throws(()=>validateMatrix({...matrix,notApplicable:[{route:matrix.candidateRoutes[0]}]},matrix),
  /missing not-applicable basis/)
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
  const apiConfig=read('supabase/config.toml').match(/^\[api\]\n([\s\S]*?)(?:^\[|(?![\s\S]))/m)
  assert.ok(apiConfig,'local API configuration')
  const exposedSchemas=JSON.parse(apiConfig[1].match(/^schemas\s*=\s*(\[[^\n]+\])/m)[1])
  assert.deepEqual(exposedSchemas,['public'],'review changes to configured API schemas')
  compareCatalog(inventory,catalog)
  const unknownCatalogObjects = [
    ['RPC', 'create function public.a1_unknown_fixture() returns integer language sql as $$ select 1 $$;'],
    ['table', 'create table public.a1_unknown_fixture (id integer);'],
    ['view', 'create view public.a1_unknown_fixture as select 1 as id;'],
    ['storage policy', 'create policy a1_unknown_fixture on storage.objects for select using (false);'],
  ]
  for (const [label, ddl] of unknownCatalogObjects) {
    const extra=query('begin; '+ddl+'\n'+catalogSql+'\nrollback;')
    assert.throws(()=>compareCatalog(inventory,extra),/without a migration source[^]*a1_unknown_fixture/,label)
    const restored=query(catalogSql)
    compareCatalog(inventory,restored)
    assert.deepEqual(restored,catalog,'catalog restored after '+label+' fixture')
  }
  const result=root+'admin-inventory-results/'
  mkdirSync(result,{recursive:true})
  const liveMatrix={...generate(inventory,catalog),...dataRoutes(catalog,exposedSchemas)}
  assert.equal(new Set(liveMatrix.cases.map(item=>item.id)).size,liveMatrix.cases.length)
  const reconciliation = reconcileCandidates(matrix,liveMatrix,catalog,exposedSchemas)
  const withoutLegacyCase={...liveMatrix,cases:liveMatrix.cases.filter(item=>item.id!==legacyMfa.route+'@normal')}
  assert.throws(()=>reconcileCandidates(matrix,withoutLegacyCase,catalog,exposedSchemas),/unclassified live-only candidates/)
  const changedLegacy=structuredClone(catalog)
  changedLegacy.functions.find(row=>row.name==='admin_mfa_session_ready_before_recovery').authenticated=true
  assert.throws(()=>reconcileCandidates(matrix,liveMatrix,changedLegacy,exposedSchemas),/legacy MFA client execution/)
  const missingStorageRls={...catalog,storage_rls:{...catalog.storage_rls,objects:false}}
  assert.throws(()=>classifyStorageRoutes(missingStorageRls),/Storage RLS disabled/)
  const missingStoragePolicy={...catalog,policies:catalog.policies.filter(
    item=>item.policyname!=='verification_objects_deny')}
  assert.throws(()=>classifyStorageRoutes(missingStoragePolicy),/Storage restrictive policy drift/)
  const storageServerCases=storageServerCaseIndex(liveMatrix.storage,inventory)
  const storageEvidence=storageEvidenceRegister(liveMatrix,storageServerCases)
  const adapters=adapterInventory(inventory,catalog,exposedSchemas)
  const acceptance=inventoryAcceptance(liveMatrix,inventory,storageServerCases,storageEvidence,adapters)
  const candidateReview=candidateReviewLedger(liveMatrix,inventory,adapters,catalog,reconciliation,acceptance)
  const changedServiceAdapters=structuredClone(adapters)
  changedServiceAdapters.service.find(item=>item.name==='verification_action').signatures[0].roles.authenticated=true
  assert.throws(()=>verificationServiceDefinitions(liveMatrix,changedServiceAdapters),/verification service roles changed/)
  const missingServiceAdapter={...adapters,service:adapters.service.filter(item=>item.name!=='verification_workspace')}
  assert.throws(()=>verificationServiceDefinitions(liveMatrix,missingServiceAdapter),/verification service signature needs review/)
  const duplicateRest={...liveMatrix,rest:[...liveMatrix.rest,liveMatrix.rest[0]]}
  assert.throws(()=>inventoryAcceptance(duplicateRest,inventory,storageServerCases,storageEvidence,adapters),
    /duplicate acceptance case ID/)
  const unknownHttpCase=structuredClone(storageServerCases)
  unknownHttpCase[0].definition.id='unregistered-http@case'
  assert.throws(()=>inventoryAcceptance(liveMatrix,inventory,unknownHttpCase,storageEvidence,adapters),
    /acceptance case references unknown route/)
  const cleanupSource=read('server/verification.mjs')
  assert.throws(()=>documentCleanupOrder(cleanupSource.replace("if (await call('cancel', {}, reserved.request, reserved.document))", 'if (true)')),
    /document cleanup order changed/)
  const invalidStorage=structuredClone(liveMatrix.storage)
  invalidStorage.find(route=>route.server).server.uses[0].http='unknown-route'
  assert.throws(()=>storageServerCaseIndex(invalidStorage,inventory),/unknown HTTP route/)
  const repeatedCatalog=query(catalogSql)
  assert.deepEqual({...generate(inventory,repeatedCatalog),...dataRoutes(repeatedCatalog,exposedSchemas)},liveMatrix,'live case generation is reproducible')
  const finalMatrix={...liveMatrix,storageServerCases,storageEvidence,acceptance,adapters,candidateReview}
  const definitionBaseline=JSON.parse(read('supabase/tests/admin-inventory-definition-baseline.json'))
  checkDefinitionReviewFailures(definitionBaseline,finalMatrix,catalog,inventory,adapters,read)
  const definitionReview=buildDefinitionReview(definitionBaseline,finalMatrix,catalog,inventory,adapters,read)
  for(const [name,data] of Object.entries({inventory,catalog,exposedSchemas,matrix:finalMatrix,reconciliation,definitionReview}))writeFileSync(result+name+'.json',json(data))
}
console.log('A1-01 inventory: stable source snapshot and '+matrix.totals.candidateCases+' case candidates')
