import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

const stages=['A1-①-b','A1-①-c','A1-①-d','A1-①-e']
function index(rows,label){
  const result=new Map(rows.map(row=>[row.id,row]))
  assert.equal(result.size,rows.length,label+' duplicate ID')
  return result
}
function count(rows,key){
  return Object.fromEntries(Object.entries(Object.groupBy(rows,row=>row[key])).map(([name,items])=>[name,items.length]))
}


const browserReview = {
  request:['request_admin_mfa_recovery','submission acknowledgment and transition after success','request acceptance UI transition'],
  recovery_navigation:['issue_admin_mfa_recovery_session','valid recovery scope opens only the dedicated screen','granted scope compared with visible navigation'],
  direct_url:["location.hash==='#reports'",'direct route after recovery opens no ordinary privileged view','server RPC still denies access'],
  other_tab:['request_admin_mfa_recovery','second browser context already has mounted administrative data','cross-context stale UI invalidation'],
  reload:['renderLogin()','reload while recovery is active','restore only allowable recovery context'],
  stale_view:['const rows=await call','already mounted action is attempted after recovery begins','server reception and UI clearing checked separately'],
  back:["onclick=authenticator",'back navigation after entering recovery','ordinary administration does not resume'],
  revoked:['renderLogin(','revoked session in formerly authorized browser','response and previously rendered data are checked'],
  restored:['value="complete"','completed recovery with new session and new MFA','normal administration restored only after both controls'],
  cache:['releaseEvidence()','previously viewed protected case while entering recovery','DOM and object URL release checked'],
}

const regressionReview = {
  auth_recovery:'node supabase/tests/admin-mfa-recovery-integration.mjs',
  database_acl:'node supabase/tests/admin-inventory.mjs',
  storage_http:'node supabase/tests/member-features-integration.mjs',
  browser_recovery:'node supabase/tests/browser-connection.mjs',
}

function detailEvidence(id,readSource) {
  const [kind,scenario]=id.split(':')
  if(kind==='browser'&&Object.hasOwn(browserReview,scenario)){
    const [marker,fixture,distinction]=browserReview[scenario]
    const file=scenario==='direct_url'?'admin/main.ts':'admin/report-cases.ts'
    const body=readSource(file)
    const offset=body.indexOf(marker)
    return {
      source:[{file,line:offset>=0?body.slice(0,offset).split('\n').length:null,marker}],
      fixture,distinction,scope:'definition_only',sourceAnchorFound:offset>=0,
    }
  }
  if(kind==='regression'&&Object.hasOwn(regressionReview,scenario)){
    const file='.github/workflows/phase2-supabase.yml'
    const marker=regressionReview[scenario]
    const body=readSource(file)
    const offset=body.indexOf(marker)
    return {
      source:[{file,line:offset>=0?body.slice(0,offset).split('\n').length:null,marker}],
      scope:'existing_workflow_reference_not_complete_coverage',sourceAnchorFound:offset>=0,
      acceptanceUnit:'one_final_commit_obligation_across_required_environments',
    }
  }
  return null
}


function legacyReadinessSource(route,readSource) {
  if(route!=='public.admin_mfa_session_ready_before_recovery()') return null
  const file='supabase/migrations/20261205070000_admin_mfa_recovery.sql'
  const marker='revoke all on function public.admin_mfa_session_ready_before_recovery()'
  const contents=readSource(file)
  const offset=contents.indexOf(marker)
  assert.ok(offset>=0,'legacy readiness privilege source missing')
  return [{file,line:contents.slice(0,offset).split('\n').length,marker}]
}


function directRestApplicability(definition,route) {
  if(!route||!['internal_schema','no_client_grant'].includes(route.classification)) return null
  const [reason,role]=definition.condition.split(':')
  assert.ok(['anon','authenticated'].includes(role) && definition.expected==='deny',
    'invalid REST direct denial role or expectation: '+definition.id)
  assert.ok(!definition.control,'unreachable REST denial must not reference a success control: '+definition.id)
  assert.ok(definition.checks.includes('no_restricted_rows'),'REST denial is missing data check: '+definition.id)
  if(route.operation!=='SELECT') assert.ok(definition.checks.includes('target_rows_unchanged')&&
    definition.checks.includes('related_rows_unchanged'),'REST denial is missing mutation checks: '+definition.id)
  if(route.classification==='internal_schema'){
    assert.ok(reason==='schema_not_exposed'&&!route.exposed,'REST non-exposed schema assertion drift: '+definition.id)
  } else {
    const evidence=route.roleEvidence[role]
    assert.ok(reason==='client_grant_missing'&&route.exposed&&
      (!evidence.schemaUsage||!evidence.requiredPrivileges.every(item=>item.relationGrant||item.anyColumnGrant)),
    'REST effective ACL assertion drift: '+definition.id)
  }
  return {
    state:'direct_route_conditions_reviewed',role,reason,scope:'direct_postgrest_only',
    controlBasis:'same existing fixture checked through isolated test setup; no client success expected',
    excludedClaim:'indirect_function_or_service_reachability',
  }
}



