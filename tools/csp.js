// WebClip の Content-Security-Policy と SecurityGuard の許可を、ここ 1 か所で定義します（区分 A：完全オフライン）。
// tools/build-security.js が WebClip.html・index.html の <meta> に書き込み、tests/security-static.js が照合します。
// 変更したら README「セキュリティ」の CSP 表（対象機能・許可範囲・必要性・残存リスク）も直してください。
//
// 方針：端末の外へは何も送らない。fetch / XHR / WebSocket / EventSource / ビーコンはすべて拒否（connect-src 'none'）。
// スクリプトはページに埋め込んだもの（SHA-256 で固定）だけ。画像は自分のアイコンと data: だけ（外部画像は読み込まない）。
'use strict';

// 'sha256-…' は build-security.js がインラインの <script> から計算して入れる
const pages = {
  'WebClip.html': {
    'default-src': ["'none'"],
    'script-src': ['#hashes'],
    // 画面の style 属性（ボタン配置など）と <style>。読み込んだ記事の style 属性はサニタイズで除く
    'style-src': ["'unsafe-inline'"],
    // 'self'：アプリのアイコン、data:：端末に保存した画像（記事・メールに埋め込み）
    'img-src': ["'self'", 'data:'],
    'manifest-src': ["'self'"],
    // Service Worker（sw.js）。オフライン起動のため
    'worker-src': ["'self'"],
    'connect-src': ["'none'"],
    'font-src': ["'none'"],
    'media-src': ["'none'"],
    'frame-src': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
  },
  // WebClip.html へ転送するだけのページ
  'index.html': {
    'default-src': ["'none'"],
    'script-src': ['#hashes'],
    'connect-src': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
  },
};

// 書き出した .html（記事・メール）に入れる CSP：外部の画像・スクリプトを一切読み込まない
const EXPORT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";

// SecurityGuard の許可：data: / blob: のほかは、sameOrigin のときだけ自分のオリジン
const guard = {
  page: { sameOrigin: false },
  serviceWorker: { sameOrigin: true },
};

function cspString(file, hashes) {
  return Object.entries(pages[file]).map(([k, v]) => k + ' ' + v.flatMap(x => x === '#hashes' ? hashes : [x]).join(' ')).join('; ');
}
function parseCsp(s) {
  const out = {};
  for (const part of String(s).split(';')) { const [k, ...v] = part.trim().split(/\s+/); if (k) out[k] = v; }
  return out;
}
module.exports = { pages, guard, cspString, parseCsp, EXPORT_CSP };
