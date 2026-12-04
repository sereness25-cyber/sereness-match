# 引き継ぎ · Sereness Match

## Phase 2-D 引き継ぎ

基点はPR #8の統合コミット 0f2f0a5e6e524a8807042de83cef4e54c6782f23。開発ブランチは codex/phase-2-d-storage。書類は非公開バケットに分離し、提出者の直接再閲覧は許可しない。URL発行の監査は取得実績を意味しない。有効期間内は共有先でも取得可能。即時失効が必要なら取得時に再認可するサーバー配信へ切り替える。初期設定はJPEG・PNG、10MiB、最大60秒。保存期限の自動執行は未設定。審査文書と通報証拠の保存方針は別々に決める。

## Phase 2-C 引き継ぎ

基点はPR #7の統合コミット f38294f9fb2bb209144fc82ade2f745a2f26bc36。開発ブランチは codex/phase-2-c-matching。AUTH.mdと本番設定は対象外。20回枠はサーバー管理の daily_likes_20 権限を参照する。正式付与の運用、証拠保存期間、ブロック解除後の履歴表示、追加いいねの消費順・期限は未確定。Phase 2-Dは承認後に非公開Storageの設計と権限検証から着手する。

## Phase 2-A・2-Bの引き継ぎ

ブランチ `codex/phase-2-supabase` は承認済みコミット `a425549b02ddcbca1e05c75816643af42ad64b3a` から作成。Windows環境ではDockerが利用できず、GitHub Actionsの隔離されたローカルSupabaseを実行環境とした。最新のコードとCIを照合してから再開する。

次回のPhase 2-Cは、アカウントと年齢確認を前提に、いいね、ありがとう、マッチング、会話参加者、ブロックを段階ごとに追加する。日次残高・重複防止、双方の年齢確認、停止・ブロック判定、通報証拠保持を先に受入条件へ入れ、旧PR #2のSQLを直接適用しない。マージ・本番適用は別承認。

## Phase 1の引き継ぎ

