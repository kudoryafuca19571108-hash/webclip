# WebClip: 作業規則

## セキュリティ（必須。README「セキュリティ（v1.5）」、区分 A 完全オフライン）
- 機密情報（業務メール・社内ページ・コピーした文字）を扱う前提。保存データ・入力・ファイル名・操作履歴を端末の外へ出す処理を追加しない。外部 API・CDN・Web フォント・解析・テレメトリ・外部 AI・エラー／CSP 違反の報告は使わない。
- CSP と SecurityGuard の許可は `tools/csp.js` だけで変更し、README の CSP 例外表に対象機能・許可範囲・必要性・残存リスクを書く。
- `WebClip.html`・`index.html` のインラインスクリプト、`tools/guard.js`、`sw.js` を変えたら `node tools/build-security.js`（CSP のハッシュ・SecurityGuard・`bm.js` を書き込む）。`--check` で照合。
- `<script src>`・外部 URL の参照・外部への `fetch` を入れない。外部リンクは利用者が押したときだけ開く。
- 端末に保存していない画像は表示しない（`hideRemoteImages`）。アプリから外部の画像を取得しない。
- ブックマークレットは他サイトのページ内で動く（アプリの CSP の外）。取り込んだ内容をコピーか、WebClip のタブへの postMessage 以外で外へ出さない。
- セキュリティのために既存機能を削る必要があるときは削除せず、代替案とともに利用者へ報告する。
- テスト・デバッグは生成した架空データのみ（`tests/fixtures`、`example.co.jp` など）。実際のメール・ページをリポジトリに入れない（公開リポジトリ）。
- 変更の報告には、セキュリティ仕様への適合状況と検査結果（`npm test`、CI）を含める。

## 開発
- 既存の機能・操作・保存形式（IndexedDB `webclip` の `clips`・`bodies`、バックアップ JSON format 1、localStorage の `webclip.*` キー）を変えない。localStorage は `webclip.` のキーだけ扱い、`localStorage.clear()` を使わない。新しいキーは README の保存データ表と `LS_KEYS`（保存データ画面）に追加する。
- テスト: `npm test`（静的検査 `tests/security-static.js` → 通信監視 `tests/network.test.js` → 回帰 `tests/e2e.test.js`）。Playwright Chromium が必要。CI は `.github/workflows/security.yml`、公開は `pages.yml`（検査合格が条件）。
- バージョン: `WebClip.html` の `APP_VERSION`、`sw.js` の `CACHE`、`package.json`、README の更新履歴。`bm.js` は生成物（`tools/build-bm.js`）。
