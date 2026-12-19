#!/usr/bin/env node
// 公開するインストーラが「今回作って記録した 1 本」と同じであることを確かめる（release.yml 用。G-011 / G-013）。
//
//   node scripts/release-artifact.mjs clean           ビルド直前。出力先を空にする（キャッシュした target/ に前回の exe が残る）
//   node scripts/release-artifact.mjs record 1.2.3    ビルド直後。exe が今回の版の 1 本だけか確かめ、SHA-256 を記録する
//   node scripts/release-artifact.mjs verify          公開直前。INSTALLER_PATH の exe が 1 本だけで、INSTALLER_SHA256 と同じか確かめる
//
// リポジトリのルートで実行する。満たさなければ終了コード 1 で、release はそこで止まる。

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';

const DIR = 'src-tauri/target/release/bundle/nsis';

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

/** 出力先の exe が expected の 1 本だけであることを確かめ、その SHA-256 を返す。 */
function hashOnly(expected) {
  let names = [];
  try {
    names = readdirSync(DIR).filter((name) => /\.exe$/i.test(name));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (names.length !== 1) fail(`${DIR} の exe が 1 本ではない（${names.length} 本: ${names.join(', ') || 'なし'}）`);
  const path = `${DIR}/${names[0]}`;
  if (path !== expected) fail(`exe が想定と違う（想定 ${expected}、実際 ${path}）`);
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const [command, version] = process.argv.slice(2);

if (command === 'clean') {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  console.log(`${DIR} を空にした`);
} else if (command === 'record') {
  if (!version) fail('record には版が要る（例: record 1.2.3）');
  const path = `${DIR}/Quiet_${version}_x64-setup.exe`;
  const sha256 = hashOnly(path);
  console.log(`${sha256}  ${path}`);
  const { GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `path=${path}\nsha256=${sha256}\n`);
  if (GITHUB_STEP_SUMMARY) {
    appendFileSync(GITHUB_STEP_SUMMARY, `### インストーラ\n\n- ファイル: \`${path.split('/').pop()}\`\n- SHA-256: \`${sha256}\`\n`);
  }
} else if (command === 'verify') {
  const { INSTALLER_PATH: path, INSTALLER_SHA256: recorded } = process.env;
  // 記録が渡っていないときに素通りさせない。
  if (!path || !/^[0-9a-f]{64}$/.test(recorded ?? '')) fail('INSTALLER_PATH と INSTALLER_SHA256（記録した値）が要る');
  const actual = hashOnly(path);
  if (actual !== recorded) fail(`SHA-256 が記録と違う（記録 ${recorded}、実際 ${actual}）`);
  console.log(`記録と一致: ${actual}  ${path}`);
} else {
  fail('使い方: node scripts/release-artifact.mjs <clean | record 版 | verify>');
}
