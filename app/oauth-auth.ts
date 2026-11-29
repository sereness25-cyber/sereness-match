import type { SupabaseClient } from '@supabase/supabase-js'

const attemptKey = 'sereness-oauth-attempt'
const attemptMaxAge = 10 * 60_000

export type OAuthProvider = 'google' | 'apple'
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

export async function enabledOAuthProviders(endpoint: URL, key: string): Promise<Set<OAuthProvider>> {
  const enabled = new Set<OAuthProvider>()
  try {
    const response = await fetch(new URL('/auth/v1/settings',endpoint),{
      headers:{apikey:key}, credentials:'omit',redirect:'error',cache:'no-store',
      signal:AbortSignal.timeout(4000),
    })
    if (response.ok) {
      const external = (await response.json()).external
      for (const provider of ['google','apple'] as const) {
        if (external?.[provider]===true) enabled.add(provider)
      }
    }
  } catch { /* Provider controls stay disabled when settings are unavailable. */ }
  return enabled
}

export async function startOAuth(client: SupabaseClient, provider: OAuthProvider, endpoint: URL, callback: string) {
  const {data,error} = await client.auth.signInWithOAuth({
    provider, options:{
      redirectTo:callback, skipBrowserRedirect:true,
      ...(provider==='google' ? {queryParams:{prompt:'select_account'}} : {}),
    },
  })
  if (error || !data.url) throw new Error('Authorization unavailable')
  const target = new URL(data.url)
  if (target.origin!==endpoint.origin || target.pathname!=='/auth/v1/authorize' ||
      target.searchParams.get('provider')!==provider || target.searchParams.get('redirect_to')!==callback ||
      target.searchParams.get('code_challenge_method')?.toLowerCase()!=='s256' ||
      !target.searchParams.get('code_challenge')) throw new Error('Unexpected authorization route')
  sessionStorage.setItem(attemptKey,provider+':'+Date.now())
  location.assign(target.href)
}

export function clearOAuthAttempt(): OAuthProvider | undefined {
  const [provider, timestamp] = (sessionStorage.getItem(attemptKey) ?? '').split(':')
  sessionStorage.removeItem(attemptKey)
  const elapsed = Date.now() - Number(timestamp)
  if ((provider==='google' || provider==='apple') && elapsed>=0 && elapsed<=attemptMaxAge) return provider
}
