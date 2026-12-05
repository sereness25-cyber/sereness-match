import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

export function totpCode(secret) {
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let buffer=0, bits=0
  const key=[]
  for(const digit of secret.toUpperCase().replace(/=+$/,'')){
    const value=alphabet.indexOf(digit)
    assert.ok(value>=0,'valid authenticator encoding')
    buffer=(buffer<<5)|value
    bits+=5
    if(bits>=8){bits-=8;key.push((buffer>>bits)&255)}
  }
  const counter=Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30_000)))
  const digest=createHmac('sha1',Buffer.from(key)).update(counter).digest()
  const position=digest[digest.length-1]&15
  return String((digest.readUInt32BE(position)&0x7fffffff)%1_000_000).padStart(6,'0')
}

export async function enrollFixtureTotp(client) {
  const added=await client.auth.mfa.enroll({factorType:'totp'})
  assert.equal(added.error?.code,undefined,'authenticator enrolled in the isolated Auth instance')
  const verified=await client.auth.mfa.challengeAndVerify({factorId:added.data.id,code:totpCode(added.data.totp.secret)})
  assert.equal(verified.error?.code,undefined,'real Auth authenticator challenge accepted')
  const session=await client.auth.getSession()
  return JSON.parse(Buffer.from(session.data.session.access_token.split('.')[1],'base64url'))
}