function directStorageApplicability(definition,route,catalog) {
  if(!route||!definition.id.includes('@direct_client_denial:')) return null
  assert.ok(['anon','authenticated'].includes(definition.role)&&definition.expected==='deny',
    'invalid Storage direct denial role or expectation: '+definition.id)
  assert.equal(route.direct.classification,'direct_client_denial','Storage direct policy drift')
  const table=route.operation==='listBuckets'?'buckets':'objects'
  assert.ok(catalog.storage_rls[table]&&!route.publicBucket,'Storage direct RLS or bucket privacy drift')
  assert.ok(definition.checks.includes('no_protected_data'),'Storage denial missing protected data check')
  if(route.operation==='createSignedUrl')
    assert.ok(definition.checks.includes('no_new_signed_url'),'Storage denial missing signed URL check')
  return {
    state:'direct_route_conditions_reviewed',role:definition.role,scope:'direct_storage_client_only',
    table,policy:route.direct.policy,controlBasis:definition.controlFixture,
    excludedClaim:'server_authorization_or_already_issued_urls',
  }
}



const recoveryBlockingStates=new Set(['identity_pending','reviewed','approved','executing','retry_pending','reenroll'])

function restrictedRpcApplicability(definition,fn) {
  if(!fn) return null
  const {id,condition,expected,checks,control}=definition
  let roles
  if(id.includes('@service_boundary:')){
    const role=condition.split(':')[1]
    assert.ok(['anon','authenticated'].includes(role)&&fn.service_role,'invalid service RPC client scope: '+id)
    roles=[role]
  } else if(id.includes('@direct_denial:') && fn.name==='admin_mfa_session_ready_before_recovery'){
    const mapping={anonymous:'anon',member:'authenticated',administrator:'authenticated',
      recovering_administrator:'authenticated',insufficient_role:'authenticated'}
    assert.ok(Object.hasOwn(mapping,condition),'invalid legacy direct caller: '+id)
    roles=[mapping[condition]]
    assert.equal(fn.service_role,false,'legacy MFA function service role grant changed: '+id)
  } else if(id.endsWith('@direct_execute_denied')&&fn.name==='photo_evidence_storage'){
    roles=['anon','authenticated','service_role']
  } else return null
  assert.ok(expected==='deny'&&!control&&checks.length>=2,'invalid restricted RPC expectation: '+id)
  for(const role of roles) assert.equal(fn[role],false,'restricted RPC execute grant changed: '+id+' '+role)
  return {state:'direct_rpc_conditions_reviewed',roles,scope:'direct_postgrest_rpc_only',
    controlBasis:'verify the routine and target fixture independently with the isolated database owner',
    excludedClaim:'indirect_service_or_wrapper_behavior'}
}

function rlsReadApplicability(definition,route) {
  if(!route||route.operation!=='SELECT'||!route.authorization) return null
  const {id,condition,expected,checks}=definition
  assert.ok(route.exposed&&route.grants.authenticated&&route.rls,'RLS read catalog changed: '+id)
  const policies=route.policies.map(policy=>({name:policy.policyname,predicate:policy.qual,mode:policy.permissive}))
  if(route.classification==='administrator_own_assignment_read'){
    const restriction=policies.find(policy=>policy.name==='admin_assignment_current_session')
    const owner=policies.find(policy=>policy.name==='admin_read_own_assignment')
    assert.ok(restriction?.mode==='RESTRICTIVE'&&restriction.predicate.includes('current_member_session_live()')&&
      restriction.predicate.includes('admin_mfa_session_ready()')&&owner?.predicate.includes('auth_user_id'),
      'administrator assignment policy changed: '+id)
    const conditions=new Set(['authorized_control','another_administrator','no_live_session','old_jwt',
      'mfa_not_ready','inactive_administrator','recovery_authorization_only',...recoveryBlockingStates])
    assert.ok(conditions.has(condition),'unknown administrator read condition: '+id)
    assert.equal(expected,condition==='authorized_control'?'allow':'deny','RLS assignment expectation drift: '+id)
    assert.ok(condition==='authorized_control'?checks.includes('only_own_active_assignment'):checks.includes('no_restricted_rows'))
    return {state:'rls_read_conditions_reviewed',role:'authenticated_administrator',condition,policies,
      prerequisites:['fixture_with_own_and_foreign_assignments','active_assignment_and_current_aal2_control'],
      expectedTransport:condition==='authorized_control'?'authorized_projection':'no_restricted_rows_or_authorization_error',
      scope:'administrator_assignment_read_only'}
  }
  assert.ok(route.classification.startsWith('member_')&&route.authorization.administratorPrivilege===false,
    'non-administrator RLS classification changed: '+id)
  assert.ok(['authorized_control','outside_row_policy','recovery_member_without_admin_privileges'].includes(condition),
    'unknown member read condition: '+id)
  assert.equal(expected,condition==='outside_row_policy'?'deny':'allow','member RLS expectation drift: '+id)
  assert.ok(checks.includes(condition==='outside_row_policy'?'no_restricted_rows':'only_policy_permitted_rows'))
  return {state:'rls_read_conditions_reviewed',role:'authenticated_member',condition,policies,
    prerequisites:['eligible_member_with_current_member_session','matching_and_nonmatching_policy_fixtures'],
    scope:'member_read_only_without_admin_grants'}
}