レビュー用ブランチは `codex/phase-1-foundation`、基点は `913ae312cf350770831cc13e2310e561cf8e8b60`。[PR #6](https://github.com/sereness25-cyber/sereness-match/pull/6)でレビューする。Node 22系とnpm、Vite、TypeScript、ESLint、GitHub Actionsを整備し、デモとオンライン準備を分離した。mainおよび公開環境への反映は運営者の承認待ち。Windows作業用チェックアウトは過去の未追跡状態を持つコピーとは別に用意した。

次のチャットでは、最新のGit履歴とPhase 1 PRを確認し、[README.md](../README.md) のコマンドを使う。Phase 2の指示を受けたら開発用Supabaseを選び、架空データ、公開可能な接続値、本番からの分離を確認する。#2と#4の試験結果を参照しつつ、現行仕様の年齢確認、RLS、Storage、証拠保持を設計する。本番メールは送達未確認のままなので、再送前にAuth Logsと受信状態を照合する。

更新日 2026-11-28（JST）。現行の公開系はGitHub Pages上の単一HTML試作。仕様基準は main の `913ae312cf350770831cc13e2310e561cf8e8b60`（文書Ver.1.0）。未統合の開発版はVer.0.4系。

## Gitと前回までの作業

- [PR #1](https://github.com/sereness25-cyber/sereness-match/pull/1) は基盤。調査時に main への自動マージ不可表示。最新版の仕様書を保全して再統合する。
- [PR #2](https://github.com/sereness25-cyber/sereness-match/pull/2) は開発用SQL/RLSと統合テスト。
- [PR #3](https://github.com/sereness25-cyber/sereness-match/pull/3) は会員カード・成立画面・チャットからプロフィールへの導線。#1ベース。
- [PR #4](https://github.com/sereness25-cyber/sereness-match/pull/4) はローカルSupabaseの登録・ログイン・ログアウトとプロフィール。#2ベース。直近確認の先端は `de9937d0ed6ec1db8d7bd0198796022506367539`。
- ローカル作業領域には過去の未追跡ファイルがあった。調査ではリモートの各PRを正として区別し、既存差分をリセットしなかった。

## 外部サービスの状態

- 本番用Supabaseプロジェクトは東京に作成済み。プロジェクトをWebアプリへつなぐ設定と、本番マイグレーション適用はこの調査で確認・実行していない。
- Gmail SMTP設定は以前に保存を確認済み。指定先への招待送信を一度操作した後、結果を読むブラウザー操作が自動承認審査の利用上限で拒否された。送達・招待の作成状態は未確定。新たに送る前にAuthenticationのユーザー状態とAuth Logs、運営者の受信箱を照合する。
- データベースのパスワード・アプリパスワード・秘密鍵・送信先アドレスは引き継ぎ文書に保存しない。

## Phase 0で作成したファイル

`docs/DEVELOPMENT_STATUS.md`、`docs/TASKS.md`、`docs/DECISIONS.md`、`docs/HANDOVER.md`、`docs/TEST_REPORT.md`、`docs/RELEASE_CHECKLIST.md`。詳細な実装状態、保留点、テスト結果はそれぞれを参照。

## 再開手順

1. リモートの最新mainを基準にAGENTS.md、開発状況とタスク一覧、本ファイル、Git差分を照合する。
2. SPEC.md/FEATURES.mdの正本を運営者に確認しつつ、既存PRの基盤コードと最新版仕様を分けて取り込む。変更があるローカル作業コピーは上書きしない。
3. Phase 1のビルド・型チェック・デモ維持を検証する。次の優先作業はPhase 2の開発用Supabase接続。Gmail送達、正式な認証フロー、RLS差分を追跡する。
4. 本番DB・GitHub Pagesの設定変更や正式公開は、チェックリストと承認を揃えた段階で扱う。

## Phase 2準備の引き継ぎ

PR #6に統合基本仕様の整理版と [Phase 2最初の検証計画](PHASE2_PLAN.md) を追加。旧SPECの詳細は同一blobでFEATURESへ配置した。DATABASEは元の設計書を保持。mainは承認まで現状維持。本番接続、DB適用、確認メールの再送は今回実施していない。

次回はPR #6の最終CIと最新mainとの差分を確認し、統合承認に従う。Phase 2を実行する場合は、計画のP2-A・P2-Bから始め、使い捨てのローカルまたは開発用Supabaseに限定する。

## PR #7最終確認とPhase 2-C準備

最新mainからAUTH.mdを履歴を保ったまま取り込み、関連仕様を整理した。Supabaseのローカル開発資材はPagesの配信対象から除外。Phase 2-Cには着手していない。PR #7の最終CIと運営者の統合承認を確認してから、[Phase 2-C計画](PHASE2_C_PLAN.md)に従う。Phase 3ではAUTH.mdと確認済みメールの追加要件を照合する。

## Phase 3-A 引き継ぎ

基点はPR #9統合 e3c320c92354ffb50f0e2b0c2f3c13ab4dc848cc。Phase 2-E PR #10は20261129040000、認証は20261129050000。既存スキーマと追加列の衝突なし。両方が統合された時点で全回帰を再実行する。

メール認証後も年齢確認は独立。未登録で離脱した場合は次回ログインで初回プロフィールへ戻る。入力途中の下書きは保存しない。法律文書は開発確認用の版で、本番版は承認待ち。

## Phase 3-B

基点はPR #12統合 257ac07565972395be361dc25ea45712948be06a。開発ブランチ codex/phase-3-b-google-auth。Google認証はアプリの公開フラグとSupabase providerの両方で制御する。実接続とリンクの確認は [設定手順](GOOGLE_AUTH_SETUP.md) に従う。PR #10・#11は未変更。

## Phase 3-C

基点はPR #13の統合 d4ebf66dcd4a369bd4f059361a78ae86543ebe5f。ブランチ codex/phase-3-c-apple-auth。既存DBと会員IDを再利用。PR #10・#11は未変更。Apple・Google実接続と連携、AppleのHTTPS許可、リレー送信、鍵更新、退会時失効は継続事項。

## Phase 3-D

基点はPR #14統合 a4350dd440226c40144b355c7b804897e5be37cd。ブランチ codex/phase-3-d-line-auth。LINE WebのHS256非互換により認証実装は保留。 [LINE設定案](LINE_AUTH_SETUP.md)。PR #10・#11は未変更。Google・Apple実接続、自動リンク、外部設定は引き続き待機。

## SMS認証廃止

2026-11-29。PR #16は未統合でクローズ。開発ブランチ codex/phase-3-e-sms-auth は参考用。現行メール確認、年齢・本人確認、既存DBを維持。Google・Appleの実接続は引き継ぎ、LINEは準備中。Phase 3-Fは個別承認待ち。

## Phase 3-F

PR #17統合 293aef15cca586f4cdff55e29558210dae0ba8a9 を基点とする。ブランチ codex/phase-3-f-account-linking。認証状態・パスワード・セッションを追加。未実装要件と有効化条件は [連携設定手順](ACCOUNT_LINKING_SETUP.md) に記録。既存PRは未変更。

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

Phase 10の基点はPR #25統合コミット。PR #10の選択移植は [PR10_REUSE_REPORT.md](PR10_REUSE_REPORT.md)、次工程は [PHASE11_PLAN.md](PHASE11_PLAN.md) を参照。

## Phase 10-A

依存の修正とアクセス制御の検証を実施。競合試験の範囲と公開前の残課題は [Phase 10-A 検証報告](PHASE10A_TEST_REPORT.md) を参照。Phase 11は承認待ち。

## Phase 11 先行変更

Aの共通セッション判定・権限失効、Bのブロック一覧と解除を先行実装。blocks・entitlements・既存セッション判定を再利用。C〜F、実機、性能、Realtimeと発行済みURL失効は継続。過去フェーズの残課題を維持する。 [検証](PHASE11_TEST_REPORT.md)

## Phase 11 継続開発

Phase 11継続は330e638を基点とし、既存PR #27に追加。Phase 3〜10-Aの残課題は従来の記録を参照。

追加で、Cの担当・状態管理、Eの本文専用問い合わせと初回回答を実装。管理者MFA、写真証拠、D、異議申し立て、公開承認は継続。

## Phase 11 最終継続の追加差分

最終継続の基点は76cbaa3。写真バイナリの保全、証拠取得のTOTP、問い合わせ返信を追加。Phase 3〜10-Aの既存残課題を維持。

後続差分で処分・解除、停止中のパスワード限定異議受付、退会（契約確認が必要な場合は拒否）を追加。添付、監査管理、全導線と競合・性能・実機検証、本番運用承認は継続。

## Phase 11-Z

既存Issueを維持。Phase 11-Zで確認書類、写真復旧、検知、処分訂正を追加。残項目はPHASE11_FINAL_ACCEPTANCE.mdを参照。

## Phase 11-Z2

隔離環境に操作別TOTP付きの孤立ファイル回収、架空の本文検知ルール、Auth失効とRealtime実購読の追加試験を導入した。適用範囲と未実装項目は `PHASE11_FINAL_ACCEPTANCE.md`、回収手順は `EVIDENCE_RECOVERY_RUNBOOK.md`、購読の境界は `REALTIME_REVOCATION_REPORT.md` に記載。Phase 3〜10-Aの残課題、正式なRealtimeの保留、契約確認を含む本番公開条件を維持する。
