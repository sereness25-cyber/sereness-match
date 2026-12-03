import { resolve } from 'node:path'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const allowed = ['VITE_APP_MODE', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY', 'VITE_GOOGLE_AUTH_ENABLED', 'VITE_APPLE_AUTH_ENABLED']
  const env = loadEnv(mode, resolve('app'), 'VITE_')
  if (Object.keys(env).some(key => !allowed.includes(key)) ||
      (env.VITE_SUPABASE_PUBLISHABLE_KEY && !/^sb_publishable_[A-Za-z0-9_-]+$/.test(env.VITE_SUPABASE_PUBLISHABLE_KEY))) {
    throw new Error('公開用のVite環境変数だけを指定してください。設定値はログに表示されません。')
  }
  const demoBuild = mode === 'pages'
  const onlinePreview = mode === 'online-preview'
  const online = !demoBuild && (onlinePreview || env.VITE_APP_MODE === 'online')
  return {
    root: 'app',
    base: './',
    resolve: { preserveSymlinks: true },
    server: { proxy: {
      ...(process.env.SERENESS_PROFILE_PHOTO_PROXY === 'true' ? {'/api/profile-photos':'http://127.0.0.1:5183'} : {}),
      ...(process.env.SERENESS_VERIFICATION_PROXY === 'true' ? {'/api/verification':'http://127.0.0.1:5184'} : {}),
    }},
    plugins: online ? [{
      name: 'sereness-online-entry',
      transformIndexHtml: {
        order: 'pre',
        handler: html => html.replace('src="/entry.ts"', 'src="/online-entry.ts"')
          .replace('<head>', '<head><meta name="referrer" content="no-referrer">'),
      },
    }] : [],
    define: demoBuild || onlinePreview ? {
      'import.meta.env.VITE_APP_MODE': JSON.stringify(demoBuild ? 'demo' : 'online'),
      'import.meta.env.VITE_SUPABASE_URL': 'undefined',
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': 'undefined',
      'import.meta.env.VITE_GOOGLE_AUTH_ENABLED': 'undefined',
      'import.meta.env.VITE_APPLE_AUTH_ENABLED': 'undefined',
    } : {},
    build: { outDir: '../dist', emptyOutDir: true },
  }
})