const reportOperationScopes={
  manage_report_case:{permissions:['reports.assign','reports.status'],operation:'p_action',variants:['assign','status'],
    fixture:'existing report matching expected version and valid assignment or status transition'},
  manage_signal_review:{permissions:['safety.signals.assign','safety.signals.review'],operation:'p_action',variants:['assign','review'],
    fixture:'existing signal matching expected version and valid reviewer or decision'},
  issue_safety_penalty:{permissions:['safety.penalties.notice','safety.penalties.limit','safety.penalties.suspend','safety.penalties.ban'],
    operation:'p_kind',variants:['caution','warning','limit','suspend','ban'],
    fixture:'eligible non-administrator target and valid confirmation, reasons, feature, and expiry for chosen penalty'},
  revoke_safety_penalty:{permissions:['safety.penalties.revoke'],fixture:'active penalty with confirmation and valid reason'},
  correct_safety_penalty:{permissions:['safety.penalties.correct'],fixture:'active penalty, matching unused correction intent, and replacement/revocation permissions'},
  review_safety_appeal:{permissions:['safety.appeals.review'],fixture:'independent reviewer for a valid appeal, revision and permitted transition'},
  inspect_photo_evidence_recovery:{permissions:['reports.evidence.reconcile'],fixture:'isolated evidence reconciliation fixtures'},
  list_assigned_safety_attachments:{permissions:['safety.attachments.read'],operation:'p_kind',variants:['inquiry','appeal'],
    fixture:'ready attachments for a case assigned to the current reviewer'},
  claim_safety_orphan:{permissions:['safety.storage.recover'],fixture:'eligible unreferenced object and matching unused recovery intent'},
  begin_safety_orphan_recovery:{permissions:['safety.storage.recover'],fixture:'existing eligible unreferenced object without conflicting recovery'},
}

function reportGateApplicability(definition,fn,readSource) {
  if(!fn||!Object.hasOwn(reportOperationScopes,fn.name)) return null
  const gate=definition.gateSource?.find(item=>item.guard==='recovery_blocks_admin')
  if(!gate) return null
  const source=definition.gateSource[0]
  const spec=reportOperationScopes[fn.name]
  const body=readSource(source.file).split('\n').slice(source.line-1).join('\n').split(/\n\$\$;/)[0]
  assert.ok(fn.authenticated&&!fn.anon&&body.includes('member_private.report_operator(')&&
    spec.permissions.every(permission=>body.includes(permission)),'report permission source or grant changed: '+fn.name)
  const recovery=readSource(gate.file)
  assert.ok(recovery.includes('if member_private.recovery_blocks_admin(actor)'),'report recovery authorization gate drift')
  const normal=definition.condition==='normal'
  assert.ok(normal||recoveryBlockingStates.has(definition.condition),'report fixture recovery state invalid')
  assert.equal(definition.expected,normal?'allow':'deny','report gate expectation drift: '+definition.id)
  assert.ok(normal||definition.checks.includes('sqlstate_42501')&&definition.checks.includes('no_privileged_data'),
    'report gate missing denial assertions: '+definition.id)
  return {state:'report_admin_gate_conditions_reviewed',role:'authenticated_administrator',scope:'recovery_gate',
    permissions:spec.permissions,operation:spec.operation??fn.name,variants:spec.variants??[],
    prerequisites:['effective_current_admin_session','eligible_admin_matching_operation_permission',spec.fixture,
      ...(body.includes('require_recent_totp(')?['fresh_totp_proof']:[]),
      ...(normal?['normal_recovery_state']:['otherwise_authorized_actor_in_blocking_recovery_state'])],
    preconditionsToReviewSeparately:['each_operation_variant','complete_mutation_side_effects','intent_and_session_boundaries'],
  }
}



