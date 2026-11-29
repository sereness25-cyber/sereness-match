import assert from 'node:assert/strict'
import test from 'node:test'
import { maskPhone, normalizeJapaneseMobile } from '../app/sms-auth.ts'

test('normalizes Japanese mobile numbers and rejects invalid or non-mobile numbers',()=>{
  const expected='+819012345678'
  for (const input of ['090-1234-5678','09012345678',' ０９０－１２３４－５６７８ ','+81 90 1234 5678']) {
    assert.equal(normalizeJapaneseMobile(input),expected)
  }
  for (const input of ['03-1234-5678','+12025550123','invalid','0901234','09000000001 ext 7']) {
    assert.equal(normalizeJapaneseMobile(input),undefined)
  }
  assert.equal(maskPhone(expected),'+81 •••• ••5678')
})
