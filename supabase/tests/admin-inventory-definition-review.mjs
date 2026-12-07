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
    const relation=rest.get(route)
    const restApplicability=directRestApplicability(definition,relation)
    const object=storage.get(route)
    const storageApplicability=directStorageApplicability(definition,object,catalog)
    const httpRoute=http.get(route)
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
      source,detail,restApplicability,storageApplicability,historicalEvidence:historicalEvidence??[],catalogRef:fn?route:relation?relation.target:object?object.bucket:null,
      applicability:restApplicability?.state??storageApplicability?.state??(source.some(item=>item.line>0)?'source_linked_needs_review':'source_link_missing'),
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
  const reviewsByStage=Object.fromEntries(stages.map(stage=>{
    const rows=entries.filter(row=>row.stage===stage)
    return [stage,Object.fromEntries(axes.map(axis=>[axis,count(rows,axis)]))]
  }))
  return {baseline:{commit:baseline.commit,run:baseline.run,tracked:original.size},entries,exactShapeGroups,byStage,reviewsByStage,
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
  const fixture={...defs[0],id:'definition-review-equivalence-fixture'}
  assert.ok(test([...defs,fixture]).exactShapeGroups.some(group=>group.includes(fixture.id)),
    'identical definition is presented for review')
  const changedFixture={...fixture,checks:[...fixture.checks,'distinct_business_side_effect']}
  assert.ok(!test([...defs,changedFixture]).exactShapeGroups.some(group=>group.includes(fixture.id)),
    'different effects prevent exact-shape grouping')
}
