import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { chromium } from 'playwright-core'
import { createClient } from '@supabase/supabase-js'
import { exerciseEmailAuth } from './email-auth-browser.mjs'
import { exerciseOAuth } from './oauth-browser.mjs'

const build=new URL('../../dist-local-supabase/',import.meta.url)
const types={html:'text/html; charset=utf-8',js:'application/javascript',css:'text/css',svg:'image/svg+xml',png:'image/png',webmanifest:'application/manifest+json'}
const secrets=[process.env.LOCAL_SERVICE_KEY,process.env.LOCAL_NEW_SECRET_KEY].filter(Boolean)
assert.ok(secrets.length,'Expected a local test credential for artifact checking')
const assets=new URL('assets/',build)
for (const name of await readdir(assets)) {
  const content=await readFile(new URL(name,assets),'utf8')
  assert.ok(secrets.every(secret=>!content.includes(secret)),'Server credential found in browser bundle')
  assert.doesNotMatch(content,/sb_secret_[A-Za-z0-9_-]{12,}|sereness-v04/)
}

const server=createServer(async(req,res)=>{
  const path=new URL(req.url,'http://127.0.0.1').pathname.slice(1)
  try {
    if(!/^[\w./-]*$/.test(path)||path.includes('..')) throw Error('invalid path')
    const file=path||'index.html'
    res.setHeader('Content-Type',types[file.split('.').at(-1)]??'application/octet-stream')
    res.end(await readFile(new URL(file,build)))
  } catch {res.writeHead(404).end()}
})
await new Promise(resolve=>server.listen(5174,'127.0.0.1',resolve))
let browser
try {
  browser=await chromium.launch({channel:'chrome',headless:true})
  const page=await browser.newPage()
  const apiRequests=[]
  const localOrigin=new URL(process.env.VITE_SUPABASE_URL).origin
  assert.equal(localOrigin,'http://127.0.0.1:54321')
  const settingsResponse=await fetch(localOrigin+'/auth/v1/settings',{
    headers:{apikey:process.env.VITE_SUPABASE_PUBLISHABLE_KEY},
  })
  assert.ok(settingsResponse.ok)
  assert.equal((await settingsResponse.json()).external?.phone,false,'Phone Auth must be disabled')
  const localAdmin=createClient(localOrigin,process.env.LOCAL_SERVICE_KEY,{
    auth:{persistSession:false,autoRefreshToken:false},
  })
  const custom=await localAdmin.auth.admin.customProviders.listProviders()
  if (custom.error) assert.equal(custom.error.code,'feature_disabled')
  else assert.deepEqual(custom.data.providers,[])
  console.log('Local Auth custom providers: '+(custom.error?'disabled':'API reachable, no configured providers'))
  page.on('request',request=>{
    if(new URL(request.url()).origin===localOrigin) apiRequests.push(request)
  })
  await page.goto('http://127.0.0.1:'+server.address().port+'/')
  await page.getByText('ローカルSupabaseに接続しました。匿名アクセス制限を確認済みです。').waitFor({timeout:10000})
  assert.ok(apiRequests.some(request=>request.method()==='GET' && new URL(request.url()).pathname==='/rest/v1/profiles'))
  assert.equal(await page.getByRole('link',{name:'新規会員登録'}).count(),0)
  const line = page.getByRole('button',{name:'LINEで続ける（利用準備中）',exact:true})
  await line.waitFor()
  assert.ok(await line.isDisabled())
  assert.equal(await page.getByRole('button',{name:/電話番号で続ける/}).count(),0)
  await page.route(localOrigin+'/auth/v1/settings', route=>route.fulfill({
    headers:{'access-control-allow-origin':'*'},
    json:{external:{google:true,apple:true,line:true,'custom:line':true}},
  }))
  await page.reload()
  await line.waitFor()
  assert.ok(await line.isDisabled())
  await line.evaluate(button=>button.click())
  assert.ok(apiRequests.every(request=>{
    const url = new URL(request.url())
    return url.pathname!=='/auth/v1/authorize' && url.searchParams.get('grant_type')!=='pkce'
  }))
  console.log('Browser: local SDK connection, anonymous policy, and absence of server keys and demo fixtures passed.')
  await exerciseEmailAuth(browser,'http://127.0.0.1:'+server.address().port)
  await exerciseOAuth(browser,'http://127.0.0.1:'+server.address().port,'google')
  await exerciseOAuth(browser,'http://127.0.0.1:'+server.address().port,'apple')
} finally {
  await browser?.close()
  server.close()
}
