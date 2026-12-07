# DEPENDENCY SECURITY REPORT

修正前の npm 監査は全依存2件（Critical 1、High 1）、本番依存0件。修正後は全依存・本番依存とも0件。対象はルートの npm ロックファイル。

|依存|公式情報|更新と根拠|
|---|---|---|
|cross-spawn|[CVE-2026-137199 / GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) Critical。7系は7.0.0以上7.1.0未満が対象。Windowsのバッチ起動に影響。|7.0.6 → 7.1.2。ESLintとCapacitor CLI配下のIonicに共通する許容範囲内の更新。|
|tar|[CVE-2026-140240 / GHSA-7c32-79xj-j3jp](https://github.com/advisories/GHSA-7c32-79xj-j3jp) High。8.0.2未満。アーカイブ処理のCPU・メモリ枯渇。|7.5.24 → 8.0.2。Capacitor CLI配下のみにoverride。CLIの依存範囲に修正版が入った時点で解除を検討。|

両方とも開発依存。ブラウザ配信とは別に、Windowsの開発時コマンドとCLIのアーカイブ処理が影響範囲。ネイティブ実機とmacOSでのCLI互換性は継続検証。

## Phase 11-Z3-A

Z3開始コミット `5b290e6` のクリーンインストール後、全依存に開発間接依存 `minimatch@11.0.9` の低重大度1件を検出。ESLint、TypeScript ESLint、Capacitor CLI配下の既存バージョン範囲に収まる `11.0.10` に、ルートのロックファイルだけを更新した。cross-spawnとtarの対策は維持した。 [GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w)
