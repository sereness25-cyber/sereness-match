import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'
import { createVerificationServer } from '../../server/verification.mjs'

const { LOCAL_API_URL: url, LOCAL_DB_URL: db, LOCAL_PUBLISHABLE_KEY: publishableKey, LOCAL_SERVICE_KEY: serviceKey } = process.env
assert.equal(new URL(url).origin, 'http://127.0.0.1:54321')
assert.equal(new URL(db).host, '127.0.0.1:54322')
const options = { auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, serviceKey, options)
const anon = createClient(url, publishableKey, options)
const sql = statement => execFileSync('psql', [db, '-v', 'ON_ERROR_STOP=1', '-At', '-c', statement], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
}).trim()
const quote = value => {
  assert.match(value, /^[a-f0-9-]{36}$/)
  return "'" + value + "'"
}
const ok = (reply, label) => {
  assert.equal(reply.error, null, label)
  return reply.data
}
const fixture = async handle => {
  const email = 'verification-' + handle + '@example.com'
  const password = randomUUID() + '-fixture'
  const { user } = ok(await service.auth.admin.createUser({ email, password, email_confirm: true }), 'create fixture')
  const client = createClient(url, publishableKey, options)
  const { session } = ok(await client.auth.signInWithPassword({ email, password }), 'login fixture')
  sql('insert into public.accounts(id,status) values(' + quote(user.id) + ",'active')")
  return { id: user.id, client, token: session.access_token }
}
const [owner, other, stopped, withdrawn, reviewer, unassigned] = await Promise.all(
  ['owner', 'other', 'stopped', 'withdrawn', 'reviewer', 'unassigned'].map(fixture),
)
sql("update public.accounts set status='suspended' where id=" + quote(stopped.id))
sql("update public.accounts set status='withdrawn' where id=" + quote(withdrawn.id))
sql("insert into public.admin_roles(code,name) values ('verification_fixture','Fictional reviewer')")
sql("insert into public.admin_role_permissions select r.id,p.id from public.admin_roles r cross join public.admin_permissions p where r.code='verification_fixture' and p.code like 'verification.%'")
const reviewerId = sql("insert into public.admins(auth_user_id,display_name,role_id,is_active) select " + quote(reviewer.id)
  + ",'Fictional assigned',id,true from public.admin_roles where code='verification_fixture' returning id").split('\n')[0]
sql("insert into public.admins(auth_user_id,display_name,role_id,is_active) select " + quote(unassigned.id)
  + ",'Fictional unassigned',id,true from public.admin_roles where code='verification_fixture'")

assert.equal(sql("select public::text from storage.buckets where id='verification-documents'"), 'false')
assert.equal(sql("select count(*) from pg_policies where schemaname='storage' and policyname in ('verification_objects_deny','verification_bucket_deny') and permissive='RESTRICTIVE'"), '2')
assert.equal(sql("select (not has_function_privilege('authenticated','public.verification_action(uuid,text,uuid,uuid,jsonb,uuid)','execute'))::text"), 'true')
assert.equal(sql("select (not has_table_privilege('authenticated','public.audit_logs','UPDATE'))::text"), 'true')

const server = createVerificationServer({ url, publishableKey, serviceKey, signedSeconds: 3, maxBytes: 65536 })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#abcdef' } }).png().toBuffer()
const jpeg = await sharp(png).jpeg().withMetadata({ density: 150 }).toBuffer()
const post = async (actor, route, body, mime = 'application/json') => {
  const response = await fetch(origin + route, {
    method: 'POST', body: mime === 'application/json' ? JSON.stringify(body) : body,
    headers: { 'Content-Type': mime, ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}) },
  })
  return { status: response.status, data: await response.json() }
}
const expect = async (response, status, label) => {
  const result = await response
  assert.equal(result.status, status, label)
  return result.data
}
const upload = (actor, suffix = '', bytes = jpeg, mime = 'image/jpeg') =>
  post(actor, '/submit?type=age&kind=passport' + suffix, bytes, mime)
const review = (actor, action, item, body) =>
  post(actor, '/' + action + '?request=' + item.request + '&document=' + item.document, body)
const bucket = service.storage.from('verification-documents')