const memberMutationScopes={
  begin_photo_report:'current member eligible to report an approved visible peer photo',
  prepare_safety_attachment:'owner of the eligible inquiry or appeal with matching attachment reservation',
  reply_to_safety_appeal:'appeal owner, recent password proof, and pending supplementary response',
  report_date_invitation:'eligible participant with a valid chat session and report reason',
  submit_profile_report:'valid member session, reportable profile, operation id and permitted reason code',
  submit_safety_appeal:'penalty owner with recent password proof and a valid appeal submission',
  submit_support_inquiry:'current member with valid category, body, subject, and operation id',
}

function memberMutationApplicability(definition,fn,readSource) {
  if(!fn||!Object.hasOwn(memberMutationScopes,fn.name)) return null
  const source=definition.gateSource?.find(item=>item.authScope&&item.objectScope)
  if(!source) return null
  const body=readSource(source.file).split('\n').slice(source.line-1).join('\n').split(/\n\$\$;/)[0]
  assert.ok(fn.authenticated&&!fn.anon&&body.includes(source.authScope)&&body.includes(source.objectScope),
    'member mutation source or ACL changed: '+definition.id)
  const normal=definition.condition==='normal'
  assert.ok(normal||recoveryBlockingStates.has(definition.condition),'member mutation recovery state unknown')
  assert.ok(definition.expected==='allow'&&definition.checks.includes('no_administrator_privilege_used')&&
    definition.checks.includes('unrelated_fixture_unchanged'),'member mutation acceptance expectations changed')
  return {state:'member_mutation_scope_reviewed',role:'authenticated_member',
    scope:'eligible_member_mutation_without_administrative_privilege',operation:fn.name,
    prerequisites:[memberMutationScopes[fn.name],normal?'ordinary_member_context':
      'blocking_administrator_recovery_without_member_session_revocation'],
    preconditionsToReviewSeparately:['invalid_inputs','expired_or_revoked_member_session','complete_effect_snapshot'],
  }
}



const verificationFixtures={
  verification_action:{
    check_upload:['member',null,'active member and own request or new application','read_only'],
    reserve:['member',null,'eligible own application with allowed document type, MIME and size','document_reservation'],
    finalize:['member',null,'own uploading reservation with expected storage object present','verified_document_and_request_state'],
    cancel:['member',null,'own incomplete reservation with no completed submission','delete_pending_reservation'],
    cancel_done:['member',null,'own delete-pending unsubmitted document with storage object absent','deleted_reservation'],
    list:['administrator','verification.list','authorized workspace queue fixture','read_only'],
    assign:['administrator','verification.assign','eligible reviewer and assignable submitted request','assignment_and_audit'],
    authorize_sign:['administrator','verification.document.read','assigned submitted request with eligible document and audit reason','authorized_path_and_audit'],
    sign_result:['administrator','verification.document.read','assigned request with corresponding document and recorded signing outcome','signing_audit'],
    decide:['administrator','verification.decide','assigned in-review request with valid review decision','decision_and_audit'],
    resubmit:['administrator','verification.resubmit','assigned in-review request with valid resubmission reason','resubmission_and_audit'],
    delete:['administrator','verification.document.delete','eligible document with valid retention or user request reason','document_delete_pending_and_audit'],
    delete_result:['administrator','verification.document.delete','matching delete-pending document and storage outcome','document_delete_result_and_audit'],
    audit:['administrator','verification.audit.read','verification audit fixture and optional request scope','read_only'],
  },
  verification_workspace:{
    status:['member',null,'active member viewing own verification status','read_only'],
    queue:['administrator','verification.list','authorized reviewer with valid queue filters','read_only'],
    reviewers:['administrator','verification.assign','eligible verification reviewer directory','read_only'],
    detail:['administrator','verification.document.read','submitted request in reviewer scope','read_only'],
    read_result:['administrator','verification.document.read','assigned request and eligible document with recorded read outcome','document_read_audit'],
    unassign:['administrator','verification.assign','under-review request with removable assignment','assignment_and_audit'],
    decision:['administrator','verification.resubmit','assigned in-review request and permitted decision transition','decision_and_audit'],
  },
}

