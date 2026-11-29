# LINEログインの接続調査と開発環境の設定案

2026-11-29。Phase 3-Dの結論は接続保留。既存の「LINEで続ける（利用準備中）」を維持する。

## 正式方式の互換性

| 候補 | 判定 |
|---|---|
| Supabaseの組み込みLINE provider | 固定のSupabase JS・Auth JS 2.119.2のProvider型と公式一覧にLINEなし |
| Supabase AuthのカスタムOIDC | SDKは custom: 識別子を扱える。CLI 3.4.0のCIはGoTrue v2.198.0。GoTrueのカスタムOIDCはLINEのdiscovery由来のJWKSでIDトークンを検証し、依存のgo-oidc v3.20.0はHS256を署名検証の対象に含めない |
| Supabase AuthのカスタムOAuth2 | UserInfoで情報を取得する汎用構成には、LINE WebのIDトークン署名・nonceを確認する処理がない。今回の受入条件を満たさない |
| Supabase第三者AuthのカスタムOIDC | 上記のカスタムOAuth/OIDCとは別製品機能。JWKSの非対称署名が前提で、HS256は非対応 |
| LINE公式のサーバー検証 | LINEの公式IDトークン検証APIは利用候補。検証結果を正式なSupabase Auth identity・セッションに結びつける方式の確認が必要 |

LINE公式Discoveryの公開署名一覧にはES256が載る。一方、LINE公式のIDトークン仕様では**WebログインはHS256**で、チャネルシークレットを検証に使う。JWKSはES256の公開鍵であり、WebトークンのHS256検証には使えない。署名・nonce検証を省略する設定、クライアント申告ID、独自の簡易トークン、架空メールでの補完は採用しない。

公式資料 [LINE IDトークン仕様](https://developers.line.biz/ja/docs/line-login/verify-id-token/) · [LINE Discovery](https://access.line.me/.well-known/openid-configuration) · [SupabaseカスタムOAuth/OIDC](https://supabase.com/docs/guides/auth/custom-oauth-providers) · [Supabase第三者Authの制約](https://supabase.com/docs/guides/auth/third-party/custom-oidc) · [固定GoTrueの検証実装](https://github.com/supabase/auth/blob/v2.198.0/internal/api/provider/custom_oauth.go) · [固定go-oidcの署名対応](https://github.com/coreos/go-oidc/blob/v3.20.0/oidc/oidc.go)

## LINE Developersの準備

1. LINE Developersコンソールで開発専用ProviderとLINE Loginチャネルを作成する。既存の本番チャネルやLINE公式アカウントは対象外。開発の間はチャネルを開発中のままにし、コンソールで権限を付けたテストアカウントを使う。
2. チャネルの基本設定でChannel IDを確認し、Channel secretはサーバー用の秘密管理へ保存する。Git・VITE・ブラウザ・CIログ・画面共有に載せない。
3. Callback URLを設定するのは安全な方式が確定した後。選んだ認証サーバーが示す開発専用HTTPS URLを完全一致で登録する。そのサーバーへのコールバックとアプリへの復帰URLを別々に扱う。現在のアプリのループバック接続制限は維持する。HTTPSが必要なら、承認済みの開発用AppとAuthのオリジンだけを限定許可する案を先にレビューする。
4. openidを基本にする。profileは必要性を確認してから、emailは運営者が必要と判断しLINE Developersで権限申請が済んだ場合にのみ追加する。追加申請時はメールアドレスの利用目的をユーザーへ明示する。友だち追加、連絡先、トーク履歴、Messaging API、LIFFは今回扱わない。
5. 本番のチャネル公開条件と規約、仲介サービスや開発基盤等の料金を確認する。公開、有料契約、既存アカウントやチャネルの変更は別途承認。

[LINE Developersコンソール](https://developers.line.biz/console/) · [LINE Webログイン・チャネル設定](https://developers.line.biz/ja/docs/line-login/integrate-line-login/) · [LINEログインのロゴ・ボタン](https://developers.line.biz/ja/docs/line-login/login-button/)

## 公式エンドポイントと設定の対応

| 項目 | LINE提供値・用途 |
|---|---|
| Issuer / Discovery | https://access.line.me と https://access.line.me/.well-known/openid-configuration |
| Authorization | https://access.line.me/oauth2/v2.1/authorize |
| Token | https://api.line.me/oauth2/v2.1/token |
| UserInfo | https://api.line.me/oauth2/v2.1/userinfo |
| JWKS / Web IDトークン検証 | https://api.line.me/oauth2/v2.1/certs はES256公開鍵。Web側はチャネル用秘密鍵で署名されるHS256、またはLINE公式の https://api.line.me/oauth2/v2.1/verify で検証 |
| Client ID / secret | Channel IDとChannel secret。サーバー設定 |
| Subject | LINEの発行者・プロバイダーの範囲を考慮して管理する。アプリの会員IDはSupabase Auth UUID |
| 許可リスト | アプリ、認証サーバーとも承認済み開発URLのみ |
| Supabase識別子 | custom:line は設計上の候補。現時点で登録・有効化していない |

## 代替案と受入条件

- SupabaseがLINE Webの検証方式に対応する場合は、対応版で署名、state、nonce、issuer、audience、subject、有効期限、PKCE、コード再利用を確認する。
- 代替はLINE公式検証APIで検証し、Supabaseの正式なカスタムOIDCで連携できる準拠の認証仲介基盤。仲介側の署名、信頼境界、固定issuer／audience／subject、メール未確認情報、連携に必要な権限と運用負担を別途レビューする。アプリ独自のセッション発行やデータ移行は行わない。特定のサービスの採用・契約は未決定。
- メールなしを許すかは未確定。現行 onboarding_status と active_member は auth.users.email_confirmed_at が前提で、メール未取得のLINEユーザーを既存フローで有効化できるとは確認できていない。メールありで検証済みフラグが返るかも実測する。実在メールへの所有確認を求めるか、検証済み外部identityを認めるかを運営者が決める。
- メール／Google／Apple先行、LINE再ログイン、確認済み／未確認メール一致、メール未取得、異なるLINEアカウントを試験し、Supabase標準identityとUUIDを照合する。プロフィールやポイント、契約、メッセージの上書きがないことを確認する。正式な追加・解除は3-F。LINEの連携取消とサービス退会は別々に扱い、再認証、LINE公式のトークン失効、会員データの扱いを後工程で連携する。
- 不正トークン拒否、期限切れ、キャンセル、非公開情報、年齢・本人確認と管理者権限、停止会員、セッション更新・ログアウトを確認する。PC、iPhone、Android、PWAとLINEアプリ有無でブラウザへの復帰を確認。Capacitorネイティブ復帰はアプリ化工程。認証開始できない場合はチャネル状態・テストユーザー、redirectエラーではURL、emailなしではscopeと権限、署名エラーでは方式を確認する。公開前のボタンは公式ガイドに合わせる。

今回のブラウザCIは、ローカルAuthへの読み取り専用のカスタムプロバイダ照会と、設定応答にLINEが含まれても準備中ボタンから認証が開始されないことを確認する。LINE側の実認証や成功応答の模擬は行っていない。Google・Appleの実接続、自動リンクは継続事項。
