import { parsePhoneNumberWithError } from 'libphonenumber-js/max'

export function normalizeJapaneseMobile(input: string): string | undefined {
  const value = input.normalize('NFKC').trim()
  if (!/^\+?[0-9\s-]+$/.test(value)) return
  try {
    const parsed = parsePhoneNumberWithError(value, {defaultCountry:'JP',extract:false})
    if (parsed.country==='JP' && parsed.isValid() && parsed.getType()==='MOBILE') return parsed.number
  } catch { /* Invalid numbers never reach Auth. */ }
}

export function maskPhone(phone: string): string {
  return '+81 •••• ••'+phone.slice(-4)
}

export function smsError(code?: string): string {
  switch (code) {
    case 'over_sms_send_rate_limit': return '再送間隔または送信回数の上限に達しました。時間をおいてお試しください。'
    case 'over_request_rate_limit': return '試行回数の上限に達しました。時間をおいてお試しください。'
    case 'otp_expired': return '認証コードが一致しないか、期限切れです。入力を確認するか、再送してください。'
    case 'sms_send_failed': return '認証コードを送信できませんでした。時間をおいてお試しください。'
    case 'phone_provider_disabled': return 'SMS認証は現在利用できません。'
    default: return '認証できませんでした。入力内容と通信状況をご確認ください。'
  }
}
