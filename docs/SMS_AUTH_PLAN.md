# Phase 3-E SMS認証 実装計画

運営者承認後に着手。今回はコード実装・SMS実送信・契約を扱わない。

## 認証と会員管理

- Supabase Authの signInWithOtp / verifyOtp を使用。検証済みの電話番号と既存のAuth UUIDを使う。既存のメール必須ガードを分離し、電話のみの会員を許可する条件と既存メール会員の互換性を仕様・SQL・APIで検証する。メールと電話が一致するなどの推測で会員を統合しない。別認証の追加は3-Fに従う。
- 日本の携帯番号は国番号JPを既定に、全角数字と表記用区切りを正規化し、保守されている電話番号ライブラリで検証してE.164へ変換する。国内表記の先頭0は国際表記で除く。固定電話・SMSを受けられない番号、目的外の国、回線種別と番号再割り当てへの対策を決める。
- 初期案は6桁、5分有効、再送間隔60秒、認証試行5回、番号ごとに1日5送信。閾値は承認後に確定する。Supabaseの標準設定で対応する範囲と、Auth Hookや外部送信制限が必要な範囲を比較し、直接APIで制限を回避できないことを検証する。CAPTCHA、IPと番号単位の速度制限、国内宛制限、予算上限と送信異常アラートを組み合わせる。コード・完全な電話番号・鍵をログに出さない。
- 最初はSupabaseの固定テスト番号・コードで、重複、無効、有効期限、再送、試行・予算上限、停止会員、RLS、再開、既存メール認証を検証する。

## 事業者比較

| 候補 | 検討事項 |
|---|---|
| Twilio | Supabase対応。Programmable Messagingの日本宛公表例は長番号・英数字送信者IDで1セグメント米ドル0.089、ショートコード米ドル0.08。1,000セグメントで米ドル80〜89の例に、番号料や通信事業者料金等を加算。Verifyを使う場合は認証成功料と送信単価を別途確認 |
| Vonage | Supabase対応。日本向けの送信者ID・ルート・到達率、SMS APIとVerifyの成功料・送信料を分けて見積もる。日本向け確定単価は未取得 |
| その他 | Supabaseが挙げるMessageBirdなどを、日本宛配信、番号と送信者IDの条件、費用、契約と障害時の対応で比較 |

契約前に対象の日本キャリア、送信者IDの登録、到達率、再送を含む費用を確認する。実送信テストは別途承認後の非本番で行う。SMSの所有確認を年齢確認・本人確認に流用しない。

[Supabase電話認証と模擬テスト](https://supabase.com/docs/guides/auth/phone-login) · [Twilio日本向けSMS料金](https://www.twilio.com/en-us/sms/pricing/jp) · [Twilio Verify料金](https://www.twilio.com/ja-jp/verify/pricing) · [Vonage SMS料金](https://www.vonage.com/communications-apis/sms/pricing/) · [Vonage Verify料金](https://www.vonage.com/communications-apis/verify/pricing/)

## Phase 3-Eの検証範囲

既存Auth UUID、固定テストOTP、画面・標準Auth制限の検証を実施。メール必須条件は保全し、方式Aを検証用SQLに分離。契約・費用・送信強制停止・本番条件は [設定手順](SMS_AUTH_SETUP.md) · [事業者比較](SMS_PROVIDER_COMPARISON.md)。
