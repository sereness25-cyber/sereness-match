# 開発用管理者審査画面
使い捨てのSupabaseで全マイグレーションを適用する。既存の admins・admin_roles・admin_permissions・中間テーブルに架空担当者と必要な verification.* 権限だけを割り当てる。管理者は active かつ確認済みメールの架空アカウントを使用する。
サーバープロセスに LOCAL_PUBLISHABLE_KEY と LOCAL_SERVICE_KEY を設定し、`node server/verification-local.mjs` を起動する。会員Vite・管理者Viteには SERENESS_VERIFICATION_PROXY=true を設定する。管理者Viteには LOCAL_PUBLISHABLE_KEY のみ渡し、`npm run dev:admin` の `#verification` に進む。会員側は既存オンライン開発設定を使用。サービスキーはサーバー専用。
管理者のセッションはデモ・一般会員から分離しメモリに保持。TOTP等のMFAをサーバー側で強制し、重要操作の再認証・レート制限・失効を確認するまで実書類を取り扱わない。静的管理者ビルドは開発用審査画面を有効化しない。
