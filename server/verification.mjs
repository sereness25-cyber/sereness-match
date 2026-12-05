import { Buffer } from 'node:buffer'
import { createHash,randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { URL } from 'node:url'
import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'

const bucket = 'verification-documents'
const { Request, Response } = globalThis
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const formats = new Map([['image/jpeg', 'jpeg'], ['image/png', 'png']])
const actions = new Set(['list', 'assign', 'sign', 'decide', 'resubmit', 'delete', 'audit'])
const workspaceActions = new Set(['status','queue','reviewers','detail','decision','unassign','view','attachment-upload','attachment-read','orphan-recover','mfa-remove','mfa-recovery-execute'])
class RequestError extends Error {
  constructor(status) {
    super('verification request rejected')
    this.status = status
  }
}

export async function readBody(request, limit) {
  if (!request.body || Number(request.headers.get('content-length')) > limit) throw new RequestError(413)
  const reader = request.body.getReader()
  const chunks = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) {
        await reader.cancel()
        throw new RequestError(413)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, length)
}

async function validatedImage(request, maxBytes) {
  const mime = request.headers.get('content-type')
  const format = formats.get(mime)
  if (!format) throw new RequestError(415)
  const input = await readBody(request, maxBytes)
  let bytes
  try {
    const image = sharp(input, { failOn: 'warning', limitInputPixels: 16_000_000 })
    const metadata = await image.metadata()
    if (metadata.format !== format || (metadata.pages ?? 1) !== 1) throw new RequestError(415)
    // Full decode and re-encode strips EXIF, embedded profiles and trailing payloads.
    bytes = await image.autoOrient().toFormat(format).toBuffer()
  } catch {
    throw new RequestError(415)
  }
  if (bytes.byteLength > maxBytes) throw new RequestError(413)
  return { bytes, mime }
}

