// すべての検査を順に実行します（静的検査 → 通信監視 → 回帰テスト）。1 つでも失敗したら終了コード 1。
//   npm test   または   node tests/run-all.js
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');
const steps = [
  ['静的検査（CSP・外部参照・通信コード）', 'security-static.js'],
  ['通信監視（実ブラウザ・罠サーバー・オフライン）', 'network.test.js'],
  ['回帰テスト（全機能）', 'e2e.test.js'],
];
const results = [];
for (const [label, file] of steps) {
  console.log(`\n===== ${label}: tests/${file} =====`);
  const r = spawnSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit' });
  results.push([label, r.status === 0]);
}
console.log('\n===== 結果 =====');
for (const [label, okay] of results) console.log(`${okay ? 'PASS' : 'FAIL'}  ${label}`);
process.exit(results.every(r => r[1]) ? 0 : 1);