function verificationServiceApplicability(definition,fn,readSource) {
  const routes=verificationFixtures[fn?.name]
  const fixture=routes?.[definition.operation]
  if(!fixture||!definition.gateSource?.[0]?.file) return null
  const [actor,permission,prerequisite,effect]=fixture
  const file=definition.gateSource[0].file
  const source=readSource(file)
  const normal=definition.condition==='normal'
  assert.ok(definition.actor===actor&&fn.service_role&&!fn.anon&&!fn.authenticated,
    'verification operation actor or service grant changed: '+definition.id)
  assert.ok(source.includes("'"+definition.operation+"'")&&(!permission||source.includes(permission)),
    'verification operation permission source changed: '+definition.id)
  assert.ok(normal||recoveryBlockingStates.has(definition.condition),'verification service recovery state unknown')
  const expected=normal||actor==='member'?'allow':'deny'
  assert.equal(definition.expected,expected,'verification service expectation drift: '+definition.id)
  if(expected==='deny') assert.ok(definition.checks.includes('returns_null')&&
    definition.checks.includes('no_unauthorized_business_mutation'),'verification service denial assertions missing')
  return {state:'verification_service_scope_reviewed',role:actor,scope:'isolated_service_rpc_only',
    operation:definition.operation,permissions:permission===null?[]:
      definition.operation==='decision'?['verification.decide','verification.resubmit']: [permission],
    prerequisites:['service credential confined to isolated worker','explicit actor bound by caller',prerequisite,
      ...(normal?[]:[actor==='member'?'otherwise_eligible_member':'otherwise_authorized_admin_in_blocking_recovery'])],
    expectedEffect:expected==='allow'?effect:'no_protected_result_or_unauthorized_mutation',
    preconditionsToReviewSeparately:['http_caller_authorization','exact_effect_snapshot','session_and_intent_expiry_edges'],
  }
}



const delegatedAdminScopes={
  answer_support_inquiry:['support.inquiries.answer','own or unassigned eligible inquiry with valid answer','answer_and_assignment'],
  close_support_inquiry:['support.inquiries.answer','answered inquiry assigned to actor','inquiry_close'],
  read_support_inquiry:['support.inquiries.answer','own assigned or unassigned inquiry','read_only'],
  begin_verification_step_up:['verification.document.read or verification.document.delete','eligible document and matching requested operation','new_intent'],
  consume_verification_step_up:['verification.document.read or verification.document.delete','bound unused intent and fresh TOTP','intent_consumption'],
  check_verification_view:['verification.document.read','eligible matching assigned request/document and fresh TOTP','read_only'],
  begin_verification_mutation:['verification.assign, verification.resubmit or verification.decide','eligible request and operation payload','new_payload_bound_intent'],
  execute_verification_mutation:['verification.assign, verification.resubmit or verification.decide','eligible request, matching payload digest and bound unused intent','review_mutation_with_audit'],
  begin_attachment_read:['safety.attachments.read','ready attachment on assigned inquiry or appeal','new_intent'],
  authorize_attachment_read:['safety.attachments.read','assigned ready attachment with bound unused intent and fresh TOTP','intent_consumption'],
  complete_attachment_read:['safety.attachments.read','assigned ready attachment with already used matching intent and fresh TOTP','read_only'],
  read_report_evidence:['reports.evidence.read','assigned report with unexpired evidence, valid reason and fresh TOTP','evidence_read_audit'],
  authorize_photo_evidence:['reports.evidence.read','assigned report with ready photo evidence, valid reason and fresh TOTP','evidence_read_audit'],
}

const memberReadScopes={
  get_my_report_history:'caller report history',
  get_my_support_inquiries:'caller inquiry and reply projection',
  get_my_safety_notices:'caller non-revoked member-visible notices',
  list_my_safety_attachments:'caller eligible inquiry or appeal and ready attachments',
  read_my_safety_attachment:'caller ready attachment and verified case ownership',
  member_verification_badges:'target visible through member profile access rule',
}

function scopedReadOrDelegate(definition,fn,readSource) {
  if(!fn) return null
  const delegated=Object.hasOwn(delegatedAdminScopes,fn.name)?delegatedAdminScopes[fn.name]:null
  const member=Object.hasOwn(memberReadScopes,fn.name)?memberReadScopes[fn.name]:null
  if(!delegated&&!member) return null
  const source=definition.gateSource?.[0]
  if(!source) return null
  const body=readSource(source.file).split('\n').slice(source.line-1).join('\n').split(/\n\$\$;/)[0]
  if(delegated) assert.ok(source.gate&&body.includes(source.gate),'delegated RPC authorization marker changed')
  else assert.ok(definition.checks.includes('no_administrator_projection')&&definition.checks.includes('no_business_mutation'),
    'member read projection checks missing')
  assert.ok(fn.authenticated&&!fn.anon,'audited RPC role grant changed: '+definition.id)
  const normal=definition.condition==='normal'
  assert.ok(normal||recoveryBlockingStates.has(definition.condition),'audited RPC recovery state unknown')
  assert.equal(definition.expected,normal||member?'allow':'deny','audited RPC expectation changed: '+definition.id)
  const [permission,fixture,effect]=delegated??[null,member,'read_only']
  return {state:delegated?'delegated_admin_scope_reviewed':'member_projection_scope_reviewed',
    role:delegated?'authenticated_administrator':'authenticated_member',operation:fn.name,
    permission,prerequisites:[fixture,'live_eligible_actor_session',
      ...(normal?[]:[delegated?'otherwise_authorized_admin_in_blocking_recovery':'recovery_without_revoking_member_session'])],
    expectedEffect:definition.expected==='allow'?effect:'no_protected_projection_or_unauthorized_mutation',
    preconditionsToReviewSeparately:delegated?['counterpart_authorization_variant','exact_side_effect_snapshot','lease_and_session_timing']:[]}
}



