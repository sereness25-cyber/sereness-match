import type { SupabaseClient } from '@supabase/supabase-js'

const attemptKey = 'sereness-google-started-at'
const attemptMaxAge = 10 * 60_000

export type OAuthCallback = { code: string | null; cancelled: boolean }
export function captureOAuthCallback(): OAuthCallback | undefined {
  const url = new URL(location.href)
  const fragment = new URLSearchParams(url.hash.slice(1))
  if (fragment.has('token_hash') || fragment.has('type')) return
  const hasResponse = ['code','error','error_code','error_description','access_token','refresh_token']
    .some(key=>url.searchParams.has(key) || fragment.has(key))
  if (!hasResponse) return
  history.replaceState(null,'',url.pathname)
  return {
    code: url.searchParams.getAll('code').length===1 && !url.searchParams.has('error') && !fragment.has('error')
      ? url.searchParams.get('code') : null,
    cancelled: url.searchParams.get('error')==='access_denied' || fragment.get('error')==='access_denied',
  }
}

export async function isGoogleEnabled(endpoint: URL, key: string): Promise<boolean> {
  try {
    const response = await fetch(new URL('/auth/v1/settings',endpoint),{
      headers:{apikey:key}, credentials:'omit',redirect:'error',cache:'no-store',
      signal:AbortSignal.timeout(4000),
    })
    if (!response.ok) return false
    return (await response.json()).external?.google===true
  } catch { return false }
}

export async function startGoogleAuth(client: SupabaseClient, endpoint: URL, callback: string) {
  const {data,error} = await client.auth.signInWithOAuth({
    provider:'google', options:{
      redirectTo:callback, skipBrowserRedirect:true,
      queryParams:{prompt:'select_account'},
    },
  })
  if (error || !data.url) throw new Error('Google authorization unavailable')
  const target = new URL(data.url)
  if (target.origin!==endpoint.origin || target.pathname!=='/auth/v1/authorize' ||
      target.searchParams.get('provider')!=='google' || target.searchParams.get('redirect_to')!==callback ||
      target.searchParams.get('code_challenge_method')?.toLowerCase()!=='s256' ||
      !target.searchParams.get('code_challenge')) throw new Error('Unexpected authorization route')
  sessionStorage.setItem(attemptKey,String(Date.now()))
  location.assign(target.href)
}

export function clearGoogleAttempt(): boolean {
  const started = Number(sessionStorage.getItem(attemptKey))
  sessionStorage.removeItem(attemptKey)
  return started>0 && Date.now()>=started && Date.now()-started<=attemptMaxAge
}
