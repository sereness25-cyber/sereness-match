# Phase 3 認証開発計画

メール認証を先行し、各ログイン方法は共通の Supabase Auth UUID に結び付ける。Phase 2-Eの設定・足あとPR、飲みとも仕様PRと独立にレビューする。

## 3-A メール認証

ローカルではメール確認を有効化し、Mailpitでメールを受信する。メールテンプレートのリンクは短命の一回用 token_hash をフラグメントに渡し、アプリは認証APIへ渡す前にアドレスバーから取り除く。公開環境は承認後にHTTPSのSite URLと厳密なリダイレクト許可リスト、承認済み利用規約・プライバシーポリシー、SMTP、CAPTCHA、試行・再送制限を設定する。開発版はループバックに限定される。

再設定後は全端末の更新トークンを失効させる。発行済みアクセスJWTは期限まで残り得る。停止はDBの現状態を参照する。JWT残存時間と即時遮断の扱いは公開前に決める。登録再開は初回画面への復帰を指す。未送信の個人情報をブラウザの下書きとして保存しない。

## 3-B〜3-G

| 工程 | 開発・外部設定・検証 |
|---|---|
| 3-B Google | 開発用Google Cloudで同意画面、Web OAuth ID・シークレット、SupabaseのリダイレクトURIを登録する。Supabase側は開発用プロバイダのみ有効化し、PKCEとstate、キャンセル・再開、共通プロフィール、実名や写真の未公開を確認する。 [Supabase公式](https://supabase.com/docs/guides/auth/social-sign-in/auth-google) |
| 3-C Apple | Services ID、HTTPSコールバック、署名キーとシークレットの更新手順。メール非公開、同意取消、Web復帰を開発環境で確認。iOSネイティブのnonceと画面復帰はアプリ化時にも検証。 [Supabase公式](https://supabase.com/docs/guides/auth/social-sign-in/auth-apple) |
| 3-D LINE | LINE Loginのチャネル、開発用コールバック、必要最小のスコープ。SupabaseのカスタムOAuth/OIDCで issuer、署名、state、nonce、共通IDの連携を先に実証し、方式を決める。友だちとトークへのアクセスを要求しない。 [Supabase公式](https://supabase.com/docs/guides/auth/custom-oauth-providers) |
| 3-E 廃止 | 運営方針変更により廃止。PR #16は参考として保持。 |
| 3-F 連携 | 既存アカウントの再認証と新方法の所有確認を先行。最後の有効な方法の解除を防ぐ。Supabaseの標準自動リンクと既存仕様の整合性をプロバイダ導入前に検証する。独自に一致メールで会員を統合しない。端末単位と全端末を試験する。 [Supabase公式](https://supabase.com/docs/guides/auth/auth-identity-linking) |
| 3-G 総合 | ローカルと別の開発用環境で成功・失敗・キャンセル・本人以外の拒否、年齢、既存RLSとStorage、ビルド、デモ、秘密検査。実接続未確認の手段は準備中表示を続ける。 |

通常の登録資格は18歳以上かつ高校生除外。審査済み20歳以上の飲みともは別機能で、自己申告とログイン成功を正式な年齢確認に使わない。

## Phase 3-Bの実装状況と3-Cの前提

Google OAuthアプリ実装済み。実接続と標準自動リンクの判定手順は [Google認証設定](GOOGLE_AUTH_SETUP.md)。3-Cでは開発用Apple Services ID・HTTPSコールバック・署名鍵の更新を準備し、非公開メール、nonce、Web復帰、既存メール／Googleの回帰を検証する。iOSネイティブ復帰はCapacitor工程でも確認する。

## Phase 3-Cと3-D

AppleのWeb実装を追加。外部設定・実接続の前提は [Apple設定手順](APPLE_AUTH_SETUP.md)。次のLINEは開発チャネルとSupabaseの正式なカスタムOAuth/OIDC方式の可否を検証してから、最小スコープ、共通UUID、キャンセル・state・nonce、メール・Google・Appleの回帰を実装する。友だちやトークの権限は要求しない。

## Phase 3-Dの判定

現行のSupabase AuthとLINE Webの署名検証は互換性を確認できない。公式の検証を保つ方式を選定するまでは準備中。 [LINE接続調査](LINE_AUTH_SETUP.md)。

## Phase 3-F 認証方法の管理・解除とセッション

対象はメール認証、Google、Apple、将来のLINE。再認証と新しい認証方法の所有確認を経て共通会員IDへ追加する。解除時は最後の有効な方法をサーバーで保護する。現在端末・全端末のログアウト、本人の所有確認に基づくアカウント復旧、認証変更時のセキュリティ通知を設計し、第三者操作・同時操作・セッション失効を検証する。実装は別途承認を待つ。

## Phase 3-Fの検証範囲

[連携・セッション実装](ACCOUNT_LINKING_SETUP.md) と [3-G総合計画](PHASE3_G_PLAN.md)。連携・解除・メール変更はAuth直接経路で再認証を強制できるまで準備中。
