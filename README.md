# Sereness Match

## ローカル正式メール認証の検証

Supabase CLIでローカル環境を起動し、app/.env.local に VITE_APP_MODE=online、VITE_SUPABASE_URL（CLIのAPI URL）、VITE_SUPABASE_PUBLISHABLE_KEY（公開キー）を設定する。npm run dev -- --host 127.0.0.1 --port 5174 で http://127.0.0.1:5174/ を開く。架空メールを使用し、同じCLIが表示するMailpitで確認・再設定メールを受信する。本番設定は [認証開発計画](docs/PHASE3_PLAN.md) を参照。

## ローカル審査書類API

Node側の createVerificationServer を利用し、Supabase CLIが返すループバックURL、公開キー、サービスキーをサーバー環境から渡します。Viteや端末にサービスキーを渡さないでください。動作例は supabase/tests/verification-integration.mjs を参照してください。

書類提出は POST /submit へ認証済みBearerトークン、書類種別と審査種別、画像本体を渡します。管理者は list / assign / sign / decide / resubmit / delete / audit をPOSTで使用します。操作理由は固定コードです。署名URLは短時間のBearer URLとして扱い、転記や永続保存を避けてください。

削除失敗は delete_pending と監査結果で識別し、担当権限で再試行できます。運用時は期限を決めた上で delete_after を設定し、DBとStorageの突合で古い uploading、オブジェクトのない ready、対応行のないファイルを検出します。復旧確認後にStorage APIで除去します。

恋活・婚活を支援するアプリです。Phase 1は、既存のWebデモを保全したうえで開発とテストを再現できる状態にします。

## 起動

Node.js 22.13以降の22系または24以上、npm、ブラウザ回帰用のGoogle Chromeを使います。以下はリポジトリルートで実行します。

```sh
npm install
npm run dev
```

表示されたローカルURLで `demo@example.test` と8文字以上の架空パスワードを使って仮登録します。「あかり」か「ゆうた」にいいねを返すと、架空のマッチングとチャットを試せます。

ルートの `index.html` は既存公開版です。Vite版の入口は `app/index.html` です。ブラウザ保存は旧公開版が `serenessDemo`、Viteデモが `sereness-v04` です。

## 検証とビルド

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm run preview
npm run build:admin
npm run build:pages
npm run build:online-preview
npm run test:browser
```

| コマンド | 結果 |
|---|---|
| `build` | `dist/`。Viteの相対パス出力で、WebプレビューとCapacitor同期に利用 |
| `build:admin` | `dist-admin/`。架空データを表示する独立ビルド。開発サーバーは `npm run dev:admin` |
| `build:pages` | `dist-pages/`。GitHub Pagesの `/sereness-match/` を想定したデモ専用成果物 |
| `build:online-preview` | `dist-online/`。オンライン準備画面と接続せずに起動することの確認用 |
| `test:browser` | 直前の管理者・Pages・オンライン準備ビルドをChromeで検証 |

GitHub Pagesの公開用ルートと公開設定は現行のままです。CIは検証のみです。Pages向け成果物の配信元切替やマージは別途承認した段階で行います。

## モードと環境変数

通常はデモで起動します。切り替える場合は `.env.example` をコピーして `app/.env.local` を作成します。

- `VITE_APP_MODE=demo` は端末内の架空データを使います。
- `VITE_APP_MODE=online` は準備画面を表示します。指定した場合はローカルSupabaseへの接続を確認します。
- `VITE_SUPABASE_URL` と `VITE_SUPABASE_PUBLISHABLE_KEY` はPhase 2向けです。未設定時は接続設定の案内を表示します。サーバー専用のキーは `VITE_` の変数やGitに設定しないでください。

`demo-view.ts` は画面描画、`main.ts` は画面遷移と操作、`demo-data.ts` は架空データ、`demo-auth.ts` は仮認証、`repository.ts` は保存とデモの業務規則、`config.ts` と `api.ts` はモード・通信境界を担当します。

## ネイティブ向けの基盤

アプリIDの候補は `jp.sereness.match` です。ネイティブ環境を準備した後、初回のみ各ターゲットで `npx cap add android` または `npx cap add ios` を実行します。同期は `npm run cap:sync` です。今回の動作判定はWebを対象とします。

再開は [docs/HANDOVER.md](docs/HANDOVER.md) を参照してください。

## Phase 2-A・2-BのローカルSupabase

Dockerのある環境では Supabase CLI 3.4.0 と PostgreSQLクライアントを用意し、リポジトリルートで `supabase start` を実行します。CLIが空のローカルDBへマイグレーションを適用します。 `supabase status` で確認したローカルの公開キーだけを `app/.env.local` に設定します。

```dotenv
VITE_APP_MODE=online
VITE_SUPABASE_URL=http://127.0.0.1:54321
VITE_SUPABASE_PUBLISHABLE_KEY=
```

`npm run dev -- --port 5174` でローカルの Data API への接続と匿名アクセス拒否を確認できます。接続先はポート54321のループバックに制限しています。Phase 2-A・2-Bのブラウザは接続確認を担当し、会員の登録・認証画面は後工程です。設定なしの通常起動とPagesビルドでは既存デモが動きます。

[Phase 2 CI](https://github.com/sereness25-cyber/sereness-match/actions/workflows/phase2-supabase.yml) はDocker上で作成したローカルSupabaseにのみ接続し、5名の架空Auth会員を作成してSQL、SDK経由のAPI、ブラウザを検証します。テスト資格情報はCI内の使い捨てローカルプロセスで使用します。サーバー専用キーを `VITE_` の変数に設定しないでください。
