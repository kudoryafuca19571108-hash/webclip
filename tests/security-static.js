// 静的なセキュリティ検査（Node だけで動く。CI でも実行）。
//   node tests/security-static.js
// 確認すること：CSP がビルド結果と完全一致・connect-src 'none'・報告先なし／外部参照なし／
// 通信 API・解析・エラー報告なし（SecurityGuard とブックマークレット本体を除く）／保存キー／公開リポジトリに個人情報なし
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { pages, parseCsp, EXPORT_CSP } = require('../tools/csp');
const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? '  → ' + String(extra).slice(0, 400) : ''}`);
}
const run = (args) => { try { execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'pipe' }); return true; } catch (e) { return false; } };

// 1. 書き込み結果がビルドと一致
ok('S1 CSP・SecurityGuard がビルド結果と一致（node tools/build-security.js --check）', run(['tools/build-security.js', '--check']));
ok('S2 bm.js が WebClip.html と一致', run(['tools/build-bm.js', '--check']));

// 2. CSP の内容
for (const f of Object.keys(pages)) {
  const html = read(f);
  const metas = html.replace(/<script>[\s\S]*?<\/script>/g, '').match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g) || [];   // 書き出し用のテンプレート（スクリプト内）は除く
  const csp = parseCsp((metas[0] || '').replace(/^.*content="|">$/g, ''));
  ok(`S3 ${f}：CSP の <meta> が 1 つだけで、<head> の最初のほう（スクリプトより前）`, metas.length === 1 && html.indexOf(metas[0]) < html.indexOf('<script'));
  ok(`S4 ${f}：default-src 'none'・connect-src 'none'・object-src 'none'・base-uri 'none'・form-action 'none'`,
    ['default-src', 'connect-src', 'object-src', 'base-uri', 'form-action'].every(k => JSON.stringify(csp[k]) === `["'none'"]`), JSON.stringify(csp));
  ok(`S5 ${f}：script-src はハッシュだけ（unsafe-inline・unsafe-eval・外部ホストなし）`, (csp['script-src'] || []).length > 0 && csp['script-src'].every(v => /^'sha256-[A-Za-z0-9+/=]+'$/.test(v)), JSON.stringify(csp['script-src']));
  ok(`S6 ${f}：報告先（report-uri / report-to）なし、http(s) の許可なし`, !csp['report-uri'] && !csp['report-to'] && !Object.values(csp).flat().some(v => /^(https?:|\*|wss?:)/.test(v)));
  ok(`S7 ${f}：CSP の項目が tools/csp.js の定義と一致`, JSON.stringify(Object.keys(csp)) === JSON.stringify(Object.keys(pages[f])) &&
    Object.keys(pages[f]).every(k => pages[f][k][0] === '#hashes' || JSON.stringify(csp[k]) === JSON.stringify(pages[f][k])));
}
const app = read('WebClip.html');
ok('S8 書き出し .html の CSP が tools/csp.js と一致', app.includes('const EXPORT_CSP = ' + JSON.stringify(EXPORT_CSP) + ';'));
ok('S9 no-referrer・DNS 先読みオフ・翻訳オフ・スペルチェックオフ', /<meta name="referrer" content="no-referrer">/.test(app) && /x-dns-prefetch-control" content="off"/.test(app) &&
  /<meta name="google" content="notranslate">/.test(app) && /<html[^>]*spellcheck="false"[^>]*translate="no"/.test(app));
ok('S10 SecurityGuard がページの最初のスクリプト', /^<script>\/\*GUARD-START\*\/\nfunction installGuard/.test(app.slice(app.indexOf('<script>'))));
ok('S11 Service Worker の先頭にも SecurityGuard（自分のオリジンだけ許可）', /\/\*GUARD-START\*\/\nfunction installGuard[\s\S]*installGuard\(self, \{"sameOrigin":true\}\);\n\/\*GUARD-END\*\//.test(read('sw.js')) &&
  read('sw.js').indexOf('GUARD-START') < read('sw.js').indexOf("addEventListener('fetch'"));

// 3. 外部参照（マークアップ・CSS・マニフェスト）
const markup = app.replace(/<script>[\s\S]*?<\/script>/g, '');
ok('S12 マークアップに外部の src / href がない', !/\s(src|href)="(https?:)?\/\//i.test(markup) && !/<script[^>]*\ssrc=/i.test(app), (markup.match(/\s(src|href)="(https?:)?\/\/[^"]*"/gi) || []).join(' '));
ok('S13 CSS に外部参照（@import・url(http)）がない', !/@import|url\(\s*['"]?(https?:)?\/\//i.test((app.match(/<style>[\s\S]*?<\/style>/) || [''])[0]));
const mf = JSON.parse(read('manifest.webmanifest'));
ok('S14 マニフェストに外部 URL がない', !/https?:\/\//.test(JSON.stringify(mf)));
ok('S15 index.html：外部参照なし、転送先は自分のページだけ', !/(src|href)="(https?:)?\/\//.test(read('index.html')) && /location\.replace\('WebClip\.html'/.test(read('index.html')));

// 4. 通信 API・解析・エラー報告（SecurityGuard と、記事のページで動くブックマークレット本体は除く）
const scripts = Array.from(app.matchAll(/<script>([\s\S]*?)<\/script>/g)).map(m => m[1]).join('\n');
const appJs = scripts.replace(/\/\*GUARD-START\*\/[\s\S]*?\/\*GUARD-END\*\//, '').replace(/\/\*BM-START\*\/[\s\S]*?\/\*BM-END\*\//, '');
const NET = /\bfetch\s*\(|XMLHttpRequest|\bWebSocket\b|\bEventSource\b|WebTransport|sendBeacon|RTCPeerConnection|importScripts|new\s+(Shared)?Worker\b|\.src\s*=|location\.(href\s*=|assign\s*\()|document\.write/g;
// 許可：短い版ブックマークレットの「コード文字列」（記事のページで実行するもの。アプリでは実行しない）
const ALLOW = ["s=d.createElement('script');s.src="];
const hits = appJs.split('\n').map((l, i) => [i, l]).filter(([, l]) => { NET.lastIndex = 0; return NET.test(l) && !ALLOW.some(a => l.includes(a)); });
ok('S16 アプリのスクリプトに通信 API がない（fetch・XHR・WebSocket・EventSource・ビーコン・WebRTC・Worker・外部スクリプト読み込み）', hits.length === 0, hits.map(([i, l]) => i + ': ' + l.trim().slice(0, 120)).join(' / '));
ok('S17 window.open は「元ページを開く」の 1 か所だけ（利用者の操作）', (appJs.match(/window\.open\(/g) || []).length === 1 && /act === 'open'\) \{ window\.open\(c\.url, '_blank', 'noopener,noreferrer'\)/.test(appJs));
ok('S18 Service Worker の登録は自分の sw.js だけ', (appJs.match(/serviceWorker\.register\(/g) || []).length === 1 && appJs.includes("navigator.serviceWorker.register('sw.js')"));
const SPY = /google-analytics|googletagmanager|gtag\(|analytics|sentry|bugsnag|datadog|newrelic|mixpanel|segment\.io|hotjar|clarity\.ms|ReportingObserver|report-uri|report-to|openai|anthropic|generativelanguage/i;
ok('S19 解析・テレメトリ・エラー報告・外部 AI の参照がない', !SPY.test(scripts) && !SPY.test(read('sw.js')) && !SPY.test(read('index.html')), (scripts.match(SPY) || [''])[0]);
const sw = read('sw.js').replace(/\/\*GUARD-START\*\/[\s\S]*?\/\*GUARD-END\*\//, '');
ok('S20 Service Worker は他オリジンの要求に関与しない', /if \(url\.origin !== self\.location\.origin\) return;/.test(sw) && !/https?:\/\//.test(sw));

// 5. 保存データ
const lsArgs = Array.from(appJs.matchAll(/localStorage\.(?:getItem|setItem|removeItem)\(([^,)]+)/g)).map(m => m[1].trim());
const lsConst = Array.from(app.matchAll(/\b(LS_[A-Z]+) = '([^']+)'/g)).reduce((o, m) => (o[m[1]] = m[2], o), {});
// k / key：保存データ画面で LS_KEYS（webclip.* だけの一覧）を順に読む・消す変数
const lsLoop = /Object\.keys\(LS_KEYS\)\.filter\(k => \{ try \{ return localStorage\.getItem\(k\)/.test(appJs) && /for \(const key of Object\.keys\(LS_KEYS\)\) \{ try \{ localStorage\.removeItem\(key\)/.test(appJs);
ok('S21 localStorage は webclip.* のキーだけを扱う', lsArgs.length > 0 && lsLoop && lsArgs.every(a => (lsConst[a] || '').startsWith('webclip.') || a === 'k' || a === 'key'), JSON.stringify(lsArgs.filter(a => !(lsConst[a] || '').startsWith('webclip.'))));
ok('S22 保存データ画面がすべての localStorage キーを扱う', Object.keys(lsConst).every(k => new RegExp('\\[' + k + '\\]:').test(app)), JSON.stringify(lsConst));
ok('S23 localStorage.clear() を使わない（ほかのアプリのデータを消さない）', !/localStorage\.clear\(/.test(appJs));

// 6. 公開リポジトリ：個人情報・実データがない（メールアドレスは example ドメイン・noreply だけ）
const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(f => f && !/\.(png|gif|jpg)$/.test(f));
const mails = [];
for (const f of files) {
  const t = fs.readFileSync(path.join(ROOT, f), 'latin1');
  for (const m of t.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []) if (!/@(example\.(com|jp|co\.jp|org)|x\.jp|x)$|noreply@anthropic\.com$|^logo@x$/i.test(m) && !/@example\./i.test(m)) mails.push(f + ':' + m);
}
ok('S24 リポジトリに実在しうるメールアドレスがない（テストデータは架空）', mails.length === 0, mails.join(' '));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