const verificationHttpGateScopes={
  queue:['verification.list','eligible admin with valid queue filters','queue_projection'],
  reviewers:['verification.assign','eligible administrator and reviewer fixture','reviewer_projection'],
  detail:['verification.document.read','eligible submitted request within administrator scope','request_projection'],
  decision:['verification.decide or verification.resubmit','assigned request, valid transition and operation-bound intent','decision_and_audit'],
  unassign:['verification.assign','assigned request and operation-bound intent','assignment_and_audit'],
  list:['verification.list','submitted verification fixtures','request_list'],
  assign:['verification.assign','eligible administrator and assignable request','assignment_and_audit'],
  decide:['verification.decide','assigned submitted request and valid decision','decision_and_audit'],
  resubmit:['verification.resubmit','assigned submitted request and valid reason','resubmission_and_audit'],
  audit:['verification.audit.read','verification audit rows and matching request filter','audit_projection'],
}

function commonVerificationHttpApplicability(definition,route,readSource) {
  if(route?.boundary!=='common_administrator_gate'||
    !(definition.id.endsWith('@authorized_fixture')||definition.id.includes('@recovery:'))) return null
  const action=route.path.split('/').at(-1)
  const scope=verificationHttpGateScopes[action]
  assert.ok(scope,'HTTP gate has no reviewed action scope: '+definition.id)
  const file='server/verification.mjs'
  const source=readSource(file)
  assert.ok(source.includes("rpc('current_member_session_live')")&&source.includes("rpc('admin_mfa_session_ready')"),
    'HTTP common authorization RPCs changed')
  const normal=definition.condition==='authorized_fixture'
  assert.ok(normal||recoveryBlockingStates.has(definition.condition),'HTTP gate recovery state unknown')
  assert.equal(definition.expected,normal?'allow':'deny','HTTP gate expectation changed')
  const [permission,fixture,effect]=scope
  return {state:'http_common_gate_scope_reviewed',scope:'administrator_http_recovery_gate',role:'authenticated_administrator',
    operation:action,permission,fixture:route.mode==='review'&&action==='assign'?fixture+' and matching operation intent':fixture,
    prerequisites:['valid_request_body','live_session_and_valid_mfa_control','same_target_and_input',
      normal?'ordinary_administration_context':'otherwise_eligible_actor_in_blocking_recovery'],
    expectedEffect:normal?effect:'no_privileged_result_or_privileged_side_effect',
    preconditionsToReviewSeparately:['operation_validation_variants','side_effect_assertion_values','exact_expiry_edges']}
}


