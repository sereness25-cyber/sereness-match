# アカウント・セキュリティと認証方法連携

## 開発版の導線と設定

確認済みメールと初回登録を持つ会員で、ホーム → マイページ → アカウント・セキュリティを開く。メール・Google・Apple・LINEの状態、パスワード変更、アカウント復旧、端末別・全端末ログアウトを確認する。LINEは利用準備中。Google・Appleのログインは既存の開発フラグとプロバイダ設定に従う。

ローカルSupabaseは manual linking を無効、メール確認と double_confirm_changes を有効、require_current_password を有効にする。既存パスワードの変更は GoTrue が同じ更新リクエストの現在パスワードを検証する。アプリの通常画面は、確認済みメールと設定済みパスワードがある会員に限り変更を案内する。復旧は確認済みメールの一回用リンクと既存の回復セッションを使用する。登録メールや認証手段にアクセスできない会員には問い合わせを案内し、運営者の復旧手続きは別途承認する。

Password Changed通知はGoTrueの成功イベントからMailpitに送信する。パスワードやトークンをテンプレートに含めない。失敗操作・再試行と重複の検証はローカルで行う。将来の連携・解除・メール変更・全端末失効・復旧の通知は確実なサーバー側イベントと冪等な送信記録を設計してから有効にする。本番SMTPは今回対象外。

## 固定バージョンと制約

SDK supabase-js/auth-js 2.119.2、CIのCLI 3.4.0、GoTrue v2.198.0を対象。getUser と getUserIdentities はAuthサーバーから取得する。account_security_summary は認証された本人のパスワード有無・メール変更保留だけを返し、ハッシュや他会員を指定する引数を公開しない。全方式が既存のAuth UUIDと会員レコードを使う。

| API | 判定 |
|---|---|
| linkIdentity / unlinkIdentity | SDKで利用可能。標準の有効化だけでは、操作を再認証の結果へ結び付ける制約を強制できない。組み込みのidentity件数を、利用可能な認証方法の判定としては使えない。直接呼び出しも拒否するため、このPRはmanual linkingを無効に維持する |
| updateUser（メール） | 旧・新の二重確認は可能だが、変更の開始時にアプリの再認証をGoTrueが必須とする保証がない。UIは準備中 |
| updateUser（パスワード） | 設定済みの変更は現在のパスワード必須。回復セッションはSupabase標準の例外。既存パスワードがないアカウントでは現在パスワード要件が適用されないため、OAuthからの初回パスワード設定の管理UIは準備中 |
| reauthenticate | パスワード更新用のnonce。関連する secure password change の最近ログイン基準は24時間。一般の連携・解除に使える操作チケットとは扱わない |
| signOut | local は現在のセッション、global は全セッションの更新トークンを失効。発行済みアクセスJWTは期限まで残り得る |

[Supabase identity連携](https://supabase.com/docs/guides/auth/auth-identity-linking) · [CLIのAuth設定](https://supabase.com/docs/guides/local-development/cli/config) · [GoTrue固定版のルート](https://github.com/supabase/auth/blob/v2.198.0/internal/api/api.go) · [GoTrue固定版のユーザー更新](https://github.com/supabase/auth/blob/v2.198.0/internal/api/user.go) · [Supabaseログアウト](https://supabase.com/docs/guides/auth/signout)

## 連携の設計と実接続の条件

今後、承認済みHTTPSの認証プロキシで未承認の変異を直接呼べないことを先に実証する。正式な別認証方式で再認証したセッションを確認し、5分を候補とする短命の単回操作をUUID・セッション・プロバイダ・対象identityに紐付ける。並行更新はUUID単位で直列化し、最後の実際に使えるログイン方法をサーバーで再計算する。未確認メール、パスワードなしのメール、利用不可の外部方式、処理中の連携を代替として数えない。既存メール要件を維持する。

Google・Appleは各開発設定手順と正式な linkIdentity を使い、開始と完了のUUID、OAuth state・PKCE・必要なnonce、キャンセル、別の会員で使われているidentity、Apple非公開メール・氏名なし、拒否・復旧を実接続で検証する。通常OAuthログインと連携用コールバックを分離する。LINEは署名互換性の解決後に扱う。メール所有の確認と現在セッションの再認証を伴うメール追加・変更・初回パスワード設定の設計を別途レビューする。既存会員情報をメール一致で独自結合しない。

任意のブラウザ操作でGoTrue直接APIを迂回できないこと、所有確認と最後の方法の保護、期限切れ・操作再利用、同時解除、安全な復旧まで確認した段階で有効化を承認する。端末別と全端末のログアウト後の更新トークン、アクセスJWT、Realtime、非公開Storageへの新規アクセス、既発行URLを区別して試験する。既発行署名URLは期限まで有効な構成があるため、即時遮断の扱いは別途決定する。失効期間と監査保持期間、管理者閲覧権限は運用判断待ち。

現行GoTrueのAuth監査イベントを再利用できる範囲を調べる。追加の監査には成功・失敗、操作ID、会員UUID、対象方式、日時を保持し、会員の書込権限を与えない。認証トークン・氏名・メール・パスワードは追加ログに記録しない。今回の追加マイグレーションは読み取りRPCのみで、撤回時は当該RPCを削除する。会員・identityの保存形式は変更しない。
