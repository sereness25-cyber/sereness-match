import { readConfig } from './config'
import { showStartupNotice } from './startup-notice'
import { captureOAuthCallback } from './oauth-auth'

const config = readConfig({
  VITE_APP_MODE: 'online',
  VITE_SUPABASE_URL: import.meta.env.VITE_SUPABASE_URL,
  VITE_SUPABASE_PUBLISHABLE_KEY: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
})
const oauth = captureOAuthCallback()
showStartupNotice(config.mode === 'online')

if (config.mode === 'online' && config.endpoint && config.publicKey) {
  const status = document.querySelector('[role="status"]')
  if (status) status.textContent = 'ローカルSupabaseへの接続を確認しています。'
  const endpoint = config.endpoint
  const key = config.publicKey
  void import('./supabase').then(({ verifyLocalConnection }) => verifyLocalConnection(endpoint, key))
    .then(async ready => {
      if (status) status.textContent = ready
        ? 'ローカルSupabaseに接続しました。匿名アクセス制限を確認済みです。'
        : 'ローカルSupabaseの接続またはアクセス制限を確認できませんでした。'
      const main = document.querySelector('main')
      if (ready && main) {
        const { mountEmailAuth } = await import('./email-auth')
        await mountEmailAuth(endpoint, key, main, {
          google: import.meta.env.VITE_GOOGLE_AUTH_ENABLED==='true',
          apple: import.meta.env.VITE_APPLE_AUTH_ENABLED==='true',
        }, oauth, import.meta.env.VITE_SMS_TEST_ENABLED==='true')
      }
    }).catch(() => {
      if (status) status.textContent = 'ローカルSupabaseの接続を確認できませんでした。'
    })
}
