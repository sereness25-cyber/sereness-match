# A1-① 復旧中の管理者アクセス境界

基点 `82751f6` では、審査HTTPの復旧・現行セッション確認が workspace モード限定だった。旧モードは審査サービスRPCへ実行者IDを渡す。このサービス呼び出しには利用者JWTがないため、従来の共通管理権限ヘルパーでも復旧状態を再確認できなかった。本人のMFA解除開始も別の権限ヘルパーを使用していた。

| ID | 対象経路 | 認可と追加検証 |
| --- | --- | --- |
| V01 | 審査HTTP `queue/reviewers/detail/view/assign/unassign/decision/audit/delete` | 現行Authセッション・復旧状態はHTTP共通。個別権限、担当、必要な操作別TOTPは既存実装を使用。正常な一覧を対照に、各経路の復旧中403を確認する。 |
| V02 | 旧審査HTTP `list/sign/decide/resubmit/audit/delete` | 現行セッションと復旧状態を旧ルートにも適用。旧一覧で正常対照を取り、署名発行を含む各ルートで復旧中403を確認する。 |
| D01 | `verification_workspace`、`verification_action` | サービス専用RPC。共通 `verification_admin` が引数の実行者の復旧状態も確認する。実サービスクライアントの一覧要求で空の認可結果を確認する。 |
| D02 | 通報、検知、異議審査、問い合わせ、監査、孤立回収の一覧RPC | 既存の権限コード、現行セッション、対象操作のMFAを維持する。同一管理者の7件の正常対照と、復旧中の `42501`・結果なしを比較する。 |
| D03 | `begin_admin_mfa_removal` | 現在の検証済み要素があっても復旧中は開始を拒否する。操作別MFAとセッション失効の既存条件は維持する。 |
| R01 | REST `verification_documents / report_evidence / audit_logs` | 既存の一般クライアント直接アクセス拒否を確認する。 |
| S01 | Storage `verification-documents / report-photo-evidence / safety-case-attachments` | サービスロールが実際に保存・取得できる架空オブジェクトで、復旧中の管理者の直接取得拒否とバイナリ非返却を確認する。 |

証跡は `supabase/tests/admin-mfa-recovery-integration.mjs` と隔離CIの `A1-01 gate` 行。会員向けの本人申請・本人添付や、独立した復旧確認・承認・実行の経路には、既存の各操作の認可が引き続き適用される。既発行署名付きURLの即時失効はこの変更の対象外。

全経路の受入マトリクスとしては未完成。通報・処分・異議審査の更新系、証拠・添付のHTTP実体取得、全復旧状態ごとの組み合わせ、認可期限の到達時点は別途検証する。A1-②以降とA2〜A5の要件は維持する。
