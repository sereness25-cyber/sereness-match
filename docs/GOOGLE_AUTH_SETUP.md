# Googleログインの開発環境設定

Phase 3-BはWeb版とループバックの開発用Supabaseを対象とする。運営者が下記を設定し、実接続結果とアカウント自動リンクを確認できるまでは、公開環境と通常の開発ビルドを無効のままにする。

## Google Cloudの操作

1. Google Cloud Consoleで開発専用プロジェクトを選ぶ。Google Auth Platformの Branding にアプリ名 Sereness Match、サポートアドレス、開発連絡先を設定する。
2. Audience で必要に応じて External / Testing を選び、運営者が承認したテスト用Googleアカウントを Test users に追加する。
3. Data Access に Supabase が必要とする openid、userinfo.email、userinfo.profile のみを設定する。連絡先、Drive、カレンダーなどは追加しない。
4. Clients で Web application のOAuthクライアントを作成する。Hosted開発環境のコールバックは Supabase Dashboard の Authentication → Providers → Google に表示される値をコピーする。ローカルCLIの場合は OAuth開始時に GoTrue が送る redirect_uri を使う。標準構成では http://127.0.0.1:54321/auth/v1/callback 。URLを同じ文字列で登録する。アプリへ戻る http://127.0.0.1:5174/ はGoogle側コールバックとは別。
5. 発行されたClient IDとClient Secretは承認された秘密管理手段へ保存する。

## Supabaseとアプリの操作

- ローカルでは SERENESS_GOOGLE_CLIENT_ID と SERENESS_GOOGLE_CLIENT_SECRET をCLIのシェル環境から渡し、作業ツリーの supabase/config.toml で auth.external.google.enabled を一時的に true にしてローカルスタックを起動する。この変更をコミットしない。nonceチェックの無効化は行わない。
- Hostedの開発環境を準備する場合は、開発専用プロジェクトの Google provider に ID と Secret を設定し、AuthenticationのURL ConfigurationでHTTPSのSite URLと完全一致の許可リストを設定する。現在のアプリの接続先はループバックに限定される。HostedでのWeb検証には、承認済み開発ホストを限定許可する別変更が必要。
- app/.env.local に既存の VITE_APP_MODE=online、VITE_SUPABASE_URL、VITE_SUPABASE_PUBLISHABLE_KEY と VITE_GOOGLE_AUTH_ENABLED=true を設定する。後者は公開可能な機能フラグ。秘密情報をVITE設定、Git、ブラウザ、CIログやスクリーンショットに貼らない。
- npm run dev -- --host 127.0.0.1 --port 5174 を使用する。実テストが終わったらローカルフラグとプロバイダ設定を戻す。

## 実接続の受入

| ケース | 確認項目 |
|---|---|
| 新規Google／再ログイン | Googleでアカウント選択、同意、初回フォーム、再読み込み・再開、ホーム、ログアウト。同じGoogle IDで再ログインすると同じ会員ID |
| メール登録済み＋同じ確認済みメール | Supabase標準の連携で同じUUID。プロフィール、ポイント、契約、会話に移行・上書きがない |
| 未確認メールと一致 | 未確認資格情報が既存会員へのログインを可能にしないことを確認。Supabaseの未確認identityの処理と実際のUUIDを記録 |
| Google先行＋メール追加 | 公開の追加画面は3-F。開発環境で本人再認証とメール所有確認を設計・検証し、別会員の自動統合が発生しないことを確認 |
| 別Googleアカウント | 確認済み所有情報が異なるアカウントは別UUID。選択をやり直せる |
| キャンセル・失効・不整合 | 許可拒否、戻る、state不一致、コード再利用、許可外URL、期限切れ。URLとログに残る認証情報を検査 |
| 保護 | 停止会員、RLS、生年月日、年齢・本人確認、管理者権限の境界。実名・写真・メールの自動公開なし |
| 端末 | PC、iPhone・Androidブラウザ、PWA。ブラウザ再起動、セッション更新とログアウト。Capacitorの復帰はアプリ化で検証 |

Supabaseの標準動作は検証済み情報を使った同一メールidentity連携と、未確認identityへの対策を備える。アプリ独自のメール照合やデータ移行は追加していない。実測がAUTH.mdの方針と矛盾する場合はフラグを戻す。Phase 3-Fでは追加・解除、最後の方法の保護、再認証を扱う。

redirect_uri_mismatch はスキーム、ホスト、ポート、パスを照合する。access_denied はテストユーザー設定と同意画面を確認する。画面が利用準備中の場合は公開フラグと開発Supabaseの provider 設定の両方を確認する。ログ共有前に認証コード、リフレッシュトークン、クライアントシークレットを除去する。

参考資料 [Supabase Google設定](https://supabase.com/docs/guides/auth/social-sign-in/auth-google) · [Supabase identity連携](https://supabase.com/docs/guides/auth/auth-identity-linking) · [Googleブランドガイド](https://developers.google.com/identity/branding-guidelines) · [使用したGoogle公式ロゴ](https://developers.google.com/static/identity/images/g-logo.png)