try {
  await expect(upload(null), 401, 'anonymous upload')
  await expect(upload(stopped), 403, 'stopped upload')
  await expect(upload(withdrawn), 403, 'withdrawn upload')
  await expect(upload(owner, '', jpeg, 'image/gif'), 415, 'invalid MIME')
  await expect(upload(owner, '', png, 'image/jpeg'), 415, 'MIME spoof')
  await expect(upload(owner, '', jpeg.subarray(0, 40)), 415, 'corrupt image')
  await expect(upload(owner, '', Buffer.alloc(65537)), 413, 'test size cap')
  const pending = sql("insert into public.verification_requests(user_id,verification_type) values(" +
    quote(owner.id) + ",'age') returning id").split('\n')[0]
  const submissions = await Promise.all([upload(owner), upload(owner)])
  assert.deepEqual(submissions.map(item => item.status).sort(), [201, 403], 'single concurrent submission')
  let age = submissions.find(item => item.status === 201).data
  assert.equal(age.request, pending, 'retry resumes an unsubmitted request')
  await expect(upload(other, '&request=' + age.request), 403, 'other request upload')
  await expect(upload(owner, '&request=' + age.request), 403, 'cannot overwrite')
  assert.equal(sql('select (age_verified_at is null)::text from public.accounts where id=' + quote(owner.id)), 'true')
  const leaked = await other.client.rpc('verification_action', { p_actor: owner.id, p_action: 'reserve' })
  assert.ok(leaked.error, 'direct RPC rejected')
  const path = [owner.id, age.request, age.document].join('/')
  for (const actor of [anon, owner.client, other.client, stopped.client, reviewer.client]) {
    const storage = actor.storage.from('verification-documents')
    assert.ok((await storage.download(path)).error, 'direct object download prohibited')
    assert.ok((await storage.createSignedUrl(path, 60)).error, 'direct signing prohibited')
    const listed = await storage.list(owner.id + '/' + age.request)
    assert.ok(listed.error || listed.data.length === 0, 'direct list empty or denied')
    assert.ok((await storage.upload(path, jpeg, { contentType: 'image/jpeg', upsert: true })).error, 'direct storage write denied')
    await storage.remove([path])
  }
  assert.ok(!(await fetch(bucket.getPublicUrl(path).data.publicUrl)).ok, 'public URL fails')
  const listed = await expect(post(reviewer, '/list', {}), 200, 'review queue')
  assert.ok(listed.some(row => row.id === age.request && row.document_ids.includes(age.document)))
  const assign = item => review(reviewer, 'assign', item, { admin: reviewerId, reason: 'queue_assignment' })
  const sign = actor => review(actor, 'sign', age, { reason: 'case_review' })
  const decision = (actor, item) => review(actor, 'decide', item, { status: 'approved', reason: 'decision' })
  await expect(assign(age), 200, 'assignment')
  await expect(sign(other), 403, 'member signing denied')
  await expect(sign(unassigned), 403, 'unassigned signing denied')
  await expect(decision(owner, age), 403, 'self approval denied')
  await expect(decision(unassigned, age), 403, 'unassigned approval denied')
  const { url: temporary } = await expect(sign(reviewer), 200, 'assigned signing')
  const downloaded = await fetch(temporary)
  assert.equal(downloaded.status, 200, 'signed download')
  assert.equal((await sharp(Buffer.from(await downloaded.arrayBuffer())).metadata()).exif, undefined, 'EXIF stripped')
  assert.ok(!(await fetch(temporary.replace(age.document, randomUUID()))).ok, 'path tamper')
  sql("delete from public.admin_role_permissions where permission_id=(select id from public.admin_permissions where code='verification.document.read') and role_id=(select id from public.admin_roles where code='verification_fixture')")
  await expect(sign(reviewer), 403, 'revoked permission denies new URLs')
  await delay(4100)
  assert.ok(!(await fetch(temporary)).ok, 'expired signed URL')
  sql("insert into public.admin_role_permissions select r.id,p.id from public.admin_roles r cross join public.admin_permissions p where r.code='verification_fixture' and p.code='verification.document.read'")
  await expect(review(reviewer, 'resubmit', age, { reason: 'resubmission' }), 200, 'request resubmission')
  const replacement = await expect(upload(owner, '&request=' + age.request), 201, 'resubmission')
  assert.notEqual(replacement.document, age.document)
  await expect(review(reviewer, 'delete', age, { reason: 'retention' }), 200, 'discard prior file')
  assert.equal(sql('select status from public.verification_documents where id=' + quote(age.document)), 'deleted')
  age = replacement
  await expect(assign(age), 200, 'assign resubmission')
  const reviews = await Promise.all([decision(reviewer, age), decision(reviewer, age)])
  assert.deepEqual(reviews.map(item => item.status).sort(), [200, 403], 'single concurrent approval')
  assert.equal(sql('select (age_verified_at is not null and identity_verified_at is null)::text from public.accounts where id=' + quote(owner.id)), 'true')
  const identity = await expect(post(owner, '/submit?type=identity&kind=passport', png, 'image/png'), 201, 'identity upload')
  await expect(assign(identity), 200, 'assign identity')
  await expect(decision(reviewer, identity), 200, 'approve identity independently')
  assert.equal(sql('select (age_verified_at is not null and identity_verified_at is not null)::text from public.accounts where id=' + quote(owner.id)), 'true')
  const events = await expect(post(reviewer, '/audit', {}), 200, 'audit access')
  assert.ok(events.some(e => e.action === 'verification_sign' && e.outcome === 'success' && e.request_key))
  assert.ok(events.some(e => e.action === 'verification_sign' && e.outcome === 'denied'))
  assert.equal(events.filter(e => e.action === 'verification_decide' && e.outcome === 'success').length, 2)
  assert.ok(!JSON.stringify(events).includes(temporary))
  assert.ok(!JSON.stringify(events).includes(reviewer.token))
  assert.ok(!JSON.stringify(events).includes(serviceKey))
  assert.ok((await reviewer.client.from('audit_logs').update({ outcome: 'failed' }).eq('id', events[0].id)).error)
  assert.ok((await reviewer.client.from('audit_logs').delete().eq('id', events[0].id)).error)
  await expect(post(owner, '/audit', {}), 403, 'owner audit denied')
  console.log('Phase 2-D SQL, authenticated API, private Storage, image validation, signing and audit passed.')
} finally {
  await new Promise(resolve => server.close(resolve))
}