export function createVerificationHandler({
  url, publishableKey, serviceKey, maxBytes = 10 * 1024 * 1024, signedSeconds = 60,
  allowedMimeTypes = [...formats.keys()],
  workspaceOnly = false,
  enableIsolatedMfaRecovery = false,
}) {
  if (new URL(url).origin !== 'http://127.0.0.1:54321' || !publishableKey?.startsWith('sb_publishable_') || !serviceKey ||
      !Number.isInteger(signedSeconds) || signedSeconds < 1 || signedSeconds > 60 ||
      !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 10 * 1024 * 1024 ||
      allowedMimeTypes.length === 0 || allowedMimeTypes.some(type => !formats.has(type))) {
    throw new Error('Invalid local verification server configuration')
  }
  const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }
  const auth = createClient(url, publishableKey, options)
  const server = createClient(url, serviceKey, options)
  const storage = server.storage.from(bucket)
  const result = (data, status = 200) => Response.json(data, { status, headers: {
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
  } })

  return async request => {
    const key = randomUUID()
    try {
      if (request.method !== 'POST') throw new RequestError(405)
      const route = new URL(request.url)
      const action = route.pathname.replace(/^\/(?:api\/verification\/)?/, '')
      if (action !== 'submit' && !(workspaceOnly
        ? workspaceActions.has(action) || ['assign','audit','delete'].includes(action) : actions.has(action))) throw new RequestError(404)
      const bearer = request.headers.get('authorization')?.match(/^Bearer ([^ ]+)$/i)
      if (!bearer) throw new RequestError(401)
      const { data: { user }, error } = await auth.auth.getUser(bearer[1])
      if (error || !user) throw new RequestError(401)
      const userApi=createClient(url,publishableKey,{
        ...options,global:{headers:{Authorization:'Bearer '+bearer[1]}},
      })
      if(workspaceOnly){
        const active=await userApi.rpc('current_member_session_live')
        if(active.error||active.data!==true)throw new RequestError(401)
      }
      const requestId = route.searchParams.get('request')
      const documentId = route.searchParams.get('document')
      if ([requestId, documentId].some(id => id !== null && !uuid.test(id))) throw new RequestError(400)
      const call = async (operation, data = {}, rid = requestId, did = documentId) => {
        const reply = await server.rpc('verification_action', {
          p_actor: user.id, p_action: operation, p_request: rid, p_document: did, p_data: data, p_key: key,
        })
        if (reply.error) throw new RequestError(503)
        return reply.data
      }
      const requireData = data => {
        if (data === null) throw new RequestError(403)
        return data
      }
      const workspace = async (operation, args = {}) => {
        const reply = await server.rpc('verification_workspace', {
          actor: user.id, operation, target: requestId, document: documentId, args, request_key: key,
        })
        if (reply.error) throw new RequestError(503)
        return requireData(reply.data)
      }
      if(action==='attachment-upload'||action==='attachment-read'){
        const attachments=server.storage.from('safety-case-attachments')
        if(action==='attachment-upload'){
          const kind=route.searchParams.get('kind')
          const caseId=route.searchParams.get('case')
          const operation=route.searchParams.get('operation')
          const reply=route.searchParams.get('reply')
          if(!['inquiry','appeal'].includes(kind)||!uuid.test(caseId??'')||!uuid.test(operation??'')
            ||(reply!==null&&!uuid.test(reply)))throw new RequestError(400)
          const {bytes,mime}=await validatedImage(request,2*1024*1024)
          const digest=createHash('sha256').update(bytes).digest('hex')
          const prepared=await userApi.rpc('prepare_safety_attachment',{
            p_kind:kind,p_case:caseId,p_operation:operation,p_mime:mime,p_sha:digest,p_bytes:bytes.length,p_reply:reply,
          })
          if(prepared.error||!prepared.data)throw new RequestError(403)
          const id=prepared.data
          const written=await attachments.upload(id,bytes,{contentType:mime,upsert:false,cacheControl:'0'})
          if(written.error){
            const prior=await attachments.download(id)
            if(prior.error||createHash('sha256').update(Buffer.from(await prior.data.arrayBuffer())).digest('hex')!==digest)
              throw new RequestError(503)
          }
          const finished=await server.rpc('finish_safety_attachment',{p_id:id,p_owner:user.id})
          if(finished.error||finished.data!==true)throw new RequestError(503)
          return result({id},201)
        }
        const item=route.searchParams.get('id')
        if(!uuid.test(item??''))throw new RequestError(400)
        let input
        try{input=JSON.parse(await readBody(request,1024))}catch{throw new RequestError(400)}
        const intent=input?.intent
        if(intent!=null&&!uuid.test(intent))throw new RequestError(400)
        const allowed=await userApi.rpc(intent?'authorize_attachment_read':'read_my_safety_attachment',
          intent?{p_id:item,p_intent:intent}:{p_id:item})
        if(allowed.error||!allowed.data)throw new RequestError(403)
        const object=await attachments.download(item)
        if(object.error)throw new RequestError(404)
        const bytes=Buffer.from(await object.data.arrayBuffer())
        if(bytes.length!==allowed.data.bytes||createHash('sha256').update(bytes).digest('hex')!==allowed.data.sha256)
          throw new RequestError(503)
        const check=await userApi.rpc(intent?'complete_attachment_read':'read_my_safety_attachment',
          intent?{p_id:item,p_intent:intent}:{p_id:item})
        if(check.error||!check.data)throw new RequestError(403)
        if(intent){
          const logged=await server.rpc('record_safety_attachment_download',{p_id:item,p_intent:intent,p_actor:user.id})
          if(logged.error)throw new RequestError(503)
        }
        return new Response(bytes,{headers:{'Content-Type':allowed.data.mime,'Cache-Control':'private, no-store',
          'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}})
      }

      if (action === 'submit') {
        const kind = route.searchParams.get('kind')
        const type = route.searchParams.get('type')
        if (!['government_id', 'passport', 'driver_license', 'other'].includes(kind) ||
            (!requestId && !['age', 'identity'].includes(type))) throw new RequestError(400)
        if (workspaceOnly) {
          const status = await workspace('status')
          if (!['age','identity'].includes(type) || !['passport', 'driver_license'].includes(kind) ||
              (requestId && !status.requests.some(row=>row.id===requestId && row.verification_type===type &&
                row.status==='resubmit_required')) ||
              (type === 'age' && status.age_verified) || (type === 'identity' && status.identity_verified))
            throw new RequestError(403)
        }
        requireData(await call('check_upload'))
        if (!allowedMimeTypes.includes(request.headers.get('content-type'))) throw new RequestError(415)
        const { bytes, mime } = await validatedImage(request, maxBytes)
        const reserved = requireData(await call('reserve', { kind, type, mime, size: bytes.byteLength }))
        try {
          const uploaded = await storage.upload(reserved.path, bytes, { contentType: mime, upsert: false, cacheControl: '0' })
          if (uploaded.error) throw new RequestError(503)
          return result(requireData(await call('finalize', { kind }, reserved.request, reserved.document)), 201)
        } catch (failure) {
          // Mark before deleting. A lost finalization response must never delete a ready document.
          try {
            if (await call('cancel', {}, reserved.request, reserved.document)) {
              if (!(await storage.remove([reserved.path])).error) {
                await call('cancel_done', {}, reserved.request, reserved.document)
              }
            }
          } catch {
            // A persisted reservation permits reconciliation after a network or process failure.
          }
          throw failure
        }
      }
      let data
      try { data = JSON.parse(await readBody(request, 4096)) } catch (failure) {
        if (failure instanceof RequestError) throw failure
        throw new RequestError(400)
      }
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
          (action === 'assign' && !uuid.test(data.admin ?? ''))) throw new RequestError(400)

      if (action === 'mfa-recovery-execute') {
        if (!enableIsolatedMfaRecovery) throw new RequestError(404)
        const {request:recovery,intent}=data
        if (!uuid.test(recovery ?? '') || !uuid.test(intent ?? '')) throw new RequestError(400)
        const args={p_request:recovery,p_intent:intent}
        const started=await userApi.rpc('apply_admin_mfa_recovery_step',{...args,p_action:'execute'})
        if (started.error || started.data!=='executing') throw new RequestError(403)
        const workArgs={...args,p_executor:user.id}
        const work=await server.rpc('admin_mfa_recovery_auth_work',workArgs)
        if (work.error || !work.data) throw new RequestError(403)
        for (const factorId of work.data.factors) {
          try {
            const attempt=await server.auth.admin.mfa.deleteFactor({userId:work.data.actor,id:factorId})
            if (attempt.error) break
          } catch { break }
        }
        const finished=await server.rpc('finish_admin_mfa_recovery_work',workArgs)
        if (finished.error || finished.data!==true) throw new RequestError(503)
        return result({state:'reenroll'})
      }
      if (action === 'mfa-remove') {
        const {factor,intent}=data
        if (!uuid.test(factor ?? '') || !uuid.test(intent ?? '')) throw new RequestError(400)
        const allowed=await userApi.rpc('authorize_admin_mfa_removal',{p_factor:factor,p_intent:intent})
        if (allowed.data===true) {
          try {
            await globalThis.fetch(new URL('/auth/v1/factors/'+factor,url),{
              method:'DELETE',headers:{apikey:publishableKey,Authorization:'Bearer '+bearer[1]},
              signal:globalThis.AbortSignal.timeout(10000),
            })
          } catch { /* Completion checks the actual Auth state after an ambiguous failure. */ }
        }
        const done=await server.rpc('complete_admin_mfa_removal',{p_actor:user.id,p_factor:factor,p_intent:intent})
        if (done.error || done.data!==true) throw new RequestError(allowed.data===true?503:403)
        return result({removed:true})
      }
      if (workspaceOnly && ['queue','reviewers','detail','view','assign','unassign','decision','audit','delete'].includes(action)) {
        const readiness=await userApi.rpc('admin_mfa_session_ready')
        if (readiness.error || readiness.data!==true) throw new RequestError(403)
      }

      if (action === 'orphan-recover') {
        if (!uuid.test(data.object ?? '') || !uuid.test(data.intent ?? '')) throw new RequestError(400)
        const claim = await userApi.rpc('claim_safety_orphan', {p_object:data.object,p_intent:data.intent})
        if (claim.error || !claim.data) throw new RequestError(403)
        const {bucket,name,exists} = claim.data
        if (!['report-photo-evidence','safety-case-attachments'].includes(bucket)) throw new RequestError(503)
        if (exists) {
          // A request failure can still mean Storage committed the delete.
          try { await server.storage.from(bucket).remove([name]) } catch { /* Verify independently below. */ }
        }
        const finished = await server.rpc('finish_safety_orphan', {p_intent:data.intent})
        if (finished.error || finished.data !== true) throw new RequestError(503)
        return result({removed:true})
      }

      const authorizeDocument=async operation=>{
        if(!uuid.test(data.intent??''))throw new RequestError(403)
        const access=await userApi.rpc('consume_verification_step_up',{
          p_intent:data.intent,p_operation:operation,p_document:documentId,p_request:requestId,
        })
        if(access.error||access.data!==true)throw new RequestError(403)
      }

      if (action === 'view') {
        await authorizeDocument('verification.view')
        const { path } = requireData(await call('authorize_sign', { reason:'case_review' }))
        const image = await storage.download(path)
        if(!image.error){
          const check=await userApi.rpc('check_verification_view',{p_document:documentId,p_request:requestId})
          if(check.error||check.data!==true)throw new RequestError(403)
        }
        await workspace('read_result', { outcome:image.error ? 'failed' : 'success' })
        if(image.error) throw new RequestError(503)
        return new Response(image.data,{headers:{
          'Content-Type':image.data.type, 'Cache-Control':'private, no-store',
          'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff',
        }})
      }
      if (workspaceOnly && ['assign','unassign','decision'].includes(action)) {
        const {intent,...payload} = data
        if (!requestId || !uuid.test(intent ?? '')) throw new RequestError(403)
        const reply = await userApi.rpc('execute_verification_mutation',{
          p_action:action,p_request:requestId,p_payload:payload,p_intent:intent,
        })
        if (reply.error || reply.data === null) throw new RequestError(403)
        return result(reply.data)
      }
      if (workspaceActions.has(action)) return result(await workspace(action, data))
      if (action === 'sign') {
        const { path } = requireData(await call('authorize_sign', data))
        const signed = await storage.createSignedUrl(path, signedSeconds)
        requireData(await call('sign_result', { reason: data.reason, outcome: signed.error ? 'failed' : 'success' }))
        return result({ url: signed.data.signedUrl, expiresIn: signedSeconds })
      }
      if (action === 'delete') {
        if(workspaceOnly)await authorizeDocument('verification.delete')
        const { path } = requireData(await call('delete', data))
        if((await storage.remove([path])).error)throw new RequestError(503)
        requireData(await call('delete_result', data))
        return result({})
      }
      return result(requireData(await call(action, data)))
    } catch (error) {
      return result({ error: 'verification request rejected', requestId: key }, error instanceof RequestError ? error.status : 503)
    }
  }
}

export function createVerificationServer(config) {
  const handle = createVerificationHandler(config)
  return createServer(async (incoming, outgoing) => {
    try {
      const request = new Request(new URL(incoming.url, 'http://127.0.0.1'), {
        method: incoming.method, headers: incoming.headers,
        ...(incoming.method === 'POST' ? { body: Readable.toWeb(incoming), duplex: 'half' } : {}),
      })
      const response = await handle(request)
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      outgoing.end(Buffer.from(await response.arrayBuffer()))
    } catch {
      outgoing.writeHead(400, { 'Cache-Control': 'no-store' }).end()
    }
  })
}
