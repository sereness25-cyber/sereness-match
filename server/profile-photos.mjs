import { Buffer } from 'node:buffer'
import { createHash,randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { URL } from 'node:url'
import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'
import { readBody } from './verification.mjs'

const { Request, Response } = globalThis
const formats = new Map([['image/jpeg','jpeg'],['image/png','png'],['image/webp','webp']])
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const headers = { 'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff' }
class PhotoError extends Error {
  constructor(status) { super('profile photo unavailable'); this.status=status }
}

export function createProfilePhotoHandler({url,publishableKey,serviceKey}) {
  if (new URL(url).origin!=='http://127.0.0.1:54321' || !publishableKey?.startsWith('sb_publishable_') || !serviceKey)
    throw new Error('Invalid local profile photo configuration')
  const options={auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}}
  const auth=createClient(url,publishableKey,options)
  const server=createClient(url,serviceKey,options)
  const storage=server.storage.from('profile-photos')
  const json=(data,status=200)=>Response.json(data,{status,headers})
  return async request=>{
    try {
      const bearer=request.headers.get('authorization')?.match(/^Bearer ([^ ]+)$/i)
      if(!bearer) throw new PhotoError(401)
      const {data:{user},error}=await auth.auth.getUser(bearer[1])
      if(error || !user) throw new PhotoError(401)
      const route=new URL(request.url)
      const photo=route.searchParams.get('photo')
      const target=route.searchParams.get('target')??user.id
      const replacement=route.searchParams.get('replace')
      if([photo,target,replacement].some(id=>id!==null && !uuid.test(id))) throw new PhotoError(400)
      const authenticated=()=>createClient(url,publishableKey,{
        ...options,global:{headers:{Authorization:'Bearer '+bearer[1]}},
      })
      const session=await authenticated().rpc('current_member_session_live')
      if(session.error||session.data!==true)throw new PhotoError(401)
      const evidenceStorage=server.storage.from('report-photo-evidence')
      if(request.method==='POST'&&route.searchParams.has('evidence-read')){
        const body=JSON.parse((await readBody(request,2048)).toString('utf8'))
        const access=await authenticated().rpc('authorize_photo_evidence',{p_report:body.report,p_reason:body.reason})
        if(access.error||!access.data)throw new PhotoError(403)
        const object=await evidenceStorage.download(access.data.path)
        if(object.error)throw new PhotoError(404)
        const bytes=Buffer.from(await object.data.arrayBuffer())
        if(bytes.length!==access.data.bytes||createHash('sha256').update(bytes).digest('hex')!==access.data.sha256)
          throw new PhotoError(503)
        const readiness=await authenticated().rpc('admin_mfa_session_ready')
        if(readiness.error||readiness.data!==true)throw new PhotoError(403)
        return new Response(bytes,{headers:{...headers,'Content-Type':'image/webp'}})
      }
      if(request.method==='POST'&&photo&&route.searchParams.has('report')){
        const operation=route.searchParams.get('report')
        if(!uuid.test(operation))throw new PhotoError(400)
        const reservation=await authenticated().rpc('begin_photo_report',{p_photo:photo,p_operation:operation})
        if(reservation.error)throw new PhotoError(403)
        const id=reservation.data.evidence
        if(reservation.data.state==='ready')return json({id},201)
        const claim=await server.rpc('claim_photo_evidence',{p_evidence:id,p_actor:user.id})
        if(claim.error)throw new PhotoError(503)
        const pending=claim.data
        if(pending.state==='ready')return json({id},201)
        if(pending.state==='busy')throw new PhotoError(409)
        const finish=async fields=>{
          const result=await server.rpc('finish_photo_evidence',{p_evidence:id,p_lease:pending.lease,...fields})
          if(result.error||result.data!==true)throw new PhotoError(503)
        }
        try{
          let object=await evidenceStorage.download(pending.destination)
          if(object.error){
            const source=await storage.download(pending.source)
            if(source.error)throw new PhotoError(404)
            const upload=await evidenceStorage.upload(pending.destination,source.data,{
              upsert:false,contentType:'image/webp',cacheControl:'0',
            })
            object=upload.error?await evidenceStorage.download(pending.destination):source
          }
          if(object.error)throw new PhotoError(503)
          const bytes=Buffer.from(await object.data.arrayBuffer())
          if((await sharp(bytes,{failOn:'warning',limitInputPixels:16_000_000}).metadata()).format!=='webp')
            throw new PhotoError(415)
          await finish({p_sha:createHash('sha256').update(bytes).digest('hex'),p_bytes:bytes.length})
          return json({id},201)
        }catch(error){
          await finish({p_error:error?.status===404?'source_missing':error?.status===415?'integrity':'storage'}).catch(()=>{})
          throw error
        }

      }
      const call=async (action,params={})=>{
        const reply=await server.rpc('profile_photo_action',{actor:user.id,action,...params})
        if(reply.error) throw new PhotoError(503)
        return reply.data
      }
      const requireData=data=>{if(data===null) throw new PhotoError(404);return data}
      const remove=async path=>{
        if(!(await storage.remove([path])).error) await call('cleanup',{photo:path.split('/')[1].slice(0,-5)})
      }
      if(request.method==='GET') {
        if(!photo) return json(requireData(await call('list',{target,peer_view:route.searchParams.has('preview')})))
        const path=requireData(await call('download',{photo}))
        const image=await storage.download(path)
        if(image.error) throw new PhotoError(404)
        return new Response(image.data,{headers:{...headers,'Content-Type':'image/webp'}})
      }
      if(request.method==='DELETE' && photo) {
        const path=requireData(await call('retire',{photo}))
        await remove(path).catch(()=>{})
        return json({})
      }
      if(request.method==='PUT') {
        const body=JSON.parse((await readBody(request,2048)).toString('utf8'))
        if(![body.order,body.expected].every(values=>Array.isArray(values) && values.length<=6 &&
          values.every(id=>typeof id==='string' && uuid.test(id)))) throw new PhotoError(400)
        requireData(await call('reorder',{photo_order:body.order,expected_order:body.expected}))
        return json({})
      }
      if(request.method!=='POST') throw new PhotoError(405)
      requireData(await call('list',{target:user.id}))
      const format=formats.get(request.headers.get('content-type'))
      if(!format) throw new PhotoError(415)
      const input=await readBody(request,5*1024*1024)
      let bytes
      try {
        const image=sharp(input,{failOn:'warning',limitInputPixels:16_000_000})
        const metadata=await image.metadata()
        if(metadata.format!==format || (metadata.pages??1)!==1) throw new PhotoError(415)
        bytes=await image.autoOrient().resize({width:1600,height:1600,fit:'inside',withoutEnlargement:true})
          .webp({quality:82}).toBuffer()
      } catch { throw new PhotoError(415) }
      const id=randomUUID()
      const path=requireData(await call('reserve',{photo:id,replace_photo:replacement}))
      try {
        if((await storage.upload(path,bytes,{contentType:'image/webp',upsert:false,cacheControl:'0'})).error)
          throw new PhotoError(503)
        const result=requireData(await call('finalize',{photo:id,replace_photo:replacement}))
        if(result.retired) await remove(result.retired).catch(()=>{})
        return json({id},201)
      } catch (failure) {
        try {
          const abandoned=await call('cancel',{photo:id})
          if(abandoned) await remove(abandoned)
        } catch { /* Retiring objects remain tracked for recovery. */ }
        throw failure
      }
    } catch(error) {
      const status=error instanceof SyntaxError ? 400 : error?.status ?? 503
      return json({error:'profile photo unavailable'},status)
    }
  }
}

export function createProfilePhotoServer(config) {
  const handle=createProfilePhotoHandler(config)
  return createServer(async (incoming,outgoing)=>{
    try {
      const request=new Request(new URL(incoming.url,'http://127.0.0.1'),{
        method:incoming.method, headers:incoming.headers,
        ...(['POST','PUT'].includes(incoming.method)?{body:Readable.toWeb(incoming),duplex:'half'}:{}),
      })
      const response=await handle(request)
      outgoing.writeHead(response.status,Object.fromEntries(response.headers))
      outgoing.end(Buffer.from(await response.arrayBuffer()))
    } catch {
      outgoing.writeHead(400,headers).end()
    }
  })
}
