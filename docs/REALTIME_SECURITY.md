# チャット同期とセッション失効
開発版はページが表示されている間の5秒ポーリング、再フォーカス、通信復帰後の認証付き再取得を採用した。本文のRealtime購読・公開チャンネルは追加しない。JWTのsession_idと本人のAuthセッション照合を会話RPCとREST RLSに適用する。既に表示済みの本文、画面撮影、取得済み画像の回収は保証できない。
Realtimeを導入する場合は、本文を含まない更新通知を優先し、会話単位の認可とJWT更新、旧購読の停止、ログアウト・ブロック・解除・停止・年齢確認取消しを検証する。今回の検証対象はポーリングと会話APIであり、他機能を含む全体のセッション失効は継続課題。[Supabase Sessions](https://supabase.com/docs/guides/auth/sessions) · [Realtime Authorization](https://supabase.com/docs/guides/realtime/authorization)
