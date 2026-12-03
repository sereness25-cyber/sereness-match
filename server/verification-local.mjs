import process from 'node:process'
import { createVerificationServer } from './verification.mjs'

createVerificationServer({
  url:'http://127.0.0.1:54321',
  publishableKey:process.env.LOCAL_PUBLISHABLE_KEY,
  serviceKey:process.env.LOCAL_SERVICE_KEY,
  workspaceOnly:true,
}).listen(5184,'127.0.0.1')
