// CSP と SecurityGuard を WebClip.html・index.html・sw.js に書き込みます（定義は tools/csp.js と tools/guard.js）。
//   書き込み： node tools/build-security.js
//   確認：     node tools/build-security.js --check   （一致しなければ終了コード 1。テストと CI で使う）
// インラインの <script> を変えたらハッシュが変わるので、必ず実行してください（bm.js の生成も行います）。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pages, guard, cspString } = require('./csp');
const { installGuard } = require('./guard');
const ROOT = path.join(__dirname, '..');

const guardSrc = installGuard.toString();
const START = '/*GUARD-START*/', END = '/*GUARD-END*/';
function guardBlock(cfg) {
  return START + '\n' + guardSrc + '\ninstallGuard(self, ' + JSON.stringify(cfg) + ');\n' + END;
}
function putGuard(src, cfg, file) {
  const re = /\/\*GUARD-START\*\/[\s\S]*?\/\*GUARD-END\*\//;
  if (!re.test(src)) throw new Error(file + ' に ' + START + '〜' + END + ' がありません');
  return src.replace(re, () => guardBlock(cfg));
}
const sha = s => "'sha256-" + crypto.createHash('sha256').update(s, 'utf8').digest('base64') + "'";
function putCsp(html, file) {
  const hashes = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map(m => sha(m[1]));
  if (/<script[^>]*\bsrc=/i.test(html)) throw new Error(file + '：外部スクリプト（<script src>）は使えません');
  const meta = '<meta http-equiv="Content-Security-Policy" content="' + cspString(file, hashes) + '">';
  const re = /<meta http-equiv="Content-Security-Policy" content="[^"]*">/;
  if (!re.test(html)) throw new Error(file + ' に CSP の <meta> がありません');
  return html.replace(re, meta);
}

function build() {
  const out = {};
  let app = fs.readFileSync(path.join(ROOT, 'WebClip.html'), 'utf8');
  app = putGuard(app, guard.page, 'WebClip.html');
  out['WebClip.html'] = putCsp(app, 'WebClip.html');
  out['index.html'] = putCsp(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), 'index.html');
  out['sw.js'] = putGuard(fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8'), guard.serviceWorker, 'sw.js');
  return out;
}

const out = build();
if (process.argv.includes('--check')) {
  const bad = Object.keys(out).filter(f => fs.readFileSync(path.join(ROOT, f), 'utf8') !== out[f]);
  if (bad.length) { console.error('CSP / SecurityGuard が最新ではありません：' + bad.join(', ') + '。node tools/build-security.js を実行してください。'); process.exit(1); }
  console.log('CSP / SecurityGuard は最新です。');
} else {
  for (const f of Object.keys(out)) fs.writeFileSync(path.join(ROOT, f), out[f]);
  console.log('CSP / SecurityGuard を書き込みました：' + Object.keys(out).join(', '));
  require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'build-bm.js')], { stdio: 'inherit' });
}