export function buildDefinitionReview(baseline,matrix,catalog,inventory,adapters,readSource){
  const original=index(baseline.definitions,'starting definition')
  assert.equal(original.size,1423,'starting definition count')
  const current=index(matrix.acceptance.definitions,'current definition')
  const http=index(adapters.http,'HTTP route')
  const rest=index(matrix.rest,'REST route')
  const storage=index(matrix.storage,'Storage route')
  const rpc=new Map(catalog.functions.map(fn=>[fn.schema+'.'+fn.name+'('+fn.arguments+')',fn]))
  const candidates=new Map()
  for(const candidate of matrix.acceptance.candidateDecisions){
    const references=new Set([candidate.definedCase,...(candidate.relatedCases??[])].filter(Boolean))
    for(const id of references){
      assert.ok(current.has(id),'candidate review references missing definition: '+id)
      if(!candidates.has(id)) candidates.set(id,[])
      candidates.get(id).push(candidate.id)
    }
  }
  for(const [id,initial] of original){
    assert.ok(current.has(id),'starting definition missing: '+id)
    assert.equal(current.get(id).stage,initial.stage,'starting definition stage changed: '+id)
  }
  const fingerprints=new Map()
  const entries=[...current.values()].map(definition=>{
    const {id,stage,route,condition,expected,checks,control,linkedAssertions,historicalEvidence,gateSource,...attributes}=definition
    assert.ok(stages.includes(stage),'definition stage unknown: '+id)
    assert.ok(typeof expected==='string'&&expected.length>0,'definition expected result missing: '+id)
    assert.ok(Array.isArray(checks)&&checks.length>0,'definition assertion missing: '+id)
    if(control) assert.equal(current.get(control)?.expected,'allow','definition control invalid: '+id)
    const fn=rpc.get(route)
    const rpcApplicability=restrictedRpcApplicability(definition,fn)
    const reportApplicability=reportGateApplicability(definition,fn,readSource)
    const memberApplicability=memberMutationApplicability(definition,fn,readSource)
    const serviceApplicability=verificationServiceApplicability(definition,fn,readSource)
    const delegatedApplicability=scopedReadOrDelegate(definition,fn,readSource)
    const relation=rest.get(route)
    const restApplicability=directRestApplicability(definition,relation)
    const rlsApplicability=rlsReadApplicability(definition,relation)
    const object=storage.get(route)
    const storageApplicability=directStorageApplicability(definition,object,catalog)
    const httpRoute=http.get(route)
    const httpApplicability=commonVerificationHttpApplicability(definition,httpRoute,readSource)
    const kind=fn?'rpc':relation?'rest':object?'storage':httpRoute?'http':
      route==='administration-ui'?'browser':route==='final-regression'?'regression':null
    assert.ok(kind,'definition review route unknown: '+id)
    const detail=detailEvidence(id,readSource)
    const source=detail?.source??gateSource??httpRoute?.locations??legacyReadinessSource(route,readSource)??
      (fn?inventory.functions[fn.schema+'.'+fn.name]:null)??
      (relation?inventory.relations[relation.target]:null)??
      (object?inventory.buckets[object.bucket]:null)??[]
    const semanticAttributes=Object.fromEntries(Object.entries(attributes)
      .filter(([name])=>!['implementation','execution','acceptance'].includes(name)))
    const key=JSON.stringify({stage,route,condition,expected,checks,control,attributes:semanticAttributes})
    if(!fingerprints.has(key)) fingerprints.set(key,[])
    const group=fingerprints.get(key)
    group.push(id)
    return {
      id,route,kind,stage,origin:original.has(id)?'starting':'added',candidateIds:candidates.get(id)??[],
      operation:definition.operation??relation?.operation??object?.operation??null,
      condition:condition??definition.boundary??null,expected,control:control??null,
      source,detail,rpcApplicability,reportApplicability,memberApplicability,serviceApplicability,delegatedApplicability,httpApplicability,rlsApplicability,restApplicability,storageApplicability,historicalEvidence:historicalEvidence??[],catalogRef:fn?route:relation?relation.target:object?object.bucket:null,
      applicability:httpApplicability?.state??delegatedApplicability?.state??serviceApplicability?.state??memberApplicability?.state??reportApplicability?.state??rpcApplicability?.state??rlsApplicability?.state??restApplicability?.state??storageApplicability?.state??(source.some(item=>item.line>0)?'source_linked_needs_review':'source_link_missing'),
      necessity:'pending',equivalenceGroup:group,
      assertionReview:linkedAssertions?.length?'partial_reference':'unlinked',
      implementation:linkedAssertions?.length?'partial_reference_not_complete':'unconfirmed',
      execution:'case_level_execution_unconfirmed',acceptance:'unassessed',
    }
  })
  const exactShapeGroups=[...fingerprints.values()].filter(items=>items.length>1)
  for(const entry of entries){
    entry.equivalence=entry.equivalenceGroup.length>1?'identical_definition_needs_review':'pending'
    delete entry.equivalenceGroup
  }
  const byStage=Object.fromEntries(stages.map(stage=>[stage,count(entries.filter(row=>row.stage===stage),'origin')]))
  assert.equal(Object.values(byStage).flatMap(Object.values).reduce((sum,n)=>sum+n,0),current.size,'definition review stage totals')
  const axes=['origin','applicability','necessity','equivalence','assertionReview','implementation','execution','acceptance']
  const startingPending=entries.filter(item=>item.origin==='starting'&&item.applicability!=='direct_route_conditions_reviewed')
  const startingIds=startingPending.map(item=>item.id).sort()
  const startingDigest=createHash('sha256').update(JSON.stringify(startingIds)).digest('hex')
  assert.equal(startingIds.length,841,'starting applicability cohort size drift')
  assert.equal(startingDigest,'1f179eb26a3194ca761ddfbbd3848f1c9732dcba512eb6a760361ea37acc7201',
    'starting applicability cohort IDs drift')
  const pendingById=startingPending.map(item=>({
    id:item.id,stage:item.stage,kind:item.kind,operation:item.operation,state:item.applicability,
    pendingReason:item.applicability==='source_linked_needs_review'?{
      rpc:'verify_actor_operation_variant_and_session_boundary',
      http:'verify_pre_service_authorization_and_operation_effects',
      storage:'verify_server_or_url_boundary',
      rest:'verify_route_specific_rls_conditions',
      browser:'verify_fixture_transition_and_visible_state',
      regression:'verify_required_final_commit_coverage',
    }[item.kind]:null,
  }))
  const startingApplicability={commit:'b0997e11754a98633f90e46c312cdbfd5e018d71',run:47822348136,
    idSha256:startingDigest,initial:startingIds.length,
    remaining:pendingById.filter(item=>item.pendingReason!==null).length,entries:pendingById}
  const reviewsByStage=Object.fromEntries(stages.map(stage=>{
    const rows=entries.filter(row=>row.stage===stage)
    return [stage,Object.fromEntries(axes.map(axis=>[axis,count(rows,axis)]))]
  }))
  return {baseline:{commit:baseline.commit,run:baseline.run,tracked:original.size},entries,exactShapeGroups,byStage,reviewsByStage,startingApplicability,
    totals:Object.fromEntries(axes.map(axis=>[axis,count(entries,axis)]))}
}

