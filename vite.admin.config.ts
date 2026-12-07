import { defineConfig, type UserConfig } from 'vite'
export default defineConfig(({ command }):UserConfig=>{
  const publicKey=process.env.LOCAL_PUBLISHABLE_KEY??''
  if(command==='serve' && publicKey && !/^sb_publishable_[A-Za-z0-9_-]+$/.test(publicKey))
    throw new Error('Use a local publishable key for the admin workspace')
  return {
  root: 'admin',
  base: './',
  resolve: { preserveSymlinks: true },
  define: {'import.meta.env.VITE_LOCAL_VERIFICATION_KEY':JSON.stringify(command==='serve'?publicKey:'')},
  server: { host: '127.0.0.1', fs: { strict: true },
    proxy: {
      ...(process.env.SERENESS_VERIFICATION_PROXY==='true' ? {'/api/verification':'http://127.0.0.1:5184'} : {}),
      ...(process.env.SERENESS_PROFILE_PHOTO_PROXY==='true' ? {'/api/profile-photos':'http://127.0.0.1:5183'} : {}),
    },
  },
  build: { outDir: '../dist-admin', emptyOutDir: true },
  }
})
