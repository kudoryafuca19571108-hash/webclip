// WebClip の実ブラウザ検証（Chromium + Playwright）
// 実行： node tests/e2e.test.js
// アプリを http://127.0.0.1:8765/ 、テスト用記事ページを http://127.0.0.1:8766/ で配信して操作します。
// 記事ページには厳しい CSP（style-src 'self' など）を付け、ブックマークレットの表示が崩れないことも確かめます。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures');
const APP_PORT = 8765, SITE_PORT = 8766, IMG_PORT = 8768;
const APP = `http://127.0.0.1:${APP_PORT}/WebClip.html`;
const SITE = `http://127.0.0.1:${SITE_PORT}`;
const IMGS = `http://127.0.0.1:${IMG_PORT}`;   // 別オリジンの画像サーバー（/cors/… は CORS 許可、/nocors/… は不許可）

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? '  → ' + String(extra).slice(0, 300) : ''}`);
}

function serve(dir, port, headersOf) {
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.gif': 'image/gif', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
  const srv = http.createServer((req, res) => {
    const headers = typeof headersOf === 'function' ? headersOf(req.url) : headersOf;
    let p = path.join(dir, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (p.startsWith(dir) && fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html');   // GitHub Pages と同じくディレクトリは index.html
    if (!p.startsWith(dir) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) {
      // 画像は存在しなくても 1x1 GIF を返す
      if (/\.(png|gif)$/.test(p)) { res.writeHead(200, Object.assign({ 'Content-Type': 'image/gif' }, headers)); res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')); return; }
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, Object.assign({ 'Content-Type': types[path.extname(p)] || 'application/octet-stream' }, headers));
    fs.createReadStream(p).pipe(res);
  });
  return new Promise(r => srv.listen(port, '127.0.0.1', () => r(srv)));
}

// sel：'#bmLinkFull'（完全版）または '#bmLink'（短い版）
async function bookmarkletSource(page, sel = '#bmLinkFull') {
  await page.click('#btnBm');
  const href = await page.getAttribute(sel, 'href');
  await page.click('#bmClose');
  return { href, code: decodeURIComponent(href.replace(/^javascript:/, '')) };
}
// 別オリジンの画像サーバー
const imgHits = [];   // 別オリジンの画像サーバーへのアクセス（アプリからの通信がないことの確認に使う）
function serveImages(port, bigPng) {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const srv = http.createServer((req, res) => {
    imgHits.push(req.url + ' ' + (req.headers.referer || ''));
    const u = new URL(req.url, 'http://x').pathname, cors = u.startsWith('/cors/') ? { 'Access-Control-Allow-Origin': '*' } : {};
    if (u.endsWith('/big.png')) { res.writeHead(200, Object.assign({ 'Content-Type': 'image/png' }, cors)); res.end(bigPng); return; }
    res.writeHead(200, Object.assign({ 'Content-Type': 'image/gif' }, cors)); res.end(gif);
  });
  return new Promise(r => srv.listen(port, '127.0.0.1', () => r(srv)));
}
// パネルの画像取得が終わるまで待つ
const waitImages = page => page.waitForFunction(() => { const t = document.getElementById('__webclip').shadowRoot.textContent; return !t.includes('取得中'); }, null, { timeout: 30000 });
// タグ入力欄に入力して Enter
async function addTag(page, sel, tag) { await page.fill(sel, tag); await page.press(sel, 'Enter'); }
const chips = (page, box) => page.$$eval(box + ' .tagChip', l => l.map(x => x.textContent.replace(/×$/, '')));
// ブックマークレットのパネル（shadow DOM）のボタンを押す
async function clickPanel(page, label) {
  await page.evaluate(l => {
    const r = document.getElementById('__webclip').shadowRoot;
    const b = Array.from(r.querySelectorAll('button')).find(x => x.textContent === l);
    if (!b) throw new Error('button not found: ' + l);
    b.click();
  }, label);
}
const panelText = page => page.evaluate(() => document.getElementById('__webclip').shadowRoot.textContent);
async function pasteInto(page, sel, data) {
  await page.evaluate(([s, d]) => {
    const dt = new DataTransfer();
    for (const k in d) dt.setData(k, d[k]);
    document.querySelector(s).dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, [sel, data]);
}

(async () => {
  const s1 = await serve(ROOT, APP_PORT, {});
  // CSP は article.html だけに付ける（blog.html は CSP なし：別オリジンの画像取得を試す）
  const s2 = await serve(FIX, SITE_PORT, u => /article\.html/.test(u) ? { 'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:" } : {});
  // 日本語のダウンロードファイル名を扱うため UTF-8 ロケールで起動する（LANG 未設定だと Chromium が "download" に置き換える）
  const browser = await chromium.launch({ env: Object.assign({}, process.env, { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }) });
  const ctx = await browser.newContext({ acceptDownloads: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://127.0.0.1:${APP_PORT}` });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: SITE });
  const errors = [];
  // 300KB を超える PNG（雑音入り 2000×1500）を作る：ブックマークレットで縮小・JPEG 化されるか確かめる
  const gen = await ctx.newPage();
  const bigPng = Buffer.from(await gen.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 2000; c.height = 1500;
    const g = c.getContext('2d'), d = g.createImageData(2000, 1500);
    for (let i = 0; i < d.data.length; i++) d.data[i] = (i % 4 === 3) ? 255 : (Math.random() * 255) | 0;
    g.putImageData(d, 0, 0); return c.toDataURL('image/png').split(',')[1];
  }), 'base64');
  await gen.close();
  const s3 = await serveImages(IMG_PORT, bigPng);
  const app = await ctx.newPage();
  app.on('pageerror', e => errors.push('app: ' + e.message));
  await app.goto(APP);
  await app.waitForFunction(() => document.querySelector('#count').textContent !== '');

  // ---- 1. ブックマークレット生成 ----
  const bm = await bookmarkletSource(app);
  ok('1a ブックマークレットが javascript: で始まる', bm.href.startsWith('javascript:'));
  ok('1b アプリの URL が埋め込まれている', bm.code.includes(JSON.stringify(APP)));
  ok('1c サイズが 20KB 未満', bm.href.length < 20000, bm.href.length);
  console.log(`      （ブックマークレット ${bm.href.length} 文字）`);
  let syntaxOk = true; try { new Function(bm.code); } catch (e) { syntaxOk = false; }
  ok('1d コードの構文が正しい', syntaxOk);

  // ---- 2. 記事ページで実行（CSP あり） ----
  const site = await ctx.newPage();
  site.on('pageerror', e => errors.push('site: ' + e.message));
  await site.goto(SITE + '/article.html');
  await site.evaluate(bm.code);
  await site.waitForSelector('#__webclip');
  const pt = await panelText(site);
  ok('2a パネルが表示される', pt.includes('WebClip') && pt.includes('コピー') && pt.includes('アプリへ送る'), pt);
  ok('2b パネルにタイトルが出る', pt.includes('鉄筋の定着長さについて'), pt);
  const box = await site.evaluate(() => {
    const p = document.getElementById('__webclip').shadowRoot.firstElementChild.getBoundingClientRect();
    return { w: p.width, h: p.height, bottom: innerHeight - p.bottom };
  });
  ok('2c CSP 下でもパネルの書式が効いている（幅・位置）', box.w > 300 && box.w <= 560 && box.bottom >= 0 && box.bottom < 30, JSON.stringify(box));
  const outline = await site.evaluate(() => getComputedStyle(document.querySelector('article')).outlineStyle);
  ok('2d 抽出範囲（article）が枠で示される', outline === 'solid', outline);
  const leftover = await site.evaluate(() => document.querySelectorAll('[data-wch],[data-wcs]').length);
  ok('2e 元ページに作業用の属性が残らない', leftover === 0, leftover);

  // コピー（画像の取得が終わるまでコピーボタンは押せない）
  await waitImages(site);
  ok('2e2 画像の取得状況を表示', (await panelText(site)).includes('1/1枚を保存'), await panelText(site));
  await clickPanel(site, 'コピー');
  await site.waitForFunction(() => document.getElementById('__webclip').shadowRoot.textContent.includes('コピーしました'));
  const clip = await site.evaluate(() => navigator.clipboard.readText());
  ok('2f クリップボードに WEBCLIP:v1 形式で入る', clip.startsWith('WEBCLIP:v1\n'), clip.slice(0, 50));
  const pay = JSON.parse(clip.replace(/^WEBCLIP:v1\n/, ''));
  ok('2g mode=article', pay.mode === 'article', pay.mode);
  ok('2h 本文を含む', pay.html.includes('定着長さは、鉄筋の付着応力度') && pay.html.includes('まとめると'));
  ok('2i 見出し・表・コード・引用を含む', /<h2/.test(pay.html) && /<table/.test(pay.html) && /<pre/.test(pay.html) && /<blockquote/.test(pay.html));
  for (const [k, w] of [['SIDEBAR_TEXT', 'サイドバー'], ['FOOTER_TEXT', 'フッター'], ['HIDDEN_TEXT', '非表示要素'], ['SCRIPT_TEXT', 'script'], ['COMMENT_TEXT', 'コメント欄'], ['Xで共有', '共有ボタン'], ['関連1', '関連記事'], ['このサイトについて', 'ナビ']])
    ok(`2j ${w}を含まない`, !pay.html.includes(k));
  ok('2k 遅延読み込み画像（data-src）を取得して埋め込み', /<img[^>]*src="data:image\/gif;base64,[^"]+"[^>]*alt="定着の図"|<img[^>]*alt="定着の図"[^>]*src="data:image\/gif;base64,/.test(pay.html), (pay.html.match(/<img[^>]*>/g) || []).join(' ').slice(0, 300));
  ok('2l 1x1 の計測用画像は除く', !pay.html.includes('pixel.gif'));
  ok('2m 相対リンクを絶対 URL に', pay.html.includes(`href="${SITE}/glossary/teichaku"`));
  ok('2n iframe はリンクに置換', pay.html.includes('[埋め込み] https://video.example/embed/123'));
  ok('2o メタ情報（URL・サイト・著者・公開日・canonical）', pay.url === SITE + '/article.html' && pay.site === 'テストメディア' && pay.author === '山田 太郎' &&
    pay.published.startsWith('2026-11-20') && pay.canonical === SITE + '/articles/anchorage?utm_source=feed', JSON.stringify({ u: pay.url, s: pay.site, a: pay.author, p: pay.published, c: pay.canonical }));

  // 全体モード
  await clickPanel(site, '全体');
  await waitImages(site);
  await clickPanel(site, 'コピー');
  await site.waitForFunction(() => document.getElementById('__webclip').shadowRoot.textContent.includes('コピーしました'));
  const pagePay = JSON.parse((await site.evaluate(() => navigator.clipboard.readText())).replace(/^WEBCLIP:v1\n/, ''));
  ok('2p 全体モードはサイドバー・フッターも含む（非表示・script は除く）', pagePay.mode === 'page' && pagePay.html.includes('SIDEBAR_TEXT') && pagePay.html.includes('FOOTER_TEXT') &&
    !pagePay.html.includes('HIDDEN_TEXT') && !pagePay.html.includes('SCRIPT_TEXT'));
  ok('2q 全体モードの切替で枠が消える', await site.evaluate(() => getComputedStyle(document.querySelector('article')).outlineStyle) === 'none');

  // 閉じる → 再実行で選択範囲モード
  await clickPanel(site, '×');
  ok('2r × で閉じる', await site.evaluate(() => !document.getElementById('__webclip')));
  await site.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('blockquote')); getSelection().removeAllRanges(); getSelection().addRange(r); });
  await site.evaluate(bm.code);
  ok('2s 選択があると「選択」ボタンが出る', (await panelText(site)).includes('選択'));
  await waitImages(site);
  await clickPanel(site, 'コピー');
  await site.waitForFunction(() => document.getElementById('__webclip').shadowRoot.textContent.includes('コピーしました'));
  const selPay = JSON.parse((await site.evaluate(() => navigator.clipboard.readText())).replace(/^WEBCLIP:v1\n/, ''));
  ok('2t 選択範囲モードは選択部分だけ', selPay.mode === 'selection' && selPay.html.includes('規準の適用範囲') && !selPay.html.includes('まとめると'), selPay.html);
  await site.evaluate(() => getSelection().removeAllRanges());
  await site.evaluate(bm.code); // 2回目の実行でパネルを閉じる
  ok('2u もう一度実行するとパネルが閉じる', await site.evaluate(() => !document.getElementById('__webclip')));

  // <p> を使わず <div> と <br> で書かれたブログ形式
  const blog = await ctx.newPage();
  blog.on('pageerror', e => errors.push('blog: ' + e.message));
  await blog.goto(SITE + '/blog.html');
  await blog.evaluate(bm.code);
  await waitImages(blog);
  ok('2v0 画像 2/4 枚を保存（同一オリジンの404・CORS 不許可は取れない）', (await panelText(blog)).includes('2/4枚を保存'), await panelText(blog));
  await clickPanel(blog, 'コピー');
  await blog.waitForFunction(() => document.getElementById('__webclip').shadowRoot.textContent.includes('コピーしました'));
  const blogPay = JSON.parse((await blog.evaluate(() => navigator.clipboard.readText())).replace(/^WEBCLIP:v1\n/, ''));
  ok('2v ブログ形式：本文の最初と最後を含む', blogPay.html.includes('BLOG_BODY_1') && blogPay.html.includes('BLOG_BODY_2'), blogPay.html.slice(0, 200));
  ok('2w ブログ形式：サイドバー・メニューを含まない', !blogPay.html.includes('SIDE_TEXT') && !blogPay.html.includes('プロフィール'), blogPay.html);
  ok('2x ブログ形式：相対パスの画像を絶対 URL に', blogPay.html.includes(`src="${SITE}/photo1.jpg"`));
  ok('2x2 CORS 許可の小さい画像は元の形式（gif）で埋め込み', blogPay.html.includes('alt="cors-a"') && /src="data:image\/gif;base64,[^"]+" alt="cors-a"|alt="cors-a" src="data:image\/gif/.test(blogPay.html), (blogPay.html.match(/<img[^>]*>/g) || []).join(' ').slice(0, 400));
  ok('2x3 CORS 不許可の画像は URL のまま', blogPay.html.includes(`src="${IMGS}/nocors/b.png"`));
  const bigSrc = (blogPay.html.match(/<img[^>]*alt="big"[^>]*>/) || [''])[0].match(/src="([^"]+)"/);
  ok('2x4 300KB を超える画像は JPEG に変換', bigSrc && bigSrc[1].startsWith('data:image/jpeg;base64,') && bigSrc[1].length < bigPng.length * 4 / 3, bigSrc && bigSrc[1].slice(0, 40));
  const bigDim = bigSrc && await blog.evaluate(src => new Promise(r => { const i = new Image(); i.onload = () => r(i.naturalWidth + 'x' + i.naturalHeight); i.onerror = () => r('err'); i.src = src; }), bigSrc[1]);
  ok('2x5 長辺 1600px に縮小（縦横比維持）', bigDim === '1600x1200', bigDim);
  // 「画像も保存」を外すと URL 参照
  await blog.evaluate(bm.code); await blog.evaluate(bm.code);   // 閉じて開き直す
  await blog.evaluate(() => { const c = document.getElementById('__webclip').shadowRoot.querySelector('input[type=checkbox]'); c.click(); });
  ok('2x6 チェックを外すと「URL で参照」', (await panelText(blog)).includes('URL で参照'));
  await clickPanel(blog, 'コピー');
  await blog.waitForFunction(() => document.getElementById('__webclip').shadowRoot.textContent.includes('コピーしました'));
  const noImgPay = JSON.parse((await blog.evaluate(() => navigator.clipboard.readText())).replace(/^WEBCLIP:v1\n/, ''));
  ok('2x7 URL 参照のペイロードに data URL がない', !noImgPay.html.includes('data:image') && noImgPay.html.includes(`${IMGS}/cors/a.png`));
  ok('2y ブログ形式：タイトルは document.title', blogPay.title === '週末の現場見学 - サンプルブログ', blogPay.title);
  await blog.close();

  // ---- 3. アプリへ貼り付けて保存 ----
  await app.click('#btnImport');
  await pasteInto(app, '#pasteBox', { 'text/plain': clip });
  await app.waitForSelector('#pTitle');
  ok('3a 確認画面にタイトル・URL', await app.inputValue('#pTitle') === '鉄筋の定着長さについて' && await app.inputValue('#pUrl') === SITE + '/article.html');
  ok('3b 確認画面に種類・文字数', /本文・約[\d,]+字・画像1枚/.test(await app.textContent('.infoBox')), await app.textContent('.infoBox'));
  ok('3b2 過去のタグがない場合の案内', (await app.textContent('#pTagBox')).includes('過去のタグはまだありません'));
  await addTag(app, '#pTagIn', '構造');
  await app.fill('#pTagIn', '鉄筋');
  ok('3b3 未登録の文字は「新しいタグ」候補', (await app.textContent('#pTagBox .tagOpt.new')).includes('鉄筋'));
  await app.click('#pTagBox .tagOpt.new');
  ok('3b4 チップで表示', JSON.stringify(await chips(app, '#pTagBox')) === JSON.stringify(['#構造', '#鉄筋']), JSON.stringify(await chips(app, '#pTagBox')));
  await addTag(app, '#pTagIn', '仮');
  await app.click('#pTagBox [data-rm="仮"]');
  ok('3b5 × で外せる', !(await chips(app, '#pTagBox')).includes('#仮'));
  await app.fill('#pMemo', '定着のメモ');
  await app.click('#iSave');
  await app.waitForSelector('.rd h1.ttl');
  ok('3c 一覧に 1 件', await app.$$eval('#list li', l => l.length) === 1);
  ok('3d 閲覧画面に本文', (await app.textContent('#rdBody')).includes('まとめると'));
  ok('3e 閲覧画面に元ページのリンク', await app.getAttribute('.rd a.url', 'href') === SITE + '/article.html');
  ok('3f 閲覧画面の本文リンクは新しいタブ・noreferrer', await app.$$eval('#rdBody a', as => as.length > 0 && as.every(a => a.target === '_blank' && a.rel.includes('noreferrer'))));
  ok('3g タグ・メモ表示', (await app.textContent('.rd')).includes('#構造') && (await app.textContent('.rd .memo')) === '定着のメモ');

  // 重複 URL
  await app.click('#btnImport');
  await pasteInto(app, '#pasteBox', { 'text/plain': clip });
  await app.waitForSelector('#pWarn .warnBox');
  ok('3h 同じ URL の警告が出る', (await app.textContent('#pWarn')).includes('保存済み'));
  await app.click('#iSave');
  await app.waitForSelector('#dlgWrap:not([hidden])');
  await app.click('#dlg button:text("上書き")');
  await app.waitForSelector('#modalWrap[hidden]', { state: 'attached' });
  ok('3i 上書き後も 1 件', await app.$$eval('#list li', l => l.length) === 1);
  ok('3j 上書きでタグを引き継ぐ', (await app.textContent('#list li')).includes('#鉄筋'));

  // canonical での重複判定（utm 除去・別 URL）
  const viaCanon = await app.evaluate(() => !!findDup('http://127.0.0.1:8766/articles/anchorage', ''));
  ok('3k canonical（utm 除去）でも重複と判定', viaCanon);

  // ---- 4. 「アプリへ送る」 ----
  await site.evaluate(bm.code);
  const [popup] = await Promise.all([ctx.waitForEvent('page'), clickPanel(site, 'アプリへ送る')]);
  popup.on('pageerror', e => errors.push('popup: ' + e.message));
  await popup.waitForSelector('#pTitle', { timeout: 15000 });
  ok('4a 新しいタブのアプリで確認画面が開く', await popup.inputValue('#pTitle') === '鉄筋の定着長さについて');
  await site.waitForFunction(() => document.getElementById('__webclip').shadowRoot.textContent.includes('アプリへ送りました'), null, { timeout: 15000 });
  ok('4b 記事ページ側に「送りました」', true);
  ok('4c 受信後に #receive が URL から消える', !popup.url().includes('#receive'), popup.url());
  ok('4d 送られたタブでも重複警告（同じ保存領域）', (await popup.textContent('#pWarn')).includes('保存済み'));
  await popup.click('#iCancel');
  await popup.close();
  await clickPanel(site, '×');

  // ---- 5. 普通の貼り付け（全選択→コピー）と XSS 対策 ----
  const evilHtml = '<html><body><!--StartFragment--><h1>貼り付け記事</h1><p onclick="alert(1)" style="color:red">本文です<script>window.__x=1</script></p>' +
    '<img src="x" onerror="window.__xss=1"><img src="https://img.example/a.png" onerror="window.__xss=2" alt="a">' +
    '<a href="javascript:alert(1)">悪いリンク</a> <a href="https://ok.example/">良いリンク</a><iframe src="https://evil.example"></iframe>' +
    '<svg><script>window.__xss=3</script></svg><!--EndFragment--></body></html>';
  await app.click('#btnImport');
  await pasteInto(app, '#pasteBox', { 'text/html': evilHtml, 'text/plain': '貼り付け記事\n本文です' });
  await app.waitForSelector('#pTitle');
  ok('5a タイトルを h1 から推定', await app.inputValue('#pTitle') === '貼り付け記事');
  ok('5b URL は空（自分で入力）', await app.inputValue('#pUrl') === '');
  const pvHtml = await app.innerHTML('#pvBody');
  ok('5c 危険な属性・要素を除去', !/onclick|onerror|style=|<script|<iframe|<svg|javascript:/i.test(pvHtml), pvHtml);
  ok('5d 相対 URL の画像（src="x"）は除去、https 画像は残す', !/src="x"/.test(pvHtml) && pvHtml.includes('https://img.example/a.png'));
  ok('5e 良いリンクは残す', pvHtml.includes('https://ok.example/'));
  const sug = await app.$$eval('#pTagBox .tagOpt', l => l.map(x => x.dataset.tag));
  ok('5e2 過去のタグを候補に表示', sug.includes('構造') && sug.includes('鉄筋'), sug.join(','));
  await app.fill('#pTagIn', '鉄');
  ok('5e3 入力で候補を絞り込み', JSON.stringify(await app.$$eval('#pTagBox .tagOpt:not(.new)', l => l.map(x => x.dataset.tag))) === '["鉄筋"]');
  await app.click('#pTagBox .tagOpt[data-tag="鉄筋"]');
  ok('5e4 候補をタップで追加・入力欄は空に', JSON.stringify(await chips(app, '#pTagBox')) === '["#鉄筋"]' && await app.inputValue('#pTagIn') === '');
  // URL を貼ると URL 欄に入る
  await pasteInto(app, '#pasteBox', { 'text/plain': 'https://news.example.com/article/1' });
  ok('5f 貼り付け記事の後で URL を貼ると URL 欄に入る', await app.inputValue('#pUrl') === 'https://news.example.com/article/1');
  ok('5g サイト名をドメインから自動設定', await app.inputValue('#pSite') === 'news.example.com');
  await app.click('#iSave');
  await app.waitForSelector('#modalWrap[hidden]', { state: 'attached' });
  ok('5h 2 件目を保存', await app.$$eval('#list li', l => l.length) === 2);
  ok('5i XSS が実行されていない', await app.evaluate(() => !window.__xss && !window.__x));

  // ---- 6. リンクのみ ----
  await app.click('#btnImport');
  await pasteInto(app, '#pasteBox', { 'text/plain': 'https://www.example.org/docs/page?id=3' });
  await app.waitForSelector('#pTitle');
  ok('6a URL だけならリンクのみ', (await app.textContent('.infoBox')).includes('リンクのみ'));
  await app.fill('#pTitle', '参考リンク');
  await app.click('#iSave');
  await app.waitForSelector('#modalWrap[hidden]', { state: 'attached' });
  ok('6b 3 件目を保存・一覧に「リンク」表示', await app.$$eval('#list li', l => l.length) === 3 && (await app.textContent('#list')).includes('リンク参考リンク'));
  ok('6c リンクのみの閲覧画面', (await app.textContent('#rdBody')).includes('リンクのみ保存'));

  // ---- 7. 一覧の検索・絞り込み ----
  const listCount = () => app.$$eval('#list li', l => l.length);
  await app.fill('#q', '付着応力度'); ok('7a 本文で検索', await listCount() === 1);
  await app.fill('#q', '#鉄筋'); ok('7b タグで検索（候補から選んだタグ・URL を後から貼っても保持）', await listCount() === 2);
  await app.fill('#q', 'example.org'); ok('7c URL で検索', await listCount() === 1);
  await app.fill('#q', '');
  const sites = await app.$$eval('#fSite option', o => o.map(x => x.value));
  ok('7d サイトの選択肢（ドメイン）', sites.includes('127.0.0.1') && sites.includes('news.example.com') && sites.includes('example.org'), sites.join(','));
  await app.selectOption('#fSite', 'example.org'); ok('7e サイトで絞り込み', await listCount() === 1);
  await app.selectOption('#fSite', '');
  await app.selectOption('#fSort', 'title');
  ok('7f タイトル順', (await app.$$eval('#list li .t', l => l.map(x => x.textContent)))[0].includes('参考リンク'));
  await app.selectOption('#fSort', 'new');

  // ---- 8. Markdown 変換 ----
  const md = await app.evaluate(() => htmlToMarkdown(
    '<h2>見出し</h2><p>文章<strong>強調</strong>と<a href="https://a.example/x(1)">リンク</a>。<br>改行</p>' +
    '<ul><li>a</li><li>b<ul><li>b1</li></ul></li></ul><ol start="3"><li>三</li><li>四</li></ol>' +
    '<blockquote>引用1<br>引用2</blockquote><pre><code>x = 1\ny = 2</code></pre>' +
    '<table><tr><th>A</th><th>B</th></tr><tr><td>1|2</td><td>3</td></tr></table><p>*星* と _下線_</p><figure><img src="https://i.example/p.png" alt="図"><figcaption>図1</figcaption></figure>'));
  const expect = ['## 見出し', '文章**強調**と[リンク](<https://a.example/x(1)>)。  \n改行', '- a\n- b\n  - b1', '3. 三\n4. 四', '> 引用1  \n> 引用2', '```\nx = 1\ny = 2\n```',
    '| A | B |\n| --- | --- |\n| 1\\|2 | 3 |', '\\*星\\* と \\_下線\\_', '![図](https://i.example/p.png)', '*図1*'];
  for (const e of expect) ok('8 Markdown: ' + e.split('\n')[0], md.includes(e), md);
  const full = await app.evaluate(async () => { const c = clips.find(x => x.title === '鉄筋の定着長さについて'); return clipToMarkdown(c, await dbGetBody(c.id)); });
  ok('8x front matter（title・source・tags）', /^---\ntitle: "鉄筋の定着長さについて"\nsource: "http:\/\/127\.0\.0\.1:8766\/article\.html"[\s\S]*tags: \["構造", "鉄筋"\]\n---/.test(full), full.slice(0, 300));
  ok('8y 本文先頭の重複した h1 を省く', (full.match(/^# 鉄筋の定着長さについて$/gm) || []).length === 1);
  ok('8z 元ページリンク・メモ', full.includes('元ページ: [テストメディア](http://127.0.0.1:8766/article.html)') && full.includes('> 定着のメモ'));

  // .md / .html 保存
  await app.click('#list li:has-text("鉄筋の定着長さ")');
  await app.waitForSelector('.rd h1.ttl:text("鉄筋の定着長さについて")');
  const [dMd] = await Promise.all([app.waitForEvent('download'), app.click('[data-act="md"]')]);
  ok('8m .md の保存', dMd.suggestedFilename() === '鉄筋の定着長さについて.md' && fs.readFileSync(await dMd.path(), 'utf8').startsWith('---\ntitle:'));
  const [dHtml] = await Promise.all([app.waitForEvent('download'), app.click('[data-act="html"]')]);
  const htmlOut = fs.readFileSync(await dHtml.path(), 'utf8');
  ok('8h .html の保存（本文と元リンク）', htmlOut.includes('<title>鉄筋の定着長さについて</title>') && htmlOut.includes('href="http://127.0.0.1:8766/article.html"') && htmlOut.includes('まとめると'));
  await app.click('[data-act="copyurl"]');
  ok('8c リンクをコピー', await app.evaluate(() => navigator.clipboard.readText()) === SITE + '/article.html');
  await app.click('[data-act="copymdlink"]');
  ok('8d Markdown リンクをコピー', await app.evaluate(() => navigator.clipboard.readText()) === `[鉄筋の定着長さについて](${SITE}/article.html)`);

  // 編集
  await app.click('[data-act="edit"]');
  await app.fill('#eTitle', '鉄筋の定着長さ（編集）');
  ok('8e0 編集画面に現在のタグ', JSON.stringify(await chips(app, '#eTagBox')) === '["#構造","#鉄筋"]', JSON.stringify(await chips(app, '#eTagBox')));
  await addTag(app, '#eTagIn', '配筋');
  await app.click('#eSave');
  await app.waitForSelector('.rd h1.ttl:text("鉄筋の定着長さ（編集）")');
  ok('8e 編集が反映', (await app.textContent('#list')).includes('#配筋'));

  // ---- 9. 再読み込みで保持・JSON バックアップ ----
  await app.reload();
  await app.waitForFunction(() => document.querySelectorAll('#list li').length === 3);
  ok('9a 再読み込み後も 3 件', true);
  await app.click('#btnBackup');
  const [dl] = await Promise.all([app.waitForEvent('download'), app.click('#bExport')]);
  const bkPath = path.join(os.tmpdir(), 'webclip_backup_test.json');
  await dl.saveAs(bkPath);
  const bk = JSON.parse(fs.readFileSync(bkPath, 'utf8'));
  ok('9b バックアップ形式', bk.app === 'WebClip' && bk.format === 1 && bk.clips.length === 3 && bk.clips.some(c => c.html.includes('まとめると')));
  ok('9c 最終書き出し日時を表示', !(await app.textContent('#modal')).includes('まだありません'));
  const [dLinks] = await Promise.all([app.waitForEvent('download'), app.click('#bLinksMd')]);
  const links = fs.readFileSync(await dLinks.path(), 'utf8');
  ok('9d リンク一覧 .md（サイト別）', links.includes('## example.org') && links.includes('- [参考リンク](https://www.example.org/docs/page?id=3)') && links.includes('#配筋'), links);
  await app.click('#bClose');

  // 別のブラウザ環境（空の保存領域）に読み込み
  const ctx2 = await browser.newContext();
  const app2 = await ctx2.newPage();
  app2.on('pageerror', e => errors.push('app2: ' + e.message));
  await app2.goto(APP);
  await app2.waitForFunction(() => document.querySelector('#count').textContent !== '');
  ok('9e 新しい環境は 0 件', await app2.$$eval('#list li', l => l.length) === 0);
  await app2.click('#btnBackup');
  await app2.setInputFiles('#fileIn', bkPath);
  await app2.waitForFunction(() => document.querySelectorAll('#list li').length === 3);
  ok('9f JSON 読み込みで 3 件復元', true);
  await app2.click('#list li:has-text("鉄筋の定着長さ")');
  await app2.waitForSelector('#rdBody');
  ok('9g 復元した本文を表示', (await app2.textContent('#rdBody')).includes('まとめると'));
  await app2.click('#btnBackup');
  await app2.setInputFiles('#fileIn', bkPath);
  await app2.waitForFunction(() => document.querySelector('#toast').textContent.includes('変更なし 3')).catch(() => {});
  ok('9h 同じファイルの再読み込みは変更なし', (await app2.textContent('#toast')).includes('追加 0 件・更新 0 件・変更なし 3 件'), await app2.textContent('#toast'));

  // 削除
  await app2.click('#list li:has-text("参考リンク")');
  await app2.waitForSelector('[data-act="del"]');
  await app2.click('[data-act="del"]');
  await app2.click('#dlg button:text("削除")');
  await app2.waitForFunction(() => document.querySelectorAll('#list li').length === 2);
  ok('9i 削除', true);
  await ctx2.close();

  // ---- 10. スマートフォン幅 ----
  const ctx3 = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  const ph = await ctx3.newPage();
  ph.on('pageerror', e => errors.push('phone: ' + e.message));
  await ph.goto(APP);
  await ph.waitForFunction(() => document.querySelector('#count').textContent !== '');
  await ph.click('#btnBackup');
  await ph.setInputFiles('#fileIn', bkPath);
  await ph.waitForFunction(() => document.querySelectorAll('#list li').length === 3);
  ok('10a 狭い画面：最初は一覧のみ', await ph.isVisible('#listPane') && !(await ph.isVisible('#readerPane')));
  await ph.click('#list li:has-text("鉄筋の定着長さ")');
  await ph.waitForSelector('#rdBody');
  ok('10b 記事を開くと閲覧画面に切替・戻るボタン', !(await ph.isVisible('#listPane')) && await ph.isVisible('#readerPane') && await ph.isVisible('#btnBack'));
  const sw = await ph.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  ok('10c 横スクロールが出ない', sw);
  await ph.goBack();
  await ph.waitForFunction(() => !document.body.classList.contains('reading'));
  ok('10d ブラウザの「戻る」で一覧へ', await ph.isVisible('#listPane'));
  await ph.screenshot({ path: path.join(os.tmpdir(), 'webclip_phone_list.png') });
  await ph.click('#list li:has-text("鉄筋の定着長さ")');
  await ph.waitForSelector('#rdBody');
  await ph.screenshot({ path: path.join(os.tmpdir(), 'webclip_phone_reader.png') });
  await ph.click('#btnBack');
  await ph.waitForFunction(() => !document.body.classList.contains('reading'));
  ok('10e 「‹ 一覧」で一覧へ', await ph.isVisible('#listPane'));
  await ctx3.close();

  // ---- 11. PWA（インストール・オフライン・共有メニュー） ----
  const ctx4 = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  const pw = await ctx4.newPage();
  pw.on('pageerror', e => errors.push('pwa: ' + e.message));
  await pw.goto(`http://127.0.0.1:${APP_PORT}/`);
  await pw.waitForURL(/WebClip\.html$/);
  ok('11a トップ URL から WebClip.html へ転送', true);
  // アプリは通信できない（connect-src 'none'・SecurityGuard）ので、マニフェストとアイコンはテスト側（Node）から取得する
  const mfUrl = await pw.evaluate(() => document.querySelector('link[rel=manifest]').href);
  const mf = await (await ctx4.request.get(mfUrl)).json();
  ok('11b マニフェスト（名前・standalone・アイコン・共有）', mf.short_name === 'WebClip' && mf.display === 'standalone' &&
    mf.icons.some(i => i.sizes === '512x512' && i.purpose === 'maskable') && mf.share_target && mf.share_target.params.url === 'url');
  let iconOk = 'ok';
  for (const i of mf.icons) {   // PNG の IHDR から幅・高さを読む
    const r = await ctx4.request.get(new URL(i.src, mfUrl).href), b = await r.body();
    if (!r.ok()) { iconOk = i.src; break; }
    if (b.readUInt32BE(16) + 'x' + b.readUInt32BE(20) !== i.sizes) { iconOk = i.src + ' ' + b.readUInt32BE(16); break; }
  }
  ok('11c アイコンが読め、サイズが合っている', iconOk === 'ok', iconOk);
  await pw.evaluate(() => navigator.serviceWorker.ready);
  ok('11d Service Worker が有効', await pw.evaluate(() => !!navigator.serviceWorker.controller) || (await pw.reload(), await pw.evaluate(() => !!navigator.serviceWorker.controller)));
  const cdp = await ctx4.newCDPSession(pw);
  const inst = await cdp.send('Page.getInstallabilityErrors');
  ok('11e Chromium の判定でインストール可能', inst.installabilityErrors.length === 0, JSON.stringify(inst.installabilityErrors));
  const man = await cdp.send('Page.getAppManifest');
  ok('11f マニフェストの解析エラーなし', man.errors.length === 0, JSON.stringify(man.errors));
  // オフライン起動
  await ctx4.setOffline(true);
  await pw.reload();
  await pw.waitForFunction(() => document.querySelector('#count').textContent !== '');
  ok('11g オフラインでも起動する', (await pw.textContent('.appbar')).includes('WebClip'));
  await ctx4.setOffline(false);
  // 共有メニュー：URL だけ（Android の Chrome は text に URL を入れる）
  await pw.goto(APP + '?title=' + encodeURIComponent('共有されたページ') + '&text=' + encodeURIComponent('https://share.example.com/news/1'));
  await pw.waitForSelector('#pTitle');
  ok('11h 共有（URL）→ リンクのみの確認画面', await pw.inputValue('#pTitle') === '共有されたページ' && await pw.inputValue('#pUrl') === 'https://share.example.com/news/1' &&
    (await pw.textContent('.infoBox')).includes('リンクのみ'));
  ok('11i 共有パラメータを URL から消す', !pw.url().includes('?'), pw.url());
  await pw.click('#iSave');
  await pw.waitForSelector('#modalWrap[hidden]', { state: 'attached' });
  ok('11j 共有から保存', (await pw.textContent('#list')).includes('共有されたページ'));
  // 共有メニュー：選択した文字（文字列 + #:~:text= 付き URL）
  await pw.goto(APP + '?text=' + encodeURIComponent('"かぶり厚さは重要" https://share.example.com/news/2#:~:text=abc'));
  await pw.waitForSelector('#pTitle');
  ok('11k 共有（選択文字）→ 本文つき・URL のテキスト断片を除く', await pw.inputValue('#pUrl') === 'https://share.example.com/news/2' &&
    (await pw.textContent('#pvBody')).includes('かぶり厚さは重要'));
  await ctx4.close();

  // ---- 12. 保存していない画像は表示しない（v1.5、区分 A） ----
  await app.reload();
  await app.waitForFunction(() => document.querySelectorAll('#list li').length === 3);
  const hits0 = imgHits.length;
  await app.click('#btnImport');
  await pasteInto(app, '#pasteBox', { 'text/html': `<h1>画像テスト</h1><p>本文</p><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="saved"><img src="${IMGS}/cors/x.png" alt="x"><img src="${IMGS}/nocors/y.png" alt="y">`, 'text/plain': '画像テスト' });
  await app.waitForSelector('#pTitle');
  ok('12a 確認画面に画像の状況と、未保存の画像を表示しない旨', (await app.textContent('.infoBox')).includes('端末に保存 1・URL 参照 2') && (await app.textContent('.infoBox')).includes('保存していない画像は表示しません') && !(await app.$('#pEmbed')));
  ok('12b 確認画面：保存済みの画像は表示、未保存は「画像（未保存）」のリンク', await app.$$eval('#pvBody img', l => l.length === 1 && l[0].src.startsWith('data:')) &&
    await app.$$eval('#pvBody a.imgPh', l => l.map(a => a.getAttribute('href') + '|' + a.textContent).join(',')) === `${IMGS}/cors/x.png|画像（未保存）：x,${IMGS}/nocors/y.png|画像（未保存）：y`);
  await app.fill('#pTitle', '画像テスト（編集済み）');
  await app.click('#iSave');
  await app.waitForSelector('.rd h1.ttl:text("画像テスト（編集済み）")');
  ok('12c 閲覧画面：画像を取りに行くボタンはなく、案内を表示', !(await app.$('[data-act="embed"]')) && (await app.textContent('.rd')).includes('保存していない画像 2 枚は表示しません'));
  const e12 = await app.$eval('#rdBody img', async i => { if (!i.complete) await new Promise(r => { i.onload = r; i.onerror = r; }); return i.src.slice(0, 22) + ' ' + i.naturalWidth; });
  ok('12d 閲覧画面で端末に保存した画像を表示', e12 === 'data:image/gif;base64, 1' && await app.$$eval('#rdBody a.imgPh', l => l.length) === 2, e12);
  await app.waitForTimeout(300);
  ok('12e 外部の画像サーバーへのアクセスは 0 件', imgHits.length === hits0, JSON.stringify(imgHits.slice(hits0)));
  const [imgTab] = await Promise.all([ctx.waitForEvent('page'), app.click('#rdBody a.imgPh')]);
  await imgTab.waitForLoadState().catch(() => {});
  ok('12f 「画像（未保存）」を押したときだけ元の画像を開く（利用者の操作）', imgTab.url() === `${IMGS}/cors/x.png`, imgTab.url());
  await imgTab.close();

  // ---- 13. タグ管理・タグで絞り込み ----
  const tagOpts = () => app.$$eval('#fTag option', l => l.map(x => x.value).filter(Boolean));
  ok('13a タグの絞り込み欄', JSON.stringify((await tagOpts()).sort()) === JSON.stringify(['構造', '配筋', '鉄筋'].sort()), JSON.stringify(await tagOpts()));
  await app.selectOption('#fTag', '鉄筋');
  ok('13b タグで絞り込み', await app.$$eval('#list li', l => l.length) === 2, JSON.stringify(await app.$$eval('#list li', l => l.map(x => x.textContent))));
  await app.selectOption('#fTag', '');
  await app.click('#btnTags');
  await app.click('[data-ren="配筋"]');
  await app.fill('#askIn', '鉄筋');
  await app.click('#dlg button:text("変更")');
  await app.waitForFunction(() => !document.querySelector('[data-ren="配筋"]'));
  ok('13c 既存のタグ名に変更すると統合', JSON.stringify((await tagOpts()).sort()) === JSON.stringify(['構造', '鉄筋'].sort()));
  await app.click('[data-del="構造"]');
  await app.click('#dlg button:text("削除")');
  await app.waitForFunction(() => !document.querySelector('[data-del="構造"]'));
  ok('13d タグを削除（記事は残る）', JSON.stringify(await tagOpts()) === '["鉄筋"]' && await app.$$eval('#list li', l => l.length) === 4);
  await app.click('#tmClose');
  await app.reload();
  await app.waitForFunction(() => document.querySelectorAll('#list li').length === 4);
  ok('13e タグの変更が保存されている', JSON.stringify(await tagOpts()) === '["鉄筋"]');

  // ---- 14. 手動並べ替え・仕切り ----
  const titles = () => app.$$eval('#list li', l => l.map(x => x.classList.contains('divider') ? '[' + x.textContent.replace('⋮⋮', '') + ']' : x.querySelector('.t').textContent.replace(/^リンク/, '')));
  await app.selectOption('#fSort', 'manual');
  ok('14a 手動：新しく保存した順に上から（既存データに番号付け）', JSON.stringify(await titles()) === JSON.stringify(['画像テスト（編集済み）', '参考リンク', '貼り付け記事', '鉄筋の定着長さ（編集）']), JSON.stringify(await titles()));
  ok('14b 並べ替えつまみと「＋ 仕切り」を表示', await app.$$eval('#list .handle', l => l.length) === 4 && await app.isVisible('#btnDivider'));
  await app.click('#btnDivider');
  await app.fill('#dvText', '構造の資料');
  await app.press('#dvText', 'Enter');
  await app.waitForSelector('#list li.divider');
  ok('14c 仕切りを一番上に追加', (await titles())[0] === '[構造の資料]');
  // 仕切りを「貼り付け記事」と「鉄筋の定着長さ」の間へドラッグ
  const dragTo = async (fromIdx, toIdx) => {
    const h = await app.$$('#list .handle'), lis = await app.$$('#list li');
    const a = await h[fromIdx].boundingBox(), b = await lis[toIdx].boundingBox();
    await app.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await app.mouse.down();
    const ty = b.y + 4;
    for (let k = 1; k <= 10; k++) await app.mouse.move(a.x + a.width / 2, a.y + a.height / 2 + (ty - a.y - a.height / 2) * k / 10);
    await app.mouse.up();
    await app.waitForFunction(() => !document.querySelector('#list li.ph'));
    await app.waitForTimeout(300);   // 並び順の保存（IndexedDB）が終わるのを待つ
  };
  await dragTo(0, 4);
  ok('14d ドラッグで仕切りを移動', JSON.stringify(await titles()) === JSON.stringify(['画像テスト（編集済み）', '参考リンク', '貼り付け記事', '[構造の資料]', '鉄筋の定着長さ（編集）']), JSON.stringify(await titles()));
  await dragTo(4, 0);
  ok('14e ドラッグで記事を一番上へ', (await titles())[0] === '鉄筋の定着長さ（編集）', JSON.stringify(await titles()));
  await app.reload();
  await app.waitForFunction(() => document.querySelectorAll('#list li').length === 5);
  ok('14f 再読み込み後も並び順・仕切り・並べ替え方法を保持', JSON.stringify(await titles()) === JSON.stringify(['鉄筋の定着長さ（編集）', '画像テスト（編集済み）', '参考リンク', '貼り付け記事', '[構造の資料]']) && await app.inputValue('#fSort') === 'manual', JSON.stringify(await titles()));
  await app.click('#list li.divider');
  await app.fill('#dvText', '構造の資料（2026）');
  await app.click('#dvSave');
  await app.waitForFunction(() => document.querySelector('#list').textContent.includes('構造の資料（2026）'));
  ok('14g 仕切りの文字を編集', (await titles())[4] === '[構造の資料（2026）]');
  await app.fill('#q', '鉄筋');
  ok('14h 絞り込み中は仕切り・つまみを出さない', await app.$$eval('#list li.divider, #list .handle', l => l.length) === 0 && (await app.textContent('#count')).includes('並べ替え'));
  await app.fill('#q', '');
  ok('14i 件数に仕切りを含めない', (await app.textContent('#count')).startsWith('4 件'));
  await app.click('#btnBackup');
  const [dl2] = await Promise.all([app.waitForEvent('download'), app.click('#bExport')]);
  const bk2 = JSON.parse(fs.readFileSync(await dl2.path(), 'utf8'));
  ok('14j バックアップに仕切りと並び順を含む', bk2.clips.some(c => c.kind === 'divider' && c.title === '構造の資料（2026）') && bk2.clips.every(c => typeof c.order === 'number'));
  ok('14k バックアップに埋め込み画像を含む', bk2.clips.some(c => c.html.includes('data:image/gif')));
  await app.click('#bClose');
  await app.click('#list li:has-text("鉄筋の定着長さ")');
  await app.waitForSelector('.rd .tagRow');
  ok('14l 閲覧画面にタグ編集ボタン', (await app.textContent('.rd .tagRow')).includes('タグ編集'));

  // ---- 15. 短い版ブックマークレット（bm.js を読み込む） ----
  let built = true; try { require('child_process').execFileSync('node', [path.join(ROOT, 'tools', 'build-bm.js'), '--check'], { stdio: 'pipe' }); } catch (e) { built = false; }
  ok('15a bm.js が WebClip.html と一致（生成済み）', built);
  const sbm = await bookmarkletSource(app, '#bmLink');
  ok('15b 短い版は 1,000 文字未満', sbm.href.length < 1000, sbm.href.length);
  ok('15c 読み込み先は公開ページの bm.js', sbm.code.includes(JSON.stringify(`http://127.0.0.1:${APP_PORT}/bm.js`)));
  const sp = await ctx.newPage();
  sp.on('pageerror', e => errors.push('short: ' + e.message));
  await sp.goto(SITE + '/blog.html');
  await sp.evaluate(sbm.code);
  await sp.waitForSelector('#__webclip', { timeout: 10000 });
  await waitImages(sp);
  const spt = await panelText(sp);
  ok('15d CSP なしのページでパネルが出る（アプリへ送る付き）', spt.includes('週末の現場見学') && spt.includes('アプリへ送る') && spt.includes('2/4枚を保存'), spt);
  const [pop2] = await Promise.all([ctx.waitForEvent('page'), clickPanel(sp, 'アプリへ送る')]);
  await pop2.waitForSelector('#pTitle', { timeout: 15000 });
  ok('15e 短い版から「アプリへ送る」', await pop2.inputValue('#pTitle') === '週末の現場見学 - サンプルブログ' && pop2.url().startsWith(APP));
  await pop2.close();
  await sp.evaluate(sbm.code);
  await sp.waitForFunction(() => !document.getElementById('__webclip'), null, { timeout: 10000 });
  ok('15f もう一度実行するとパネルが閉じる', true);
  await sp.goto(SITE + '/article.html');   // script-src 'self' の CSP で外部の bm.js は読み込めない
  const [dlg] = await Promise.all([sp.waitForEvent('dialog', { timeout: 10000 }), sp.evaluate(sbm.code)]);
  ok('15g CSP で読み込めないページでは案内を表示', dlg.message().includes('このページでは読み込めません'), dlg.message());
  await dlg.dismiss();
  await sp.close();
  await app.click('#btnBm');
  ok('15h 画面に短い版と完全版', await app.isVisible('#bmLink') && (await app.textContent('#modal')).includes('完全版'));
  await app.click('#bmClose');

  // ---- 16. メール（タブ・.eml／.txt 読み込み・貼り付け・共有） ----
  {
  const ctx5 = await browser.newContext({ acceptDownloads: true, timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 } });
  const ml = await ctx5.newPage();
  ml.on('pageerror', e => errors.push('mail: ' + e.message));
  await ml.goto(APP);
  await ml.waitForFunction(() => document.querySelector('#count').textContent !== '');
  const mTitles = () => ml.$$eval('#list li', l => l.map(x => x.classList.contains('divider') ? '[' + x.textContent.replace('⋮⋮', '') + ']' : x.querySelector('.t').textContent));
  const saveAndWait = async () => { await ml.click('#iSave'); await ml.waitForSelector('#modalWrap[hidden]', { state: 'attached' }); await ml.waitForSelector('.rd'); };
  ok('16a 起動時は Webページタブ', await ml.getAttribute('.tab[data-tab="web"]', 'class') === 'tab on');
  await ml.click('#btnImport');
  await pasteInto(ml, '#pasteBox', { 'text/plain': '基礎梁の配筋についてのメモ。\n\n主筋は D25 を使う。' });
  await ml.waitForSelector('#pTitle');
  ok('16b Webページタブでヘッダーのない文字は「貼り付け」', (await ml.textContent('.infoBox')).includes('貼り付け') && await ml.isVisible('#pUrl') && (await ml.textContent('#pKind')) === 'メールとして保存する');
  await saveAndWait();
  await ml.click('.tab[data-tab="mail"]');
  ok('16c メールタブは空・差出人の絞り込み・日時の並べ替え', (await ml.textContent('#empty')).includes('保存したメールはありません') &&
    (await ml.textContent('#fSite option')).startsWith('すべての差出人') && (await ml.textContent('#fSort option[value="new"]')) === '日時（新しい順）' &&
    (await ml.textContent('#tabNweb')) === '1' && (await ml.textContent('#tabNmail')) === '');
  // ISO-2022-JP の .eml
  await ml.click('#btnImport');
  await ml.setInputFiles('#mailIn', path.join(FIX, 'mail_jis.eml'));
  await ml.waitForSelector('#pFrom');
  ok('16d .eml（ISO-2022-JP）の件名・差出人・日時', await ml.inputValue('#pTitle') === '【定例】来週の会議について' && await ml.inputValue('#pFrom') === '山田 太郎 <yamada@example.co.jp>' &&
    await ml.inputValue('#pDate') === '2026/12/01 09:30' && (await ml.inputValue('#pTo')).includes('sato@example.co.jp'),
    [await ml.inputValue('#pTitle'), await ml.inputValue('#pFrom'), await ml.inputValue('#pDate')].join(' | '));
  ok('16e 本文（JIS）を読み、URL をリンクにする', (await ml.textContent('#pvBody')).includes('議題：配筋検査の日程調整') && await ml.$$eval('#pvBody a[href="https://example.com/meeting?id=42"]', l => l.length) === 1);
  await saveAndWait();
  ok('16f 閲覧画面：差出人・宛先・日時', (await ml.textContent('.rd .mailHead')).includes('差出人山田 太郎 <yamada@example.co.jp>') &&
    (await ml.textContent('.rd .mailHead')).includes('日時2026/12/01 09:30') && (await ml.textContent('.rd .kindRow')).includes('メール') && !(await ml.$('.rd .linkRow')));
  // HTML メール（QP・cid 画像・添付・script）
  await ml.click('#btnImport');
  await ml.setInputFiles('#mailIn', path.join(FIX, 'mail_html.eml'));
  await ml.waitForSelector('#pFrom');
  const mvHtml = await ml.innerHTML('#pvBody');
  ok('16g HTML メール：件名（分割された Q エンコード）・CC・添付名', await ml.inputValue('#pTitle') === '構造図の修正版 rev2' && await ml.inputValue('#pCc') === '高橋 <takahashi@example.com>' &&
    await ml.inputValue('#pAttBox .attName') === '資料.pdf' && (await ml.textContent('.infoBox')).includes('添付1件'), await ml.inputValue('#pTitle'));
  ok('16h HTML メール：cid 画像を埋め込み、script・onclick・style を除く', /src="data:image\/png;base64,/.test(mvHtml) && !/script|onclick|color:red/.test(mvHtml) && mvHtml.includes("S-101"), mvHtml.slice(0, 300));
  ok('16i .eml にはメール⇔Webの切替ボタンを出さない', !(await ml.$('#pKind')));
  ok('16i2 添付の行（名前・サイズ）とリンク欄', await ml.inputValue('#pAttBox .attName') === '資料.pdf' && (await ml.textContent('#pAttBox .attRow')).includes('application/pdf'));
  await ml.fill('#pAttBox .attUrl', 'ftp://bad.example/x');
  await ml.click('#iSave');
  await ml.waitForFunction(() => document.querySelector('#toast').textContent.includes('https:// で始まる'));
  ok('16i3 http(s) 以外のリンクは保存しない', !(await ml.$('#modalWrap[hidden]')));
  await ml.fill('#pAttBox .attUrl', 'https://1drv.ms/b/s!example-pdf');
  await saveAndWait();
  ok('16i4 閲覧画面で添付名が OneDrive のリンクになる', await ml.$$eval('.rd .mailHead a[href="https://1drv.ms/b/s!example-pdf"]', l => l.length === 1 && l[0].textContent === '資料.pdf' && l[0].target === '_blank') &&
    !(await ml.textContent('.rd .mailHead')).includes('「編集」でリンクを登録'));
  // Shift_JIS 本文・生の UTF-8 件名、Outlook のテキスト保存
  await ml.click('#btnImport');
  await ml.setInputFiles('#mailIn', path.join(FIX, 'mail_sjis.eml'));
  await ml.waitForSelector('#pFrom');
  ok('16j .eml（Shift_JIS 本文・8bit 件名）', await ml.inputValue('#pTitle') === '見積書送付の件' && (await ml.textContent('#pvBody')).includes('見積書を添付します'));
  await saveAndWait();
  await ml.click('#btnImport');
  await ml.setInputFiles('#mailIn', path.join(FIX, 'outlook.txt'));
  await ml.waitForSelector('#pFrom');
  ok('16k Outlook のテキスト保存（Shift_JIS・差出人:/送信日時:）', await ml.inputValue('#pTitle') === 'RE: 杭伏図の確認' && await ml.inputValue('#pFrom') === '中村 一郎 <nakamura@example.co.jp>' &&
    await ml.inputValue('#pDate') === '2026/11/30 17:45' && await ml.inputValue('#pCc') === '設計管理' && (await ml.textContent('#pvBody')).includes('P3 の杭径') && !(await ml.textContent('#pvBody')).includes('重要度'),
    [await ml.inputValue('#pTitle'), await ml.inputValue('#pDate'), await ml.textContent('#pvBody')].join(' | '));
  await saveAndWait();
  ok('16l メール一覧は日時の新しい順', JSON.stringify(await mTitles()) === JSON.stringify(['見積書送付の件', '構造図の修正版 rev2', '【定例】来週の会議について', 'RE: 杭伏図の確認']), JSON.stringify(await mTitles()));
  ok('16m 一覧に差出人名・添付数', (await ml.textContent('#list li:has-text("構造図の修正版")')).includes('Suzuki Hanako') && (await ml.textContent('#list li:has-text("構造図の修正版")')).includes('添付1'));
  ok('16n 差出人で絞り込み', (await ml.$$eval('#fSite option', l => l.map(o => o.textContent))).includes('山田 太郎 <yamada@example.co.jp>（1）'));
  await ml.selectOption('#fSite', 'yamada@example.co.jp');
  ok('16o 差出人の絞り込み結果', JSON.stringify(await mTitles()) === JSON.stringify(['【定例】来週の会議について']));
  await ml.selectOption('#fSite', '');
  await ml.fill('#q', '杭径');
  ok('16p 本文で検索', JSON.stringify(await mTitles()) === JSON.stringify(['RE: 杭伏図の確認']));
  await ml.fill('#q', 'takahashi');
  ok('16q CC で検索', JSON.stringify(await mTitles()) === JSON.stringify(['構造図の修正版 rev2']));
  await ml.fill('#q', '');
  await ml.click('.tab[data-tab="web"]');
  ok('16r Webページタブにメールは出ない', JSON.stringify(await mTitles()) === JSON.stringify(['基礎梁の配筋についてのメモ。']) && (await ml.textContent('#tabNmail')) === '4');
  await ml.fill('#q', '杭径');
  ok('16s Webページタブの検索はメールを含まない', (await ml.$$eval('#list li', l => l.length)) === 0);
  await ml.fill('#q', '');
  // 貼り付け：ヘッダー行があれば Webページタブでもメール
  await ml.click('#btnImport');
  await pasteInto(ml, '#pasteBox', { 'text/plain': '差出人: 小林 次郎 <kobayashi@example.jp>\n件名: 打合せ記録\n日付: 2026/12/03 10:00\n\n本日の打合せ記録です。\n柱脚の納まりを再検討。' });
  await ml.waitForSelector('#pFrom');
  ok('16t ヘッダー行のある文字はメールとして読む', await ml.inputValue('#pTitle') === '打合せ記録' && await ml.inputValue('#pDate') === '2026/12/03 10:00' &&
    !(await ml.textContent('#pvBody')).includes('差出人') && (await ml.textContent('#pKind')) === 'Webページとして保存する');
  await ml.click('#pKind');
  await ml.waitForSelector('#pUrl');
  ok('16u 「Webページとして保存する」で切替（元の文字に戻す）', (await ml.textContent('#pvBody')).includes('差出人: 小林') && (await ml.textContent('.infoBox')).includes('貼り付け'));
  await ml.click('#pKind');
  await ml.waitForSelector('#pFrom');
  ok('16v もう一度「メールとして保存する」', await ml.inputValue('#pTitle') === '打合せ記録');
  await addTag(ml, '#pTagIn', '打合せ');
  await saveAndWait();
  ok('16w 保存するとメールタブに切り替わる', await ml.getAttribute('.tab[data-tab="mail"]', 'class') === 'tab on' && (await mTitles())[0] === '打合せ記録' && (await ml.textContent('.rd .tagRow')).includes('#打合せ'));
  // 同じメール（Message-ID）
  await ml.click('#btnImport');
  await ml.setInputFiles('#mailIn', path.join(FIX, 'mail_jis.eml'));
  await ml.waitForSelector('#pFrom');
  ok('16x 同じメールの警告', (await ml.textContent('#pWarn')).includes('同じメールが保存済み'));
  await ml.click('#iSave');
  await ml.click('#dlg button:text("上書き")');
  await ml.waitForSelector('#modalWrap[hidden]', { state: 'attached' });
  ok('16y 上書きで件数は増えない', (await ml.textContent('#tabNmail')) === '5');
  // メールタブでヘッダーのない文字を貼る → メール
  await ml.click('#btnImport');
  await pasteInto(ml, '#pasteBox', { 'text/plain': 'お疲れさまです。\n図面を確認しました。' });
  await ml.waitForSelector('#pFrom');
  ok('16z メールタブでの貼り付けはメール（件名は1行目）', await ml.inputValue('#pTitle') === 'お疲れさまです。');
  await ml.click('#iCancel');
  // .msg は案内
  await ml.click('#btnImport');
  await ml.setInputFiles('#mailIn', { name: 'test.msg', mimeType: 'application/vnd.ms-outlook', buffer: Buffer.from([0xd0, 0xcf, 0x11, 0xe0]) });
  await ml.waitForFunction(() => document.querySelector('#toast').textContent.includes('.msg'));
  ok('16A .msg は読めない旨を案内', (await ml.textContent('#toast')).includes('テキストのみ'));
  await ml.setInputFiles('#mailIn', { name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from([0x89, 0x50]) });
  await ml.waitForFunction(() => document.querySelector('#toast').textContent.includes('選んでください'));
  ok('16A2 メール以外のファイルは読まない', !(await ml.$('#pFrom')));
  await ml.click('#iCancel');
  // 書き出し・編集
  await ml.click('#list li:has-text("構造図の修正版")');
  await ml.waitForFunction(() => (document.querySelector('.rd h1.ttl') || {}).textContent === '構造図の修正版 rev2');
  ok('16B 閲覧画面：添付・cid 画像', (await ml.textContent('.rd .mailHead')).includes('資料.pdf') && await ml.$$eval('#rdBody img[src^="data:image/png"]', l => l.length) === 1);
  const [dMd] = await Promise.all([ml.waitForEvent('download'), ml.click('[data-act="md"]')]);
  const mailMd = fs.readFileSync(await dMd.path(), 'utf8');
  ok('16C .md：front matter に type・from・date、本文の前にヘッダー', mailMd.includes('type: "mail"') && mailMd.includes('from: "\\"Suzuki Hanako\\" <suzuki@example.com>"') &&
    mailMd.includes('date: "2026-12-02T09:05:00.000Z"') && mailMd.includes('- 添付: [資料.pdf](https://1drv.ms/b/s!example-pdf)（1KB）') && mailMd.includes('S-101'), mailMd.slice(0, 500));
  const [dHt] = await Promise.all([ml.waitForEvent('download'), ml.click('[data-act="html"]')]);
  const mailHt = fs.readFileSync(await dHt.path(), 'utf8');
  ok('16D .html：差出人・日時', mailHt.includes('差出人：&quot;Suzuki Hanako&quot; &lt;suzuki@example.com&gt;') && mailHt.includes('日時：2026/12/02 18:05'), mailHt.slice(0, 900));
  await ml.click('.rd .actRow [data-act="edit"]');
  await ml.waitForSelector('#eFrom');
  await ml.fill('#eTitle', '構造図の修正版 rev2（確認済）');
  await ml.fill('#eDate', '2026/12/04 08:15');
  await ml.click('#eSave');
  await ml.waitForSelector('#modalWrap[hidden]', { state: 'attached' });
  ok('16D2 .html：添付のリンク', mailHt.includes('<a href="https://1drv.ms/b/s!example-pdf"'));
  ok('16E メールの編集（件名・日時）と並べ替え', (await mTitles())[0] === '構造図の修正版 rev2（確認済）' && (await ml.textContent('.rd .mailHead')).includes('2026/12/04 08:15'), JSON.stringify(await mTitles()));
  // 添付のないメールにリンクを足す・外す
  await ml.click('#list li:has-text("見積書送付の件")');
  await ml.waitForFunction(() => (document.querySelector('.rd h1.ttl') || {}).textContent === '見積書送付の件');
  await ml.click('.rd .actRow [data-act="edit"]');
  await ml.waitForSelector('#eAttBox');
  await ml.click('#eAttBox [data-addatt]');
  await ml.click('#eAttBox [data-addatt]');
  await ml.fill('#eAttBox .attRow:nth-of-type(1) .attName', '見積書（OneDrive）');
  await ml.fill('#eAttBox .attRow:nth-of-type(1) .attUrl', 'https://contoso-my.sharepoint.com/:b:/g/mitsumori');
  await ml.fill('#eAttBox .attRow:nth-of-type(2) .attName', '不要な行');
  await ml.click('#eAttBox [data-rmatt="1"]');
  ok('16E2 行の追加・削除で入力が残る', await ml.inputValue('#eAttBox .attName') === '見積書（OneDrive）' && await ml.$$eval('#eAttBox .attRow', l => l.length) === 1);
  await ml.click('#eSave');
  await ml.waitForSelector('#modalWrap[hidden]', { state: 'attached' });
  ok('16E3 編集でリンクを登録', await ml.$$eval('.rd .mailHead a[href="https://contoso-my.sharepoint.com/:b:/g/mitsumori"]', l => l.length) === 1 &&
    (await ml.textContent('#list li:has-text("見積書送付の件")')).includes('添付1'));
  await ml.fill('#q', 'OneDrive');
  ok('16E4 添付の名前で検索', JSON.stringify(await mTitles()) === JSON.stringify(['見積書送付の件']));
  await ml.fill('#q', '');
  // メールタブの仕切り
  await ml.selectOption('#fSort', 'manual');
  await ml.click('#btnDivider');
  await ml.fill('#dvText', '現場A');
  await ml.press('#dvText', 'Enter');
  await ml.waitForSelector('#list li.divider');
  ok('16F メールタブに仕切り', (await mTitles())[0] === '[現場A]');
  await ml.click('.tab[data-tab="web"]');
  ok('16G 仕切りはタブごと', !(await mTitles()).some(t => t.startsWith('[')) && (await ml.textContent('#count')).startsWith('1 件'));
  await ml.click('.tab[data-tab="mail"]');
  await ml.reload();
  await ml.waitForFunction(() => document.querySelectorAll('#list li').length === 6);
  ok('16H 再読み込み後もメールタブ・仕切りを保持', await ml.getAttribute('.tab[data-tab="mail"]', 'class') === 'tab on' && (await mTitles())[0] === '[現場A]');
  // バックアップ → 別の環境へ
  await ml.click('#btnBackup');
  await ml.waitForSelector('#bExport');
  ok('16I バックアップ画面に内訳', (await ml.textContent('#modal')).includes('Webページ 1・メール 5'));
  const [dMl] = await Promise.all([ml.waitForEvent('download'), ml.click('#bExport')]);
  const bkMail = path.join(os.tmpdir(), 'webclip_backup_mail.json');
  await dMl.saveAs(bkMail);
  const bm = JSON.parse(fs.readFileSync(bkMail, 'utf8'));
  ok('16J バックアップにメールの項目', bm.clips.some(c => c.kind === 'mail' && c.mailFrom.includes('suzuki') && c.attachments[0].name === '資料.pdf' && c.attachments[0].url === 'https://1drv.ms/b/s!example-pdf' && c.messageId === 'html-0002@example.com') &&
    bm.clips.some(c => c.kind === 'divider' && c.tab === 'mail'));
  const [dML] = await Promise.all([ml.waitForEvent('download'), ml.click('#bLinksMd')]);
  ok('16K メール一覧 .md（差出人別）', fs.readFileSync(await dML.path(), 'utf8').includes('# WebClip メール一覧') && dML.suggestedFilename().startsWith('WebClip_mails_'));
  await ml.click('#bClose');
  const ctx6 = await browser.newContext({ timezoneId: 'Asia/Tokyo' });
  const m2 = await ctx6.newPage();
  m2.on('pageerror', e => errors.push('mail2: ' + e.message));
  await m2.goto(APP);
  await m2.waitForFunction(() => document.querySelector('#count').textContent !== '');
  await m2.click('#btnBackup');
  await m2.setInputFiles('#fileIn', bkMail);
  await m2.waitForFunction(() => document.querySelector('#tabNmail').textContent === '5');
  await m2.click('.tab[data-tab="mail"]');
  await m2.click('#list li:has-text("構造図の修正版")');
  await m2.waitForSelector('.rd .mailHead');
  ok('16L 読み込んだ環境でメールを表示（添付のリンクも）', await m2.$$eval('.rd .mailHead a[href="https://1drv.ms/b/s!example-pdf"]', l => l.length) === 1 && (await m2.textContent('#tabNweb')) === '1');
  await ctx6.close();
  // 共有メニュー（メールタブを開いている）
  await ml.goto(APP + '?text=' + encodeURIComponent('お疲れさまです。\n配筋検査は 12/10 に決まりました。\nhttps://example.com/x'));
  await ml.waitForSelector('#pFrom');
  ok('16M メールタブで共有を受けるとメール（URL は本文に残す）', await ml.inputValue('#pTitle') === 'お疲れさまです。' && (await ml.textContent('#pvBody')).includes('https://example.com/x'));
  await ml.click('#iCancel');
  // スマートフォン幅でタブが収まる
  await ml.setViewportSize({ width: 390, height: 800 });
  const tabW = await ml.$eval('.tabs', e => [e.scrollWidth, e.clientWidth]);
  ok('16N スマートフォン幅でタブが収まる', tabW[0] <= tabW[1] && await ml.isVisible('.tab[data-tab="web"]'), tabW);
  await ml.screenshot({ path: path.join(os.tmpdir(), 'webclip_mail_phone.png') });
  await ctx5.close();
  }

  // ---- 17. クリップボード（履歴・自動取込） ----
  {
  const ctx7 = await browser.newContext({ timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 } });
  await ctx7.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://127.0.0.1:${APP_PORT}` });
  const cb = await ctx7.newPage();
  cb.on('pageerror', e => errors.push('cb: ' + e.message));
  await cb.goto(APP);
  await cb.waitForFunction(() => document.querySelector('#count').textContent !== '');
  const setClip = t => cb.evaluate(x => navigator.clipboard.writeText(x), t);
  const getClip = () => cb.evaluate(() => navigator.clipboard.readText());
  const back = async () => { await cb.waitForTimeout(900); await cb.evaluate(() => window.dispatchEvent(new Event('focus'))); };   // ほかのアプリから戻った
  const cbItems = () => cb.$$eval('#list li', l => l.map(x => x.classList.contains('divider') ? '[' + x.textContent.replace('⋮⋮', '') + ']' : x.querySelector('.t').textContent));
  const nCb = () => cb.textContent('#tabNcb');
  // 自動取込がオフ（既定）のときは読まない
  await setClip('オフのときのコピー');
  await back();
  await cb.waitForTimeout(300);
  ok('17a 自動取込は既定でオフ（読まない）', (await nCb()) === '');
  await cb.click('.tab[data-tab="cb"]');
  ok('17b クリップボードタブ：ボタン・空の案内・サイト絞り込みなし', await cb.isVisible('#cbAdd') && (await cb.textContent('#cbAuto')) === '自動取込：オフ' &&
    (await cb.textContent('#empty')).includes('自動取込') && !(await cb.isVisible('#fSite')) && await cb.$eval('#fSort option[value="site"]', o => o.disabled));
  await setClip('配筋検査 12/10 14:00\n  かぶり厚さ  40mm\n');
  await cb.click('#cbAdd');
  await cb.waitForFunction(() => document.querySelector('#tabNcb').textContent === '1');
  ok('17c 「クリップボードから追加」', (await cbItems())[0].startsWith('配筋検査 12/10 14:00'));
  await cb.click('#list li');
  await cb.waitForSelector('.rd .cbBody');
  ok('17d 閲覧画面は空白・改行をそのまま表示', (await cb.textContent('.rd .cbBody')) === '配筋検査 12/10 14:00\n  かぶり厚さ  40mm\n');
  // 自動取込
  await cb.click('#cbAuto');
  ok('17e 自動取込をオン', (await cb.textContent('#cbAuto')) === '自動取込：オン');
  await setClip('https://example.com/spec.pdf');
  await back();
  await cb.waitForFunction(() => document.querySelector('#tabNcb').textContent === '2');
  ok('17f 戻ってきたときにコピーした文字を自動で追加', (await cbItems())[0] === 'https://example.com/spec.pdf' && (await cb.textContent('#toast')).includes('クリップボードに追加しました'));
  await back();
  await cb.waitForTimeout(400);
  ok('17g 同じ内容のままなら追加しない', (await nCb()) === '2');
  await setClip('配筋検査 12/10 14:00\n  かぶり厚さ  40mm\n');
  await back();
  await cb.waitForFunction(() => document.querySelector('#list li .t').textContent.startsWith('配筋検査'));
  ok('17h 既にある文字は 2 件目を作らず一番上へ', (await nCb()) === '2');
  // ⧉ でコピーし直す
  await cb.click('#list li:nth-child(2) [data-copy]');
  await cb.waitForFunction(() => document.querySelector('#list li .t').textContent.startsWith('https://'));
  ok('17i ⧉ でコピーし直し（一番上へ）', (await getClip()) === 'https://example.com/spec.pdf' && (await cb.textContent('#toast')) === 'コピーしました');
  // アプリ内のコピーは入れない
  await cb.click('#list li:nth-child(2)');
  await cb.waitForSelector('.rd [data-act="cbcopy"]');
  await cb.click('.rd [data-act="cbcopy"]');
  await back();
  await cb.waitForTimeout(400);
  ok('17j アプリ内でコピーした文字は増やさない', (await nCb()) === '2' && (await getClip()).startsWith('配筋検査'));
  // ブックマークレットの「コピー」は取込の確認画面へ
  const payload = 'WEBCLIP:v1\n' + JSON.stringify({ wc: 1, v: '1.4.0', mode: 'article', url: 'https://ex.com/a', title: 'BM で取った記事', html: '<p>本文です。</p>' });
  await setClip(payload);
  await back();
  await cb.waitForSelector('#pTitle');
  ok('17k ブックマークレットのデータは取込の確認画面を開く（履歴に入れない）', await cb.inputValue('#pTitle') === 'BM で取った記事' && (await nCb()) === '2');
  await cb.click('#iSave');
  await cb.waitForSelector('#modalWrap[hidden]', { state: 'attached' });
  ok('17l 保存すると Webページタブへ', await cb.getAttribute('.tab[data-tab="web"]', 'class') === 'tab on' && (await cb.textContent('#tabNweb')) === '1');
  // Webページタブにいても自動取込は働く（クリップボードタブに入る）
  await setClip('Webタブで見ているときのコピー');
  await back();
  await cb.waitForFunction(() => document.querySelector('#tabNcb').textContent === '3');
  ok('17m 別のタブを開いていても履歴に入る（タブは切り替えない）', await cb.getAttribute('.tab[data-tab="web"]', 'class') === 'tab on' && (await cb.$$eval('#list li', l => l.length)) === 1);
  await cb.click('.tab[data-tab="cb"]');
  // 取込欄への貼り付け
  await cb.click('#btnImport');
  await pasteInto(cb, '#pasteBox', { 'text/plain': '貼り付けた文字\n2行目', 'text/html': '<b>貼り付けた文字</b>' });
  await cb.waitForFunction(() => document.querySelector('#tabNcb').textContent === '4');
  ok('17n クリップボードタブで貼り付けるとそのまま追加（文字のみ）', await cb.isHidden('#modalWrap') && (await cb.textContent('.rd .cbBody')) === '貼り付けた文字\n2行目');
  // 編集・検索・タグ
  await cb.click('.rd .actRow [data-act="edit"]');
  await cb.waitForSelector('#eText');
  await cb.fill('#eText', '編集後の文字\n杭頭補強');
  await addTag(cb, '#eTagIn', 'メモ');
  await cb.click('#eSave');
  await cb.waitForSelector('#modalWrap[hidden]', { state: 'attached' });
  ok('17o 編集（文字・タグ）', (await cb.textContent('.rd .cbBody')) === '編集後の文字\n杭頭補強' && (await cb.textContent('.rd .tagRow')).includes('#メモ'));
  await cb.fill('#q', '杭頭');
  ok('17p 検索', JSON.stringify(await cbItems()) === JSON.stringify(['編集後の文字\n杭頭補強']));
  await cb.fill('#q', '');
  // 仕切り・再読み込み（起動時の取込）
  await cb.selectOption('#fSort', 'manual');
  await cb.click('#btnDivider');
  await cb.fill('#dvText', '現場B');
  await cb.press('#dvText', 'Enter');
  await cb.waitForSelector('#list li.divider');
  await cb.selectOption('#fSort', 'new');
  await setClip('起動したときのコピー');
  await cb.reload();
  await cb.waitForFunction(() => document.querySelector('#tabNcb').textContent === '5');
  ok('17q 起動時にも取り込み、タブ・自動取込の設定を保持', await cb.getAttribute('.tab[data-tab="cb"]', 'class') === 'tab on' && (await cb.textContent('#cbAuto')) === '自動取込：オン' && (await cbItems())[0] === '起動したときのコピー');
  await cb.click('#list li:has-text("起動したときのコピー")');
  await cb.waitForSelector('.rd [data-act="del"]');
  await cb.click('.rd [data-act="del"]');
  await cb.click('#dlg button:text("削除")');
  await cb.waitForFunction(() => document.querySelector('#tabNcb').textContent === '4');
  await back();
  await cb.waitForTimeout(400);
  ok('17r 削除した項目は、同じ内容が残っていても戻さない', (await nCb()) === '4');
  // オフにすると読まない
  await cb.click('#cbAuto');
  await setClip('オフにした後のコピー');
  await back();
  await cb.waitForTimeout(400);
  ok('17s オフにすると取り込まない', (await nCb()) === '4' && (await cb.textContent('#cbAuto')) === '自動取込：オフ');
  // 共有メニュー（クリップボードタブ）
  await cb.goto(APP + '?text=' + encodeURIComponent('共有で受けた文字'));
  await cb.waitForFunction(() => document.querySelector('#tabNcb').textContent === '5');
  ok('17t クリップボードタブで共有を受けると履歴に追加', (await cb.textContent('.rd .cbBody')) === '共有で受けた文字');
  // バックアップ
  await cb.click('#btnBackup');
  await cb.waitForSelector('#bExport');
  ok('17u バックアップ画面の内訳', (await cb.textContent('#modal')).includes('Webページ 1・メール 0・クリップボード 5'));
  const [dCb] = await Promise.all([cb.waitForEvent('download'), cb.click('#bExport')]);
  const bkCb = JSON.parse(fs.readFileSync(await dCb.path(), 'utf8'));
  ok('17v バックアップに履歴（文字そのまま・コピー日時）と仕切り', bkCb.clips.some(c => c.kind === 'cb' && c.text === '配筋検査 12/10 14:00\n  かぶり厚さ  40mm\n' && c.copiedAt) &&
    bkCb.clips.some(c => c.kind === 'divider' && c.tab === 'cb'));
  await cb.click('#bClose');
  await cb.click('#btnHelp, #cbHelp');
  ok('17w 自動取込の制約を説明', (await cb.textContent('#modal')).includes('裏で見張ることはできません'));
  await cb.click('#cbHClose');
  await cb.setViewportSize({ width: 360, height: 760 });
  const tw = await cb.$eval('.tabs', e => [e.scrollWidth, e.clientWidth, Array.from(e.children).every(b => b.scrollWidth <= b.clientWidth + 1)]);
  ok('17x 幅 360px で 3 つのタブが収まる', tw[0] <= tw[1] && tw[2], tw);
  await cb.screenshot({ path: path.join(os.tmpdir(), 'webclip_cb_phone.png') });
  await ctx7.close();
  }

  await app.screenshot({ path: path.join(os.tmpdir(), 'webclip_pc.png') });
  ok('99 ページエラーなし', errors.length === 0, errors.join(' / '));

  await browser.close(); s1.close(); s2.close(); s3.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
