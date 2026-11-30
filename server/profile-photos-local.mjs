import process from 'node:process'
import { createProfilePhotoServer } from './profile-photos.mjs'

createProfilePhotoServer({
  url:'http://127.0.0.1:54321',
  publishableKey:process.env.LOCAL_PUBLISHABLE_KEY,
  serviceKey:process.env.LOCAL_SERVICE_KEY,
}).listen(5183,'127.0.0.1')
