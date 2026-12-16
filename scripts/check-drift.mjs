#!/usr/bin/env node
// 手でずれやすい 2 つの不一致を検出する。ずれていれば exit 1。
//   1. .specs/decisions の ADR 番号の重複（ファイル名の番号と見出しの番号）
//   2. バージョン表記の不一致
//      README.md / package.json / package-lock.json / src-tauri/tauri.conf.json /
//      src-tauri/Cargo.toml / src-tauri/Cargo.lock
//   3. Node のメジャー版の不一致（.nvmrc / package.json engines / CI の node-version）
// 第 1 引数でリポジトリのルートを差し替えられる（テスト用）。

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const errors = [];

// 1. ADR 番号
const dir = '.specs/decisions';
const seen = new Map();
const add = (num, where) => seen.set(num, [...(seen.get(num) ?? []), where]);
for (const f of readdirSync(join(root, dir)).filter((n) => /^\d+-.*\.md$/.test(n))) {
  add(`file ${f.match(/^(\d+)/)[1]}`, f);
  const h = read(`${dir}/${f}`).match(/^# ADR-(\d+)/);
  if (!h) errors.push(`${f}: 見出しが "# ADR-NNN" で始まっていない`);
  else if (h[1] !== f.match(/^(\d+)/)[1]) errors.push(`${f}: ファイル名の番号と見出し ADR-${h[1]} が違う`);
  else add(`heading ${h[1]}`, f);
}
for (const [k, v] of seen) if (v.length > 1) errors.push(`ADR 番号の重複 (${k}): ${v.join(', ')}`);

// 2. バージョン
const versions = {
  'README.md': read('README.md').match(/（v(\d+\.\d+\.\d+)）/)?.[1],
  'package.json': JSON.parse(read('package.json')).version,
  'package-lock.json': JSON.parse(read('package-lock.json')).version,
  'src-tauri/tauri.conf.json': JSON.parse(read('src-tauri/tauri.conf.json')).version,
  'src-tauri/Cargo.toml': read('src-tauri/Cargo.toml').match(/^version = "(\d+\.\d+\.\d+)"/m)?.[1],
  'src-tauri/Cargo.lock': read('src-tauri/Cargo.lock').match(/name = "quiet-md"\nversion = "(\d+\.\d+\.\d+)"/)?.[1],
};
for (const [f, v] of Object.entries(versions)) if (!v) errors.push(`${f}: バージョンを読み取れない`);
if (new Set(Object.values(versions)).size > 1) {
  errors.push('バージョンが一致しない:\n' + Object.entries(versions).map(([f, v]) => `    ${f}: ${v}`).join('\n'));
}

// 3. Node
const nvmrc = read('.nvmrc').trim().replace(/^v/, '').split('.')[0];
const engines = JSON.parse(read('package.json')).engines?.node;
if (engines !== `>=${nvmrc}` && !engines?.startsWith(`${nvmrc}.`) && engines !== nvmrc) {
  errors.push(`package.json engines.node (${engines}) が .nvmrc (${nvmrc}) と合わない`);
}
for (const wf of readdirSync(join(root, '.github/workflows'))) {
  for (const m of read(`.github/workflows/${wf}`).matchAll(/node-version:\s*(\S+)/g)) {
    if (m[1].split('.')[0] !== nvmrc) errors.push(`${wf}: node-version ${m[1]} が .nvmrc (${nvmrc}) と違う`);
  }
}

if (errors.length) {
  console.error('drift check failed:\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log(`drift check ok (version ${Object.values(versions)[0]}, node ${nvmrc}, ${seen.size / 2} ADRs)`);
