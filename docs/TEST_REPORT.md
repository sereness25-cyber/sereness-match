# Phase 0 テスト報告

## Phase 2-D

GitHub Actions「Phase 2 local Supabase」の clean / forward で、合成JPEG・PNG、SQL権限、認証済みHTTP、Storage署名と失効、並行提出・承認、再提出と削除、既存Phase 2-A〜2-Cを検証する。「Build and test」でフロントエンド回帰を検証する。

## Phase 2-C

ローカルのPostgreSQL互換エンジンでマイグレーションとSQLアサーションを確認。実際のSupabase Auth・PostgREST・並行操作の結果はGitHub Actionsの「Phase 2 local Supabase」の clean / forward を参照。Web・管理者・Pagesビルド、デモ操作・オフライン再読み込みは回帰ワークフローを参照。

## Phase 2-A・2-Bの検証

対象は使い捨てのローカルSupabase。最新の実行結果は [Phase 2統合検証](https://github.com/sereness25-cyber/sereness-match/actions/workflows/phase2-supabase.yml) と [Phase 1回帰検証](https://github.com/sereness25-cyber/sereness-match/actions/workflows/check.yml) で確認する。

- 空DBでマイグレーション履歴と9テーブルのRLSを照合。Supabase Authで架空の5会員を作成し、SQLロールとSDKによるAPIの両方で検証する。
- 本人更新が成功し、他会員更新は0行か権限拒否になる。匿名、他会員、停止会員の非公開・保護対象アクセス、自己の年齢審査変更、管理者自己付与を拒否することを確認する。
- Chromeはオンライン起動時の匿名拒否を確認する。成果物をスキャンし、実際にCIで使ったサーバーキーを含まないことと、誤設定した秘密キーでビルドが拒否されることを確認する。
- 回帰はnpm、lint、型チェック、単体テスト、4種類のWebビルド、旧デモ操作、Pagesサブパスでのオフライン再読込。

## Phase 1の検証

対象は最新仕様を保持した `codex/phase-1-foundation`。アプリの通信先はテストダブルを使う。GitHub ActionsはPRで読み取り権限の検証のみを実行する。

| 項目 | 結果 |
|---|---|
| 依存導入・開発サーバー | 成功。npm installで依存を解決。npm run devでViteを起動し、同じ設定の開発サーバーからHTMLとエントリーモジュールのHTTP 200を確認 |
| lint・型チェック・自動テスト | 成功。ESLint、TypeScript、自動テスト7件（デモ認証、設定、API境界、検索、相互いいね、保存等） |
| Web／管理者／Pages／オンライン準備ビルド | 成功。4成果物を生成。Pagesの /sereness-match/ パスを使用してブラウザで確認 |
| Chrome回帰 | 成功。Chromeの幅390px。新規登録・ログイン・ログアウト、6タブ、検索・保存、プロフィール導線、いいね・チャット、予約、通報・ブロック、管理者14画面、PWAのオフライン再読み込み。オンライン準備の外部通信とデモデータの混入なし |
| GitHub Actions | [PR #6の検証ジョブ](https://github.com/sereness25-cyber/sereness-match/pull/6/checks)で確認 |
| 仕様・公開入口 | mainの9仕様、index.html、画像を差分検査。公開配信の変更なし |
| Supabase接続・ネイティブ実機 | 未実行。今回の範囲外 |

実施日 2026-11-28（JST）。調査対象 `913ae312cf350770831cc13e2310e561cf8e8b60`。本番会員の登録やメールの再送を伴わない検証。

| 分類 | 対象 | 結果・根拠 |
|---|---|---|
| 静的調査 | GitHub main | ルートに仕様9ファイル、単一HTMLと画像を確認。外部JS、ネットワーク処理、npm設定なし |
| 静的調査 | 仕様書の同一性 | FEATURES.mdとDATABASE.mdのblob SHA一致。SPEC.mdの実表題と参照上の役割の不一致 |
| 現行デモ | 公開版と同一のHTMLをローカル配信 | 成功。Chromeの幅390pxで6タブ、検索、会員詳細、いいね、模擬チャット、申込み、再読込後のプロフィール保存、管理デモを確認。ページ実行エラー0件 |
| 公開 | GitHub Pages | HTTP 200。レスポンスのGit blob SHAはmainのindex.htmlと一致（`5444a17b4d0b59abe4295a1cf4fbb80176866805`）。公開元を指定する管理設定の詳細は未確認 |
| 既往CI | PR #1 Webビルドとテスト | 既往成功。対象は旧基盤ブランチ。[Actions](https://github.com/sereness25-cyber/sereness-match/actions/runs/45989148426) |
| 既往CI | PR #2 SQL/Auth/Data API | 既往成功。相互いいね、第三者拒否、確認前送信拒否、ブロック。[Actions](https://github.com/sereness25-cyber/sereness-match/actions/runs/46134013332) |
| 既往CI | PR #4 ブラウザ＋ローカルSupabase | 既往成功。架空登録・ログイン・ログアウト、セッション更新、公開プロフィール切替。[Actions](https://github.com/sereness25-cyber/sereness-match/actions/runs/46135306249) |
| 本番メール | Gmail SMTP | 外部確認待ち。送信結果の確認が自動承認審査の利用上限で中断。配信成功とは判定しない |
| 本番権限・実機 | Supabase本番、iOS・Android実機 | 未実行。試験用RLSの結果は本番設定や最新仕様の検証を代替しない |

次の試験は (1) Phase 1の依存導入・lint・型チェック・自動テスト・Webビルド、(2) デモの主要画面とスマートフォン幅、(3) デモと本番の設定分離、(4) Phase 2で匿名・会員A/B・管理者・停止会員のRLSとStorage、(5) メール送達・期限切れ・正しいリダイレクト、(6) バックアップ復元と回帰。実データの投入はテストに使用しない。

## Phase 2準備に伴うPhase 1の再確認

仕様整理前のPhase 1の先端 `d1f08cf4514a0e8ae8fc9b9e12a3dcb95ec8566d` の既往CIは成功。仕様整理コミットは文書のみを変更し、同じlint・型チェック・ビルド・ブラウザ回帰を [PR #6のChecks](https://github.com/sereness25-cyber/sereness-match/pull/6/checks) で再実行する。旧SPECと新FEATURESのblob同一性、DATABASEのblob維持、公開ルートの差分なしを確認項目とする。Supabaseの接続・マイグレーション・RLSは実行計画を作成した段階。

## PR #7最終確認

AUTH.mdの原本は最新mainと同じblob。最終コミットのSQL・API・Chrome統合テストと旧デモ回帰は [PR #7のChecks](https://github.com/sereness25-cyber/sereness-match/pull/7/checks) に記録する。公開HTMLは現行と一致。`supabase/` をJekyllの配信対象から除外した。本番認証サービスやPhase 2-Cの実装は検証範囲に含めない。

## Phase 3-A

GitHub ActionsのPhase 2 local Supabase（clean）でChromeとローカルメール受信機を使い、登録・再送・リンク・プロフィール・復元・停止・再設定・ログアウトを確認する。SQL権限、他会員データ拒否、年齢・管理者権限の自己付与拒否は同じ統合テストに含む。Build and test でデモ、Pages、型検査を実行する。

## Phase 3-B

CIはGoogleへの遷移と成功返答を模擬し、実ローカルSupabaseで無効コード、会員RPC、認証セッション・RLS、停止・ログアウト、既存メール経路を検証する。実Googleでの署名・state、アカウント自動リンク、スマートフォン/PWAの検証は外部設定後。

## Phase 3-C

CIはGoogleとAppleのプロバイダ側応答を模擬し、実ローカルSupabaseの無効コード、共通登録、停止・RLS、メール回帰を検証する。Apple模擬会員は氏名なしと架空リレーアドレス。外部state・nonce・署名・実連携はHTTPS開発環境での受入待ち。

## Phase 3-D

GoTrue固定版のソースとLINE公式Discovery・Web署名仕様を照合。CIはカスタムプロバイダの読み取りと、模擬設定にLINEが含まれてもブラウザで認証へ遷移しないこと、既存のメール・Google・AppleおよびSQL/API/Storage・デモを検証する。実LINE認証は互換方式が確定してから実施。

## SMS認証廃止の回帰確認

ローカルSupabaseの設定APIでPhone Auth無効、ブラウザで電話番号ログインボタンの不在とLINE準備中を検証する。メール確認・再設定、Google・Apple模擬認証と既存CIを維持する。外部環境のPhone Auth設定は未確認。

## Phase 3-F

Mailpit・実ローカルAuth・複数セッションで現在パスワード、直接連携・同時解除の拒否、変更通知、更新トークン、残存アクセスJWT、既存認証とデータアクセスを検証する。Google・Appleは既存の模擬フローのみ。

## Phase 5

架空書類による非本番の年齢確認・本人確認と管理者審査を追加。認証・プロフィールの未解決項目と、MFA・審査運用・法令・保存期間の公開条件は継続管理。

## Phase 6 非本番

オンラインのナビゲーション、ホーム、検索を追加。実装・公開条件は DISCOVERY_SEARCH_SPEC.md、権限は SEARCH_PERMISSION_MATRIX.md を参照。Phase 3～5の未解決項目は継続管理。

## Phase 7 非本番

いいね一覧・日次残数・成立画面を既存の交流RPCへ接続。詳細は LIKE_SYSTEM_SPEC.md と MATCHING_WORKFLOW.md を参照。Phase 3～6の未解決項目は継続管理。

## Phase 8 非本番

会話・テキスト送信・未読・権限確認付き同期を追加。対象範囲と公開条件は MESSAGING_SPEC.md と REALTIME_SECURITY.md を参照。Phase 3～7の未解決項目は継続管理。

## Phase 9 非本番

会話へのデートのお誘い、回答、変更、取り下げ、通報証拠を追加。暫定仕様と公開条件は DATE_INVITATION_SPEC.md および DATE_INVITATION_STATE_MACHINE.md を参照。Phase 3～8の未解決項目は継続管理。

## Phase 10 足あと・お気に入り

Phase 10の検証範囲と証跡は [PHASE10_TEST_REPORT.md](PHASE10_TEST_REPORT.md) を参照。

## Phase 10-A

依存の修正とアクセス制御の検証を実施。競合試験の範囲と公開前の残課題は [Phase 10-A 検証報告](PHASE10A_TEST_REPORT.md) を参照。Phase 11は承認待ち。

## Phase 11 先行変更

Aの共通セッション判定・権限失効、Bのブロック一覧と解除を先行実装。blocks・entitlements・既存セッション判定を再利用。C〜F、実機、性能、Realtimeと発行済みURL失効は継続。過去フェーズの残課題を維持する。 [検証](PHASE11_TEST_REPORT.md)

## Phase 11 継続開発

Phase 11の追加試験はPHASE11_TEST_REPORT.mdとPR #27のCIを参照。

## Phase 11 最終継続の追加差分

Phase 11の追加検証はPHASE11_TEST_REPORT.mdと既存PR #27のCIを参照。

## Phase 11-Z

Phase 11-Zの検証対象はPHASE11_TEST_REPORT.mdとPR #27の最新CIを参照。