export function checkDefinitionReviewFailures(baseline,matrix,catalog,inventory,adapters,readSource){
  const defs=matrix.acceptance.definitions
  const test=definitions=>buildDefinitionReview(baseline,{...matrix,acceptance:{...matrix.acceptance,definitions}},
    catalog,inventory,adapters,readSource)
  const change=fields=>[{...defs[0],...fields},...defs.slice(1)]
  assert.throws(()=>test([...defs,defs[0]]),/current definition duplicate ID/)
  assert.throws(()=>test(defs.slice(1)),/starting definition missing|candidate review references missing/)
  assert.throws(()=>test(change({stage:'A1-①-e'})),/starting definition stage changed/)
  assert.throws(()=>test(change({expected:null})),/definition expected result missing/)
  assert.throws(()=>test(change({checks:[]})),/definition assertion missing/)
  assert.throws(()=>test(change({control:'missing-control'})),/definition control invalid/)
  assert.throws(()=>test(change({route:'unregistered-route'})),/definition review route unknown/)
  const restCase=defs.find(item=>item.condition?.startsWith('client_grant_missing:'))
  assert.ok(restCase,'REST grant fixture missing')
  assert.throws(()=>test(defs.map(item=>item===restCase?{...item,condition:'client_grant_missing:unexpected'}:item)),
    /invalid REST direct denial role/)
  const storageCase=defs.find(item=>item.id.includes('@direct_client_denial:'))
  assert.throws(()=>test(defs.map(item=>item===storageCase?{...item,role:'service_role'}:item)),
    /invalid Storage direct denial role/)
  const verificationCase=defs.find(item=>item.operation==='reserve'&&item.route.startsWith('public.verification_action('))
  assert.ok(verificationCase,'verification service fixture missing')
  assert.throws(()=>test(defs.map(item=>item===verificationCase?{...item,actor:'administrator'}:item)),
    /verification operation actor or service grant changed/)
  const reportCase=defs.find(item=>item.route.startsWith('public.issue_safety_penalty(')&&item.condition==='approved')
  assert.ok(reportCase,'report gate fixture missing')
  assert.throws(()=>test(defs.map(item=>item===reportCase?{...item,expected:'allow'}:item)),
    /report gate expectation drift/)
  const httpCase=defs.find(item=>item.id==='review:POST:/api/verification/queue@recovery:approved')
  assert.ok(httpCase,'HTTP recovery gate fixture missing')
  assert.throws(()=>test(defs.map(item=>item===httpCase?{...item,expected:'allow'}:item)),
    /HTTP gate expectation changed/)
  const memberCase=defs.find(item=>item.route.startsWith('public.get_my_report_history(')&&item.condition==='approved')
  assert.ok(memberCase,'member projection recovery fixture missing')
  assert.throws(()=>test(defs.map(item=>item===memberCase?{...item,expected:'deny'}:item)),
    /audited RPC expectation changed/)
  const fixture={...defs[0],id:'definition-review-equivalence-fixture'}
  assert.ok(test([...defs,fixture]).exactShapeGroups.some(group=>group.includes(fixture.id)),
    'identical definition is presented for review')
  const changedFixture={...fixture,checks:[...fixture.checks,'distinct_business_side_effect']}
  assert.ok(!test([...defs,changedFixture]).exactShapeGroups.some(group=>group.includes(fixture.id)),
    'different effects prevent exact-shape grouping')
}
