# Appleログインの開発環境設定

Phase 3-CのWeb実装はSupabase SDKのApple OAuthを使う。通常環境とローカルCIでプロバイダは既定無効。実際のApple Accountでの認証は、運営者が承認したHTTPS開発環境で行う。

## Apple Developerの準備

1. Apple Developerの Account で運営者の加入状況、Team ID、権限を確認する。実際の加入状況は未確認。Apple Developer Programの公表年会費は米ドル99または現地通貨相当で、税や免除条件は申込時に確認する。有料加入、権限の割り当て、ドメインの利用は運営者の承認を得る。Account Holderまたは管理権限を持つ担当者が Certificates, Identifiers & Profiles を操作する。
2. 開発用の明示的App IDを作り Sign in with Apple を有効にし、必要な場合は開発用Primary App IDを選択する。既存の本番App IDとのグループ化は別途判断する。
3. Identifiersで開発用Services IDを作成する。Sign in with Appleの設定でPrimary App IDに関連付け、Web認証用ドメインと、開発SupabaseのApple providerが表示するHTTPSコールバックを登録する。一般形は https://開発プロジェクトのホスト/auth/v1/callback 。Dashboardの実値を完全一致で登録する。
4. KeysでSign in with Apple用の鍵を登録し、Primary App IDを関連付ける。Key IDを控え、.p8は組織の秘密管理に格納する。

## クライアントシークレット

署名はES256、ヘッダーにKey ID、クレームの iss にTeam ID、sub にServices ID、aud に https://appleid.apple.com、iat に発行時刻、exp に期限を指定する。署名は組織管理の安全な環境で行う。期限はAppleが認める最長6か月以内とし、例として120日を候補にする。Key ID、所有者、期限のみを運用台帳に記録し、期限30・14・7日前に通知する。新シークレットを開発環境へ設定し、実接続で検証後、本番は別途承認を受けて切り替える。旧鍵は利用箇所確認後に処理する。秘密鍵、シークレット、コード、トークンはGitHub・VITE・画面共有・CIログに載せない。

## SupabaseとWebの接続

- 開発専用Supabaseで Authentication → Providers → Apple を開き、Services IDと署名済みクライアントシークレットを登録する。nonceチェックは有効のままにする。ローカルCLIの環境変数名は SERENESS_APPLE_SERVICES_ID と SERENESS_APPLE_CLIENT_SECRET だが、使い捨てCIのApple providerは無効を維持する。
- Authentication → URL Configurationで、承認済み開発WebのHTTPS Site URLと完全一致のアプリ復帰先を設定する。AppleからSupabaseへのコールバックと、Supabaseからアプリへの復帰先は別に管理する。AppleはlocalhostやIPアドレスのリターンURLを許可しない。
- 現在のアプリはループバックのSupabase接続先を許可する。実接続前に、運営者が承認した開発専用App・SupabaseのHTTPSオリジンを限定許可する変更をレビューする。ワイルドカード、汎用プロキシ、本番接続への切り替えは行わない。
- 開発用の公開フラグ VITE_APPLE_AUTH_ENABLED とSupabase providerの両方が有効なときにボタンが表示される。実接続と標準identity連携の安全性を確認するまで、通常環境のフラグを無効とする。

## 実接続の受入

- 新規・再ログイン、キャンセル、戻る、リロード、再起動、ログアウト、登録再開、停止・退会案内をPC・iPhone・Android/PWAで確認する。
- 「メールを非公開」でリレーアドレスのまま登録し、氏名の提供がない再ログインでも完了できることを確認する。氏名・メールは公開プロフィールへ転記しない。
- メール先行・Google先行と同一の確認済みメール、未確認メール、リレーアドレス、別のApple Account、Apple先行への認証方法追加を検証する。Supabaseの標準identity連携に委ねる。非公開メールが既存メールと異なる場合、自動一致を期待しない。正式な追加・解除は3-Fで再認証と所有確認を設計する。
- 不正state、必要なnonce、無効・再使用コード、不正な復帰先、期限切れシークレット、署名・有効期限を確認する。実データや認証情報を出力せず、ケースごとの成否だけを記録する。
- invalid_client はServices ID、Team ID、Key ID、期限・署名を確認する。リダイレクトエラーでは登録されたHTTPSコールバックを照合し、Appleボタンの準備中表示では公開フラグとprovider設定を確認する。

## メールリレー・解除・退会

メールリレーを使う通知は、Apple DeveloperのEmail Communicationで送信ドメインまたは送信元を登録し、実際の送信基盤のSPFとDKIMを確認してから架空の開発データで配信を検証する。本番配信は別工程。

Apple側の認証取消はSereness Matchの退会と別の事象とする。運用では署名・重複・対象識別を検証した通知と再認証の基盤を設計する。退会時は、保持が承認されたプロバイダトークンをサーバー側のみで扱いAppleの失効APIへ送る。取得できない場合は公式の手動失効案内と退会の完遂を設計する。Phase 3-Cではプロバイダトークンをブラウザに永続保存しない。トークン保持、通知受信、会員削除は退会工程で別途決定する。iOSアプリではネイティブ認証とnonce、復帰、セキュアストレージを別途検証する。

[SupabaseのApple OAuth](https://supabase.com/docs/guides/auth/social-sign-in/auth-apple) · [Apple Developer Program](https://developer.apple.com/programs/enroll/) · [Appleクライアントシークレット](https://developer.apple.com/documentation/signinwithapplerestapi/creating-a-client-secret) · [Appleメールリレー](https://developer.apple.com/documentation/signinwithapple/communicating-using-the-private-email-relay-service) · [Apple退会・トークン失効](https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple) · [公式ボタン](https://developer.apple.com/documentation/signinwithapple/displaying-sign-in-with-apple-buttons-on-the-web)
